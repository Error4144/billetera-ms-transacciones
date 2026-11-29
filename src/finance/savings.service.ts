import { Inject, Injectable } from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { invalid, notFound, precondition, staleVersion } from '../grpc/errors'
import * as v from '../grpc/validation'
import { DATABASE_POOL, TRANSACTION_SETTINGS } from '../infrastructure/infrastructure.module'
import type { TransactionSettings } from '../infrastructure/settings'
import { idempotent, nextToken, readPage, timestamp, writeAs, type Db, type PageInput } from './db'
import { emit } from './events'

type GoalStatus = 'en-progreso' | 'pausada' | 'alcanzada' | 'finalizada' | 'cancelada'

interface GoalRow {
  id: string; nombre: string; descripcion: string; objetivo: string; fecha_objetivo: string | null
  plan_mensual: string | null; plantilla: string; icono: string; color: string; moneda: string; estado: GoalStatus
  reservado: string; creada_el: string; alcanzada_el: string | null; cerrada_el: string | null
  creado_en: Date; version: string
}

interface OperationRow {
  id: string; meta_id: string; cuenta_id: string; tipo: 'aporte' | 'liberacion'; fecha: string; monto: string
  descripcion: string; registrado_en: Date
}

const TEMPLATES = ['emergencia', 'tecnologia', 'viajes', 'educacion', 'vivienda', 'vehiculo', 'salud', 'compras', 'personal'] as const

const STATUS_PROTO: Record<GoalStatus, string> = {
  'en-progreso': 'SAVINGS_GOAL_STATUS_IN_PROGRESS', pausada: 'SAVINGS_GOAL_STATUS_PAUSED',
  alcanzada: 'SAVINGS_GOAL_STATUS_REACHED', finalizada: 'SAVINGS_GOAL_STATUS_FINISHED', cancelada: 'SAVINGS_GOAL_STATUS_CANCELLED',
}
const STATUS_DB = Object.fromEntries(Object.entries(STATUS_PROTO).map(([db, proto]) => [proto, db])) as Record<string, GoalStatus>

const TRANSITIONS: Record<string, { from: GoalStatus[]; to: GoalStatus }> = {
  SAVINGS_GOAL_ACTION_PAUSE: { from: ['en-progreso'], to: 'pausada' },
  SAVINGS_GOAL_ACTION_RESUME: { from: ['pausada'], to: 'en-progreso' },
  SAVINGS_GOAL_ACTION_FINISH: { from: ['alcanzada'], to: 'finalizada' },
  SAVINGS_GOAL_ACTION_CANCEL: { from: ['en-progreso', 'pausada'], to: 'cancelada' },
}

const SELECT_GOAL = `SELECT g.*, reservado_meta(g.id, NULL, $2::DATE)::TEXT AS reservado FROM metas_ahorro g`
const OPERATION_COLUMNS = 'id, meta_id, cuenta_id, tipo, fecha, monto, descripcion, registrado_en'

function toGoal(row: GoalRow) {
  return {
    id: row.id, name: row.nombre, description: row.descripcion, target: row.objetivo, targetDate: row.fecha_objetivo ?? '',
    monthlyPlan: row.plan_mensual ?? '0', template: row.plantilla, icon: row.icono, color: row.color, currency: row.moneda,
    status: STATUS_PROTO[row.estado], reserved: row.reservado, createdOn: row.creada_el, reachedOn: row.alcanzada_el ?? '',
    closedOn: row.cerrada_el ?? '', createdAt: timestamp(row.creado_en), version: row.version,
  }
}

function toOperation(row: OperationRow, goal?: GoalRow) {
  return {
    id: row.id, goalId: row.meta_id, accountId: row.cuenta_id,
    type: row.tipo === 'aporte' ? 'SAVINGS_OPERATION_TYPE_CONTRIBUTION' : 'SAVINGS_OPERATION_TYPE_RELEASE',
    date: row.fecha, amount: row.monto, description: row.descripcion, recordedAt: timestamp(row.registrado_en),
    goal: goal ? toGoal(goal) : null,
  }
}

@Injectable()
export class SavingsService {
  constructor(
    @Inject(DATABASE_POOL) private readonly pool: Pool,
    @Inject(TRANSACTION_SETTINGS) private readonly settings: TransactionSettings,
  ) {}

  private today() { return v.todayIn(this.settings.timeZone) }

  private async load(db: Db | Pool, userId: string, id: string) {
    const { rows } = await db.query<GoalRow>(`${SELECT_GOAL} WHERE g.usuario_id = $1 AND g.id = $3`, [userId, this.today(), id])
    if (!rows.length) throw notFound('La meta ya no está disponible.')
    return rows[0]
  }

  async list(userId: string, req: { status?: unknown }) {
    const status = typeof req.status === 'string' && STATUS_DB[req.status] ? STATUS_DB[req.status] : null
    const { rows } = await this.pool.query<GoalRow>(
      `${SELECT_GOAL} WHERE g.usuario_id = $1 AND ($3::TEXT IS NULL OR g.estado = $3) ORDER BY g.creado_en DESC, g.id`,
      [userId, this.today(), status])
    return { goals: rows.map(toGoal) }
  }

  async get(userId: string, req: { id?: unknown }) {
    return toGoal(await this.load(this.pool, userId, v.uuid(req.id, 'La meta')))
  }

  async listOperations(userId: string, req: { goalId?: unknown; page?: PageInput }) {
    const { limit, offset } = readPage(req.page)
    const goalId = v.optionalUuid(req.goalId, 'La meta')
    const where = 'WHERE usuario_id = $1 AND ($2::UUID IS NULL OR meta_id = $2)'
    const { rows } = await this.pool.query<OperationRow>(
      `SELECT ${OPERATION_COLUMNS} FROM operaciones_ahorro ${where} ORDER BY fecha DESC, registrado_en DESC, id LIMIT $3 OFFSET $4`,
      [userId, goalId, limit, offset])
    const count = await this.pool.query<{ total: string }>(`SELECT count(*) AS total FROM operaciones_ahorro ${where}`, [userId, goalId])
    const total = Number(count.rows[0].total)
    return { operations: rows.map(row => toOperation(row)), nextPageToken: nextToken(offset, limit, total), total }
  }

  private form(req: Record<string, unknown>, original?: GoalRow) {
    const targetDate = v.optionalIsoDate(req.targetDate, 'Elige una fecha posterior a hoy.')
    if (targetDate && targetDate !== original?.fecha_objetivo && targetDate <= this.today()) {
      throw invalid('Elige una fecha posterior a hoy.')
    }
    const plan = v.integer(req.monthlyPlan ?? 0)
    if (plan === null || plan < 0 || plan > v.MAX_AMOUNT) throw invalid('Ingresa un aporte positivo en pesos o deja el campo vacío.')
    return {
      name: v.text(req.name, 'Nombre', { min: 1, max: 90 }),
      description: v.text(req.description, 'Descripción', { max: 500 }),
      target: v.amount(req.target, 'Ingresa un monto objetivo positivo en pesos enteros.'),
      targetDate,
      monthlyPlan: plan === 0 ? null : plan,
      icon: v.oneOf(req.icon || original?.icono || req.template, TEMPLATES, 'Elige una categoría visual y un icono válidos.'),
      color: v.color(req.color),
    }
  }

  async create(userId: string, req: Record<string, unknown>) {
    const form = this.form(req)
    const template = v.oneOf(req.template, TEMPLATES, 'Elige una categoría visual y un icono válidos.')
    const initialAmount = v.integer(req.initialAmount ?? 0)
    if (initialAmount === null || initialAmount < 0) throw invalid('Ingresa un aporte inicial positivo en pesos enteros.')
    const initialAccount = initialAmount > 0 ? v.uuid(req.initialAccountId, 'La cuenta del aporte inicial') : null
    return idempotent(this.pool, userId, req.idempotencyKey, 'CreateSavingsGoal', v.normalizeName, async db => {
      const id = randomUUID()
      const today = this.today()
      await db.query(
        `INSERT INTO metas_ahorro (id, usuario_id, nombre, descripcion, objetivo, fecha_objetivo, plan_mensual, plantilla,
           icono, color, creada_el) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [id, userId, form.name, form.description, form.target, form.targetDate, form.monthlyPlan, template, form.icon, form.color, today])
      if (initialAccount) {
        await this.contribute(db, userId, await this.load(db, userId, id),
          { accountId: initialAccount, date: today, amount: initialAmount, description: 'Aporte inicial' })
      }
      return toGoal(await this.load(db, userId, id))
    })
  }

  async update(userId: string, req: Record<string, unknown>) {
    const id = v.uuid(req.id, 'La meta')
    const expected = v.version(req.expectedVersion)
    return writeAs(this.pool, userId, v.normalizeName, async db => {
      const current = await this.load(db, userId, id)
      if (Number(current.version) !== expected) throw staleVersion('La meta')
      if (current.estado !== 'en-progreso') throw precondition('Solo puedes editar metas en progreso.')
      const form = this.form(req, current)
      const reserved = Number(current.reservado)
      if (form.target < reserved) throw invalid('Libera primero el dinero que excede este objetivo.')
      const reached = form.target === reserved
      await db.query(
        `UPDATE metas_ahorro SET nombre = $3, descripcion = $4, objetivo = $5, fecha_objetivo = $6, plan_mensual = $7,
           icono = $8, color = $9, estado = $10, alcanzada_el = $11, version = version + 1,
           actualizado_en = greatest(CURRENT_TIMESTAMP, creado_en) WHERE usuario_id = $1 AND id = $2`,
        [userId, id, form.name, form.description, form.target, form.targetDate, form.monthlyPlan, form.icon, form.color,
          reached ? 'alcanzada' : 'en-progreso', reached ? this.today() : null])
      const row = await this.load(db, userId, id)
      if (reached) await this.emitGoal(db, userId, 'MetaAhorroAlcanzada', row)
      return toGoal(row)
    })
  }

  async changeStatus(userId: string, req: Record<string, unknown>) {
    const id = v.uuid(req.id, 'La meta')
    const expected = v.version(req.expectedVersion)
    const transition = TRANSITIONS[String(req.action)]
    if (!transition) throw invalid('Elige una acción válida.')
    return writeAs(this.pool, userId, v.normalizeName, async db => {
      const current = await this.load(db, userId, id)
      if (current.estado === transition.to) return toGoal(current)
      if (Number(current.version) !== expected) throw staleVersion('La meta')
      if (!transition.from.includes(current.estado)) throw precondition('La acción ya no está disponible para esta meta.')
      const today = this.today()
      const closes = transition.to === 'finalizada' || transition.to === 'cancelada'
      if (closes) {
        // Al cerrar se libera todo lo reservado, cuenta por cuenta.
        const { rows } = await db.query<{ cuenta_id: string; monto: string }>(
          `SELECT cuenta_id, reservado_meta($1, cuenta_id, $2::DATE)::TEXT AS monto
             FROM (SELECT DISTINCT cuenta_id FROM operaciones_ahorro WHERE meta_id = $1) x`, [id, today])
        for (const row of rows.filter(item => Number(item.monto) > 0)) {
          await db.query(
            `INSERT INTO operaciones_ahorro (id, usuario_id, meta_id, cuenta_id, tipo, fecha, monto, descripcion)
             VALUES ($1, $2, $3, $4, 'liberacion', $5, $6, $7)`,
            [randomUUID(), userId, id, row.cuenta_id, today, row.monto,
              transition.to === 'finalizada' ? 'Liberación por cierre de la meta' : 'Liberación por cancelación'])
        }
      }
      await db.query(
        `UPDATE metas_ahorro SET estado = $3, cerrada_el = $4, version = version + 1,
           actualizado_en = greatest(CURRENT_TIMESTAMP, creado_en) WHERE usuario_id = $1 AND id = $2`,
        [userId, id, transition.to, closes ? today : null])
      const row = await this.load(db, userId, id)
      if (closes) await this.emitGoal(db, userId, 'MetaAhorroCerrada', row)
      return toGoal(row)
    })
  }

  private reservationDraft(req: Record<string, unknown>) {
    return {
      goalId: v.uuid(req.goalId, 'La meta'),
      accountId: v.uuid(req.accountId, 'La cuenta'),
      date: v.isoDate(req.date, 'Elige una fecha entre la creación de la meta, la apertura de la cuenta y hoy.'),
      amount: v.amount(req.amount, 'Ingresa un monto positivo en pesos enteros.'),
      description: v.text(req.description, 'Descripción', { max: 500 }),
    }
  }

  async reserve(userId: string, req: Record<string, unknown>) {
    const draft = this.reservationDraft(req)
    return idempotent(this.pool, userId, req.idempotencyKey, 'ReserveSavings', v.normalizeName, async db =>
      this.contribute(db, userId, await this.load(db, userId, draft.goalId), draft))
  }

  async release(userId: string, req: Record<string, unknown>) {
    const draft = this.reservationDraft(req)
    return idempotent(this.pool, userId, req.idempotencyKey, 'ReleaseSavings', v.normalizeName, async db => {
      const goal = await this.load(db, userId, draft.goalId)
      if (goal.estado === 'cancelada' || goal.estado === 'finalizada') throw precondition('La meta ya está cerrada.')
      await this.checkDates(db, userId, goal, draft, false)
      const { rows } = await db.query<{ capacidad: string }>(
        `SELECT min(reservado_meta($1, $2, d))::TEXT AS capacidad FROM (
           SELECT $3::DATE AS d UNION SELECT $4::DATE
           UNION SELECT fecha FROM operaciones_ahorro WHERE meta_id = $1 AND cuenta_id = $2 AND fecha BETWEEN $3 AND $4) x`,
        [goal.id, draft.accountId, draft.date, this.today()])
      if (draft.amount > Number(rows[0].capacidad)) {
        throw invalid('El monto supera la reserva liberable de esta meta en la cuenta para esa fecha.')
      }
      const operation = await this.insertOperation(db, userId, 'liberacion', draft)
      if (goal.estado === 'alcanzada') {
        await db.query(
          `UPDATE metas_ahorro SET estado = 'en-progreso', alcanzada_el = NULL, version = version + 1,
             actualizado_en = greatest(CURRENT_TIMESTAMP, creado_en) WHERE id = $1`, [goal.id])
      }
      return toOperation(operation, await this.load(db, userId, goal.id))
    })
  }

  private async checkDates(db: Db, userId: string, goal: GoalRow, draft: { accountId: string; date: string }, requireActive: boolean) {
    const { rows } = await db.query<{ estado: string; abierta_el: string }>(
      'SELECT estado, abierta_el FROM cuentas WHERE usuario_id = $1 AND id = $2', [userId, draft.accountId])
    if (!rows.length || (requireActive && rows[0].estado !== 'activa')) throw invalid('Selecciona una cuenta activa.')
    if (draft.date < goal.creada_el || draft.date < rows[0].abierta_el || draft.date > this.today()) {
      throw invalid('Elige una fecha entre la creación de la meta, la apertura de la cuenta y hoy.')
    }
  }

  private async contribute(db: Db, userId: string, goal: GoalRow,
    draft: { accountId: string; date: string; amount: number; description: string }) {
    if (goal.estado !== 'en-progreso') throw precondition('Solo las metas en progreso admiten aportes.')
    await this.checkDates(db, userId, goal, draft, true)
    const today = this.today()
    const over = await db.query<{ maximo: string }>(
      `SELECT max(reservado_meta($1, NULL, d))::TEXT AS maximo FROM (
         SELECT $2::DATE AS d UNION SELECT $3::DATE
         UNION SELECT fecha FROM operaciones_ahorro WHERE meta_id = $1 AND fecha BETWEEN $2 AND $3) x`,
      [goal.id, draft.date, today])
    if (draft.amount + Number(over.rows[0].maximo) > Number(goal.objetivo)) {
      throw invalid('El aporte supera el monto restante de la meta para esa fecha.')
    }
    const operation = await this.insertOperation(db, userId, 'aporte', { ...draft, goalId: goal.id })
    // Después del aporte, ni la cuenta ni el total de cuentas pueden quedar con reservas mayores al saldo.
    const free = await db.query<{ cuenta: string | null; total: string | null }>(
      `SELECT min(saldo_en($2, d) - reservado_en($2, d))::TEXT AS cuenta,
              min((SELECT sum(saldo_en(c.id, d) - reservado_en(c.id, d)) FROM cuentas c WHERE c.usuario_id = $1))::TEXT AS total
         FROM fechas_control($2, $3::DATE) AS d`, [userId, draft.accountId, draft.date])
    if (Number(free.rows[0].cuenta) < 0 || Number(free.rows[0].total) < 0) {
      throw invalid('La cuenta no tiene dinero libre suficiente para ese aporte.')
    }
    let row = await this.load(db, userId, goal.id)
    if (Number(row.reservado) === Number(row.objetivo)) {
      await db.query(
        `UPDATE metas_ahorro SET estado = 'alcanzada', alcanzada_el = $2, version = version + 1,
           actualizado_en = greatest(CURRENT_TIMESTAMP, creado_en) WHERE id = $1`, [goal.id, today])
      row = await this.load(db, userId, goal.id)
      await this.emitGoal(db, userId, 'MetaAhorroAlcanzada', row)
    }
    return toOperation(operation, row)
  }

  private async insertOperation(db: Db, userId: string, type: 'aporte' | 'liberacion',
    draft: { goalId: string; accountId: string; date: string; amount: number; description: string }) {
    const { rows } = await db.query<OperationRow>(
      `INSERT INTO operaciones_ahorro (id, usuario_id, meta_id, cuenta_id, tipo, fecha, monto, descripcion)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${OPERATION_COLUMNS}`,
      [randomUUID(), userId, draft.goalId, draft.accountId, type, draft.date, draft.amount, draft.description])
    return rows[0]
  }

  private emitGoal(db: Db, userId: string, type: 'MetaAhorroAlcanzada' | 'MetaAhorroCerrada', row: GoalRow) {
    return emit(db, userId, type, 'MetaAhorro', row.id, {
      metaId: row.id, nombre: row.nombre, objetivo: row.objetivo, reservado: row.reservado, estado: row.estado,
    })
  }
}
