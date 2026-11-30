import { Inject, Injectable } from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { classification, movementType } from '../grpc/enums'
import { invalid, notFound, precondition, staleVersion } from '../grpc/errors'
import * as v from '../grpc/validation'
import { DATABASE_POOL, TRANSACTION_SETTINGS } from '../infrastructure/infrastructure.module'
import type { TransactionSettings } from '../infrastructure/settings'
import { AccountsService } from './accounts.service'
import { assertBalances } from './balances'
import { BudgetsService } from './budgets.service'
import { CategoriesService } from './categories.service'
import { idempotent, nextToken, readPage, timestamp, writeAs, type Db, type PageInput } from './db'
import { emit } from './events'

interface MovementRow {
  id: string; tipo: 'gasto' | 'ingreso' | 'transferencia'; cuenta_id: string; monto: string; fecha: string
  descripcion: string; categoria_id: string | null; cuenta_destino_id: string | null
  clasificacion: string | null; compromiso_id: string | null; creado_en: Date; version: string
}

const COLUMNS = `id, tipo, cuenta_id, monto, fecha, descripcion, categoria_id, cuenta_destino_id,
  clasificacion, compromiso_id, creado_en, version`

export function toMovement(row: MovementRow) {
  return {
    id: row.id, type: movementType.toProto(row.tipo), accountId: row.cuenta_id, amount: row.monto,
    date: row.fecha, description: row.descripcion, categoryId: row.categoria_id ?? '',
    destinationId: row.cuenta_destino_id ?? '',
    classification: row.clasificacion ? classification.toProto(row.clasificacion as never) : 'MICRO_EXPENSE_CLASSIFICATION_UNSPECIFIED',
    commitmentId: row.compromiso_id ?? '', createdAt: timestamp(row.creado_en), version: row.version,
  }
}

export interface MovementDraft {
  type: 'gasto' | 'ingreso' | 'transferencia'; accountId: string; amount: number; date: string; description: string
  categoryId: string | null; destinationId: string | null; classification: string | null
}

@Injectable()
export class MovementsService {
  constructor(
    @Inject(DATABASE_POOL) private readonly pool: Pool,
    @Inject(TRANSACTION_SETTINGS) private readonly settings: TransactionSettings,
    private readonly accounts: AccountsService,
    private readonly categories: CategoriesService,
    private readonly budgets: BudgetsService,
  ) {}

  // Datos del evento para Notificaciones (sin descripción libre del usuario).
  private eventData(row: MovementRow) {
    return {
      movimientoId: row.id, tipo: row.tipo, monto: row.monto, fecha: row.fecha, cuentaId: row.cuenta_id,
      cuentaDestinoId: row.cuenta_destino_id, categoriaId: row.categoria_id, compromisoId: row.compromiso_id,
    }
  }

  private budgetTargets(...rows: Array<{ tipo: string; categoria_id: string | null; fecha: string }>) {
    return rows.filter(row => row.tipo === 'gasto').map(row => ({ categoryId: row.categoria_id, period: row.fecha.slice(0, 7) }))
  }

  private today() { return v.todayIn(this.settings.timeZone) }

  async load(db: Db | Pool, userId: string, id: string) {
    const { rows } = await db.query<MovementRow>(
      `SELECT ${COLUMNS} FROM movimientos WHERE usuario_id = $1 AND id = $2`, [userId, id])
    if (!rows.length) throw notFound('El movimiento ya no está disponible.')
    return rows[0]
  }

  async list(userId: string, req: {
    page?: PageInput; range?: { from?: unknown; to?: unknown } | null; type?: unknown
    accountId?: unknown; categoryId?: unknown; search?: unknown
  }) {
    const { limit, offset } = readPage(req.page)
    const filters = [
      userId,
      v.optionalIsoDate(req.range?.from, 'La fecha inicial no es válida.'),
      v.optionalIsoDate(req.range?.to, 'La fecha final no es válida.'),
      movementType.optionalToDb(req.type),
      v.optionalUuid(req.accountId, 'La cuenta'),
      v.optionalUuid(req.categoryId, 'La categoría'),
      typeof req.search === 'string' && req.search.trim() ? `%${req.search.trim().replace(/[\\%_]/g, '\\$&')}%` : null,
    ]
    const where = `WHERE usuario_id = $1 AND ($2::DATE IS NULL OR fecha >= $2) AND ($3::DATE IS NULL OR fecha <= $3)
      AND ($4::TEXT IS NULL OR tipo = $4) AND ($5::UUID IS NULL OR cuenta_id = $5 OR cuenta_destino_id = $5)
      AND ($6::UUID IS NULL OR categoria_id = $6) AND ($7::TEXT IS NULL OR descripcion ILIKE $7)`
    const { rows } = await this.pool.query<MovementRow>(
      `SELECT ${COLUMNS} FROM movimientos ${where} ORDER BY fecha DESC, creado_en DESC, id DESC LIMIT $8 OFFSET $9`,
      [...filters, limit, offset])
    const count = await this.pool.query<{ total: string }>(`SELECT count(*) AS total FROM movimientos ${where}`, filters)
    const total = Number(count.rows[0].total)
    return { movements: rows.map(toMovement), nextPageToken: nextToken(offset, limit, total), total }
  }

  async get(userId: string, req: { id?: unknown }) {
    return toMovement(await this.load(this.pool, userId, v.uuid(req.id, 'El movimiento')))
  }

  draft(req: Record<string, unknown>): MovementDraft {
    const type = movementType.toDb(req.type)
    const transfer = type === 'transferencia'
    return {
      type,
      accountId: v.uuid(req.accountId, 'La cuenta'),
      amount: v.amount(req.amount),
      date: v.isoDate(req.date),
      description: v.text(req.description, 'Descripción', { max: 200 }),
      categoryId: transfer ? null : v.uuid(req.categoryId, 'La categoría'),
      destinationId: transfer ? v.uuid(req.destinationId, 'La cuenta de destino') : null,
      classification: type === 'gasto' ? (classification.optionalToDb(req.classification) ?? 'automatica') : null,
    }
  }

  // Validaciones que dependen de la base (cuentas activas, categoría compatible, fechas).
  async validate(db: Db, userId: string, draft: MovementDraft, existing?: MovementRow, retainedCategoryId?: string | null) {
    if (draft.date > this.today()) throw invalid('La fecha debe ser hoy o anterior.')
    await this.accounts.requireActive(db, userId, draft.accountId, draft.date)
    if (draft.type === 'transferencia') {
      if (draft.destinationId === draft.accountId) throw invalid('Selecciona una cuenta activa distinta del origen.')
      await this.accounts.requireActive(db, userId, draft.destinationId!, draft.date, 'Selecciona una cuenta activa distinta del origen.')
    } else {
      const retained = existing?.tipo === draft.type ? existing.categoria_id : (retainedCategoryId ?? null)
      await this.categories.requireUsable(db, userId, draft.categoryId!, draft.type, retained)
    }
  }

  // Inserta dentro de una transacción existente (también lo usan los compromisos).
  // retainedCategoryId: al confirmar un compromiso se acepta su categoría aunque esté archivada.
  async insert(db: Db, userId: string, draft: MovementDraft, commitmentId: string | null = null, retainedCategoryId: string | null = null) {
    await this.validate(db, userId, draft, undefined, retainedCategoryId)
    const id = randomUUID()
    await db.query(
      `INSERT INTO movimientos (id, usuario_id, tipo, cuenta_id, monto, fecha, descripcion, categoria_id,
         cuenta_destino_id, clasificacion, compromiso_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [id, userId, draft.type, draft.accountId, draft.amount, draft.date, draft.description, draft.categoryId,
        draft.destinationId, draft.classification, commitmentId])
    await assertBalances(db, [draft.accountId, ...(draft.destinationId ? [draft.destinationId] : [])], draft.date,
      draft.type === 'transferencia' ? draft.accountId : null)
    const row = await this.load(db, userId, id)
    await emit(db, userId, 'MovimientoRegistrado', 'Movimiento', id, this.eventData(row))
    await this.budgets.refreshAlerts(db, userId, this.budgetTargets(row))
    return row
  }

  async create(userId: string, req: Record<string, unknown>) {
    const draft = this.draft(req)
    return idempotent(this.pool, userId, req.idempotencyKey, 'CreateMovement', v.normalizeName,
      async db => toMovement(await this.insert(db, userId, draft)), {
        schema: 'CreateMovement:v1', type: draft.type, accountId: draft.accountId,
        destinationId: draft.destinationId, amount: draft.amount, date: draft.date,
        categoryId: draft.categoryId, description: draft.description,
        classification: draft.classification, commitmentId: null,
      })
  }

  async update(userId: string, req: Record<string, unknown>) {
    const id = v.uuid(req.id, 'El movimiento')
    const expected = v.version(req.expectedVersion)
    const draft = this.draft(req)
    return writeAs(this.pool, userId, v.normalizeName, async db => {
      const existing = await this.load(db, userId, id)
      if (Number(existing.version) !== expected) throw staleVersion('El movimiento')
      if (existing.compromiso_id && (draft.date !== existing.fecha || draft.amount !== Number(existing.monto)
          || draft.accountId !== existing.cuenta_id || draft.type !== existing.tipo)) {
        throw precondition('El movimiento está vinculado a un compromiso confirmado. Conserva su tipo, fecha, monto y cuenta.')
      }
      await this.validate(db, userId, draft, existing)
      await db.query(
        `UPDATE movimientos SET tipo = $3, cuenta_id = $4, monto = $5, fecha = $6, descripcion = $7, categoria_id = $8,
           cuenta_destino_id = $9, clasificacion = $10, version = version + 1,
           actualizado_en = greatest(CURRENT_TIMESTAMP, creado_en)
         WHERE usuario_id = $1 AND id = $2`,
        [userId, id, draft.type, draft.accountId, draft.amount, draft.date, draft.description, draft.categoryId,
          draft.destinationId, draft.classification])
      const affected = [existing.cuenta_id, existing.cuenta_destino_id, draft.accountId, draft.destinationId]
        .filter((item): item is string => Boolean(item))
      const from = existing.fecha < draft.date ? existing.fecha : draft.date
      await assertBalances(db, affected, from, draft.type === 'transferencia' ? draft.accountId : null)
      const row = await this.load(db, userId, id)
      await emit(db, userId, 'MovimientoActualizado', 'Movimiento', id, this.eventData(row))
      await this.budgets.refreshAlerts(db, userId, this.budgetTargets(existing, row))
      return toMovement(row)
    })
  }

  async remove(userId: string, req: Record<string, unknown>) {
    const id = v.uuid(req.id, 'El movimiento')
    const expected = v.version(req.expectedVersion)
    await writeAs(this.pool, userId, v.normalizeName, async db => {
      const existing = await this.load(db, userId, id)
      if (Number(existing.version) !== expected) throw staleVersion('El movimiento')
      if (existing.compromiso_id) throw precondition('Revisa el compromiso asociado antes de corregir esta operación confirmada.')
      await db.query('DELETE FROM movimientos WHERE usuario_id = $1 AND id = $2', [userId, id])
      const affected = [existing.cuenta_id, existing.cuenta_destino_id].filter((item): item is string => Boolean(item))
      await assertBalances(db, affected, existing.fecha)
      await emit(db, userId, 'MovimientoEliminado', 'Movimiento', id, this.eventData(existing))
      await this.budgets.refreshAlerts(db, userId, this.budgetTargets(existing))
    })
    return {}
  }

  async classify(userId: string, req: { movementIds?: unknown; classification?: unknown }) {
    const ids = Array.isArray(req.movementIds) ? req.movementIds.map(id => v.uuid(id, 'El movimiento')) : []
    const unique = [...new Set(ids)]
    const value = classification.toDb(req.classification)
    const changed = 'La selección cambió. Vuelve a seleccionar los gastos que quieras clasificar.'
    if (!unique.length || unique.length > 500) throw invalid(changed)
    return writeAs(this.pool, userId, v.normalizeName, async db => {
      const { rows } = await db.query<MovementRow>(
        `UPDATE movimientos SET clasificacion = $3, version = version + 1,
           actualizado_en = greatest(CURRENT_TIMESTAMP, creado_en)
         WHERE usuario_id = $1 AND id = ANY($2::UUID[]) AND tipo = 'gasto'
         RETURNING ${COLUMNS}`, [userId, unique, value])
      if (rows.length !== unique.length) throw invalid(changed)
      return { movements: rows.map(toMovement) }
    })
  }
}
