import { Inject, Injectable } from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { alreadyExists, invalid, notFound, precondition, staleVersion } from '../grpc/errors'
import * as v from '../grpc/validation'
import { DATABASE_POOL, TRANSACTION_SETTINGS } from '../infrastructure/infrastructure.module'
import type { TransactionSettings } from '../infrastructure/settings'
import { CategoriesService } from './categories.service'
import { idempotent, isPgError, PG_UNIQUE_VIOLATION, writeAs, type Db } from './db'
import { emit } from './events'

interface BudgetRow {
  id: string; categoria_id: string; periodo: string; limite: string; umbral_alerta: number
  descripcion: string; gastado: string; version: string; ultimo_aviso: Alert
}

type Alert = 'ninguno' | 'umbral' | 'limite' | 'excedido'
const RANK: Record<Alert, number> = { ninguno: 0, umbral: 1, limite: 2, excedido: 3 }
const DEFAULT_THRESHOLD = 80

const SELECT_BUDGET = `SELECT b.id, b.categoria_id, b.periodo, b.limite, b.umbral_alerta, b.descripcion, b.version,
  b.ultimo_aviso, gastado_en(b.usuario_id, b.categoria_id, b.periodo, $2::DATE)::TEXT AS gastado
  FROM presupuestos b`

function toBudget(row: BudgetRow) {
  return {
    id: row.id, categoryId: row.categoria_id, period: row.periodo, limit: row.limite,
    warningThreshold: row.umbral_alerta, description: row.descripcion, spent: row.gastado, version: row.version,
  }
}

export function alertFor(spent: number, limit: number, threshold: number): Alert {
  if (spent > limit) return 'excedido'
  if (spent === limit) return 'limite'
  return spent * 100 >= limit * threshold ? 'umbral' : 'ninguno'
}

const isPeriod = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value) && !value.startsWith('0000')

@Injectable()
export class BudgetsService {
  constructor(
    @Inject(DATABASE_POOL) private readonly pool: Pool,
    @Inject(TRANSACTION_SETTINGS) private readonly settings: TransactionSettings,
    private readonly categories: CategoriesService,
  ) {}

  private today() { return v.todayIn(this.settings.timeZone) }
  private currentMonth() { return this.today().slice(0, 7) }

  private write<T>(userId: string, run: (db: Db) => Promise<T>) {
    return writeAs(this.pool, userId, v.normalizeName, run).catch(error => {
      if (isPgError(error, PG_UNIQUE_VIOLATION) && error.constraint === 'presupuestos_unico') {
        throw alreadyExists('Ya existe un presupuesto para esta categoría y período.')
      }
      throw error
    })
  }

  private async load(db: Db | Pool, userId: string, id: string) {
    const { rows } = await db.query<BudgetRow>(`${SELECT_BUDGET} WHERE b.usuario_id = $1 AND b.id = $3`, [userId, this.today(), id])
    if (!rows.length) throw notFound('El presupuesto ya no está disponible.')
    return rows[0]
  }

  private period(value: unknown) {
    if (!isPeriod(value)) throw invalid('Selecciona un mes y un año válidos.')
    if (value < this.currentMonth()) throw invalid('Selecciona el mes actual o uno futuro.')
    return value
  }

  private threshold(value: unknown) {
    const number = v.integer(value ?? 0)
    if (number === 0) return DEFAULT_THRESHOLD
    if (number === null || number < 1 || number > 100) throw invalid('Ingresa un porcentaje entero entre 1 y 100.')
    return number
  }

  private limit(value: unknown) {
    return v.amount(value, 'Ingresa un límite entero entre 1 y 999.999.999.999 CLP.')
  }

  async list(userId: string, req: { period?: unknown }) {
    const period = req.period ? (isPeriod(req.period) ? req.period : (() => { throw invalid('Selecciona un mes y un año válidos.') })()) : null
    const { rows } = await this.pool.query<BudgetRow>(
      `${SELECT_BUDGET} WHERE b.usuario_id = $1 AND ($3::TEXT IS NULL OR b.periodo = $3) ORDER BY b.periodo DESC, b.creado_en, b.id`,
      [userId, this.today(), period])
    return { budgets: rows.map(toBudget) }
  }

  async get(userId: string, req: { id?: unknown }) {
    return toBudget(await this.load(this.pool, userId, v.uuid(req.id, 'El presupuesto')))
  }

  async create(userId: string, req: Record<string, unknown>) {
    const categoryId = v.uuid(req.categoryId, 'La categoría')
    const period = this.period(req.period)
    const limit = this.limit(req.limit)
    const threshold = this.threshold(req.warningThreshold)
    const description = v.text(req.description, 'Descripción', { max: 160 })
    return this.write(userId, async db => {
      await this.categories.requireUsable(db, userId, categoryId, 'gasto').catch(() => {
        throw invalid('Selecciona una categoría de gasto válida.')
      })
      const id = randomUUID()
      await db.query(
        `INSERT INTO presupuestos (id, usuario_id, categoria_id, periodo, limite, umbral_alerta, descripcion)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`, [id, userId, categoryId, period, limit, threshold, description])
      await this.refreshAlerts(db, userId, [{ categoryId, period }])
      return toBudget(await this.load(db, userId, id))
    })
  }

  async update(userId: string, req: Record<string, unknown>) {
    const id = v.uuid(req.id, 'El presupuesto')
    const expected = v.version(req.expectedVersion)
    const limit = this.limit(req.limit)
    const threshold = this.threshold(req.warningThreshold)
    const description = v.text(req.description, 'Descripción', { max: 160 })
    return this.write(userId, async db => {
      const current = await this.load(db, userId, id)
      if (Number(current.version) !== expected) throw staleVersion('El presupuesto')
      if (current.periodo < this.currentMonth()) throw precondition('Los presupuestos de meses cerrados no se editan.')
      await db.query(
        `UPDATE presupuestos SET limite = $3, umbral_alerta = $4, descripcion = $5, version = version + 1,
           actualizado_en = greatest(CURRENT_TIMESTAMP, creado_en) WHERE usuario_id = $1 AND id = $2`,
        [userId, id, limit, threshold, description])
      await this.refreshAlerts(db, userId, [{ categoryId: current.categoria_id, period: current.periodo }])
      return toBudget(await this.load(db, userId, id))
    })
  }

  async remove(userId: string, req: Record<string, unknown>) {
    const id = v.uuid(req.id, 'El presupuesto')
    const expected = v.version(req.expectedVersion)
    await this.write(userId, async db => {
      const current = await this.load(db, userId, id)
      if (Number(current.version) !== expected) throw staleVersion('El presupuesto')
      await db.query('DELETE FROM presupuestos WHERE usuario_id = $1 AND id = $2', [userId, id])
    })
    return {}
  }

  async duplicate(userId: string, req: { budgetIds?: unknown; targetPeriod?: unknown; idempotencyKey?: unknown }) {
    const target = this.period(req.targetPeriod)
    const ids = Array.isArray(req.budgetIds) ? req.budgetIds.map(id => v.uuid(id, 'El presupuesto')) : []
    const unique = [...new Set(ids)]
    if (!unique.length || unique.length > 200) throw invalid('La planificación de origen cambió. Vuelve a abrir la copia.')
    return idempotent(this.pool, userId, req.idempotencyKey, 'DuplicateBudgets', v.normalizeName, async db => {
      const { rows } = await db.query<BudgetRow & { estado_categoria: string }>(
        `SELECT b.*, k.estado AS estado_categoria FROM presupuestos b JOIN categorias k ON k.id = b.categoria_id
         WHERE b.usuario_id = $1 AND b.id = ANY($2::UUID[])`, [userId, unique])
      if (rows.length !== unique.length) throw invalid('La planificación de origen cambió. Vuelve a abrir la copia.')
      if (rows.some(row => row.estado_categoria !== 'activa')) {
        throw precondition('Reactiva las categorías archivadas antes de crear presupuestos nuevos.')
      }
      const categories = rows.map(row => row.categoria_id)
      const conflict = await db.query(
        'SELECT 1 FROM presupuestos WHERE usuario_id = $1 AND periodo = $2 AND categoria_id = ANY($3::UUID[]) LIMIT 1',
        [userId, target, categories])
      if (conflict.rowCount || new Set(categories).size !== categories.length) {
        throw alreadyExists('El período de destino tiene categorías en conflicto.')
      }
      const created: string[] = []
      for (const row of rows) {
        const id = randomUUID()
        await db.query(
          `INSERT INTO presupuestos (id, usuario_id, categoria_id, periodo, limite, umbral_alerta, descripcion)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [id, userId, row.categoria_id, target, row.limite, row.umbral_alerta, row.descripcion])
        created.push(id)
      }
      await this.refreshAlerts(db, userId, categories.map(categoryId => ({ categoryId, period: target })))
      const result = await db.query<BudgetRow>(
        `${SELECT_BUDGET} WHERE b.usuario_id = $1 AND b.id = ANY($3::UUID[]) ORDER BY b.creado_en, b.id`,
        [userId, this.today(), created])
      return { budgets: result.rows.map(toBudget) }
    })
  }

  // Recalcula el aviso de los presupuestos afectados por un cambio de gasto.
  // Publica PresupuestoAlertaAlcanzada solo cuando el aviso sube en el mes actual.
  async refreshAlerts(db: Db, userId: string, targets: Array<{ categoryId: string | null; period: string }>) {
    const seen = new Set<string>()
    for (const { categoryId, period } of targets) {
      const key = `${categoryId}:${period}`
      if (!categoryId || seen.has(key)) continue
      seen.add(key)
      const { rows } = await db.query<BudgetRow>(
        `${SELECT_BUDGET} WHERE b.usuario_id = $1 AND b.categoria_id = $3 AND b.periodo = $4`,
        [userId, this.today(), categoryId, period])
      if (!rows.length) continue
      const budget = rows[0]
      const next = alertFor(Number(budget.gastado), Number(budget.limite), budget.umbral_alerta)
      if (next === budget.ultimo_aviso) continue
      await db.query('UPDATE presupuestos SET ultimo_aviso = $2 WHERE id = $1', [budget.id, next])
      if (RANK[next] > RANK[budget.ultimo_aviso] && budget.periodo === this.currentMonth()) {
        await emit(db, userId, 'PresupuestoAlertaAlcanzada', 'Presupuesto', budget.id, {
          presupuestoId: budget.id, categoriaId: budget.categoria_id, periodo: budget.periodo,
          limite: budget.limite, gastado: budget.gastado, umbralAlerta: budget.umbral_alerta, alerta: next,
        })
      }
    }
  }
}
