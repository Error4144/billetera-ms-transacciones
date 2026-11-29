import { Inject, Injectable } from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { invalid, notFound, precondition, staleVersion } from '../grpc/errors'
import * as v from '../grpc/validation'
import { DATABASE_POOL, TRANSACTION_SETTINGS } from '../infrastructure/infrastructure.module'
import type { TransactionSettings } from '../infrastructure/settings'
import { CategoriesService } from './categories.service'
import { idempotent, nextToken, readPage, timestamp, writeAs, type Db, type PageInput } from './db'
import { emit } from './events'
import { MovementsService } from './movements.service'

type CommitmentType = 'cobro' | 'pago'
type CommitmentStatus = 'pendiente' | 'confirmado' | 'cancelado'

interface CommitmentRow {
  id: string; tipo: CommitmentType; nombre: string; monto: string; moneda: string; cuenta_id: string; categoria_id: string
  fecha_vencimiento: string; fecha_vencimiento_original: string | null; notas: string; estado: CommitmentStatus
  fecha_efectiva: string | null; confirmado_en: Date | null; cancelado_en: Date | null; creado_en: Date
  version: string; movimiento_id: string | null
}

const SELECT_COMMITMENT = `SELECT c.*, m.id AS movimiento_id FROM compromisos c
  LEFT JOIN movimientos m ON m.compromiso_id = c.id`

const TYPES: Record<string, CommitmentType> = { COMMITMENT_TYPE_RECEIPT: 'cobro', COMMITMENT_TYPE_PAYMENT: 'pago' }
const TYPES_PROTO: Record<CommitmentType, string> = { cobro: 'COMMITMENT_TYPE_RECEIPT', pago: 'COMMITMENT_TYPE_PAYMENT' }
const STATUSES: Record<string, CommitmentStatus> = {
  COMMITMENT_STATUS_PENDING: 'pendiente', COMMITMENT_STATUS_CONFIRMED: 'confirmado', COMMITMENT_STATUS_CANCELLED: 'cancelado',
}
const STATUSES_PROTO: Record<CommitmentStatus, string> = {
  pendiente: 'COMMITMENT_STATUS_PENDING', confirmado: 'COMMITMENT_STATUS_CONFIRMED', cancelado: 'COMMITMENT_STATUS_CANCELLED',
}

function toCommitment(row: CommitmentRow) {
  return {
    id: row.id, type: TYPES_PROTO[row.tipo], name: row.nombre, amount: row.monto, currency: row.moneda,
    accountId: row.cuenta_id, categoryId: row.categoria_id, dueDate: row.fecha_vencimiento,
    originalDueDate: row.fecha_vencimiento_original ?? '', notes: row.notas, status: STATUSES_PROTO[row.estado],
    movementId: row.movimiento_id ?? '', effectiveDate: row.fecha_efectiva ?? '',
    confirmedAt: timestamp(row.confirmado_en), cancelledAt: timestamp(row.cancelado_en),
    createdAt: timestamp(row.creado_en), version: row.version,
  }
}

const optionalEnum = <T>(map: Record<string, T>, value: unknown) =>
  typeof value === 'string' && map[value] ? map[value] : null

@Injectable()
export class CommitmentsService {
  constructor(
    @Inject(DATABASE_POOL) private readonly pool: Pool,
    @Inject(TRANSACTION_SETTINGS) private readonly settings: TransactionSettings,
    private readonly categories: CategoriesService,
    private readonly movements: MovementsService,
  ) {}

  private today() { return v.todayIn(this.settings.timeZone) }

  private async load(db: Db | Pool, userId: string, id: string) {
    const { rows } = await db.query<CommitmentRow>(`${SELECT_COMMITMENT} WHERE c.usuario_id = $1 AND c.id = $2`, [userId, id])
    if (!rows.length) throw notFound('El compromiso ya no está disponible.')
    return rows[0]
  }

  private eventData(row: CommitmentRow) {
    return {
      compromisoId: row.id, tipo: row.tipo, nombre: row.nombre, monto: row.monto, fechaVencimiento: row.fecha_vencimiento,
      cuentaId: row.cuenta_id, categoriaId: row.categoria_id, estado: row.estado,
    }
  }

  async list(userId: string, req: {
    page?: PageInput; due?: { from?: unknown; to?: unknown } | null; type?: unknown; status?: unknown
    onlyOverdue?: unknown; accountId?: unknown; categoryId?: unknown; search?: unknown
  }) {
    const { limit, offset } = readPage(req.page)
    const search = typeof req.search === 'string' && req.search.trim() ? `%${req.search.trim().replace(/[\\%_]/g, '\\$&')}%` : null
    const filters = [
      userId,
      v.optionalIsoDate(req.due?.from, 'La fecha inicial no es válida.'),
      v.optionalIsoDate(req.due?.to, 'La fecha final no es válida.'),
      optionalEnum(TYPES, req.type), optionalEnum(STATUSES, req.status),
      req.onlyOverdue === true ? this.today() : null,
      v.optionalUuid(req.accountId, 'La cuenta'), v.optionalUuid(req.categoryId, 'La categoría'), search,
    ]
    const where = `WHERE c.usuario_id = $1 AND ($2::DATE IS NULL OR c.fecha_vencimiento >= $2)
      AND ($3::DATE IS NULL OR c.fecha_vencimiento <= $3) AND ($4::TEXT IS NULL OR c.tipo = $4)
      AND ($5::TEXT IS NULL OR c.estado = $5)
      AND ($6::DATE IS NULL OR (c.estado = 'pendiente' AND c.fecha_vencimiento < $6))
      AND ($7::UUID IS NULL OR c.cuenta_id = $7) AND ($8::UUID IS NULL OR c.categoria_id = $8)
      AND ($9::TEXT IS NULL OR c.nombre ILIKE $9 OR c.notas ILIKE $9)`
    const { rows } = await this.pool.query<CommitmentRow>(
      `${SELECT_COMMITMENT} ${where} ORDER BY c.fecha_vencimiento, c.creado_en, c.id LIMIT $10 OFFSET $11`,
      [...filters, limit, offset])
    const count = await this.pool.query<{ total: string }>(`SELECT count(*) AS total FROM compromisos c ${where}`, filters)
    const total = Number(count.rows[0].total)
    return { commitments: rows.map(toCommitment), nextPageToken: nextToken(offset, limit, total), total }
  }

  async get(userId: string, req: { id?: unknown }) {
    return toCommitment(await this.load(this.pool, userId, v.uuid(req.id, 'El compromiso')))
  }

  private form(req: Record<string, unknown>) {
    return {
      name: v.text(req.name, 'Nombre', { min: 1, max: 120 }),
      amount: v.amount(req.amount, 'Ingresa un monto positivo en pesos enteros, hasta 999.999.999.999 CLP.'),
      accountId: v.uuid(req.accountId, 'La cuenta'),
      categoryId: v.uuid(req.categoryId, 'La categoría'),
      dueDate: v.isoDate(req.dueDate, 'Ingresa una fecha de vencimiento válida.'),
      notes: v.text(req.notes, 'Notas', { max: 500 }),
    }
  }

  private async validate(db: Db, userId: string, type: CommitmentType, form: ReturnType<CommitmentsService['form']>,
    original?: CommitmentRow) {
    const account = await db.query<{ estado: string; abierta_el: string }>(
      'SELECT estado, abierta_el FROM cuentas WHERE usuario_id = $1 AND id = $2', [userId, form.accountId])
    if (!account.rowCount || account.rows[0].estado !== 'activa') throw invalid('Selecciona una cuenta activa.')
    await this.categories.requireUsable(db, userId, form.categoryId, type === 'cobro' ? 'ingreso' : 'gasto', original?.categoria_id)
    if (form.dueDate < account.rows[0].abierta_el) {
      throw invalid('El vencimiento debe ser igual o posterior a la apertura de la cuenta.')
    }
    if (original && form.dueDate !== original.fecha_vencimiento && form.dueDate < this.today()) {
      throw invalid('Para reprogramar, elige hoy o una fecha futura.')
    }
  }

  async create(userId: string, req: Record<string, unknown>) {
    const type = TYPES[String(req.type)]
    if (!type) throw invalid('Selecciona cobro o pago.')
    const form = this.form(req)
    return writeAs(this.pool, userId, v.normalizeName, async db => {
      await this.validate(db, userId, type, form)
      const id = randomUUID()
      await db.query(
        `INSERT INTO compromisos (id, usuario_id, tipo, nombre, monto, cuenta_id, categoria_id, fecha_vencimiento, notas)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [id, userId, type, form.name, form.amount, form.accountId, form.categoryId, form.dueDate, form.notes])
      const row = await this.load(db, userId, id)
      await emit(db, userId, 'CompromisoCreado', 'Compromiso', id, this.eventData(row))
      return toCommitment(row)
    })
  }

  async update(userId: string, req: Record<string, unknown>) {
    const id = v.uuid(req.id, 'El compromiso')
    const expected = v.version(req.expectedVersion)
    const form = this.form(req)
    return writeAs(this.pool, userId, v.normalizeName, async db => {
      const current = await this.load(db, userId, id)
      if (Number(current.version) !== expected) throw staleVersion('El compromiso')
      if (current.estado !== 'pendiente') throw precondition('Solo se pueden editar compromisos pendientes.')
      await this.validate(db, userId, current.tipo, form, current)
      const original = current.fecha_vencimiento_original
        ?? (current.fecha_vencimiento === form.dueDate ? null : current.fecha_vencimiento)
      await db.query(
        `UPDATE compromisos SET nombre = $3, monto = $4, cuenta_id = $5, categoria_id = $6, fecha_vencimiento = $7,
           fecha_vencimiento_original = $8, notas = $9, version = version + 1,
           actualizado_en = greatest(CURRENT_TIMESTAMP, creado_en)
         WHERE usuario_id = $1 AND id = $2`,
        [userId, id, form.name, form.amount, form.accountId, form.categoryId, form.dueDate, original, form.notes])
      const row = await this.load(db, userId, id)
      await emit(db, userId, 'CompromisoActualizado', 'Compromiso', id, this.eventData(row))
      return toCommitment(row)
    })
  }

  async confirm(userId: string, req: Record<string, unknown>) {
    const id = v.uuid(req.id, 'El compromiso')
    const expected = v.version(req.expectedVersion)
    const effectiveDate = v.isoDate(req.effectiveDate, 'Ingresa una fecha efectiva válida.')
    return idempotent(this.pool, userId, req.idempotencyKey, 'ConfirmCommitment', v.normalizeName, async db => {
      const current = await this.load(db, userId, id)
      if (current.estado === 'confirmado') {
        if (current.fecha_efectiva === effectiveDate) return toCommitment(current)
        throw precondition('El compromiso ya fue confirmado con otra fecha efectiva.')
      }
      if (current.estado === 'cancelado') throw precondition('El compromiso fue cancelado.')
      if (Number(current.version) !== expected) throw staleVersion('El compromiso')
      const account = await db.query<{ estado: string; abierta_el: string }>(
        'SELECT estado, abierta_el FROM cuentas WHERE id = $1', [current.cuenta_id])
      if (account.rows[0].estado !== 'activa') {
        throw precondition('Reactiva la cuenta asociada o edita el compromiso para elegir una cuenta activa.')
      }
      if (effectiveDate > this.today()) throw invalid('La fecha efectiva debe ser hoy o anterior.')
      if (effectiveDate < account.rows[0].abierta_el) {
        throw invalid('La fecha efectiva debe ser igual o posterior a la apertura de la cuenta.')
      }
      // Primero se confirma (el movimiento referencia al compromiso), luego se crea el movimiento.
      await db.query(
        `UPDATE compromisos SET estado = 'confirmado', fecha_efectiva = $3, confirmado_en = CURRENT_TIMESTAMP,
           version = version + 1, actualizado_en = greatest(CURRENT_TIMESTAMP, creado_en)
         WHERE usuario_id = $1 AND id = $2`, [userId, id, effectiveDate])
      await this.movements.insert(db, userId, {
        type: current.tipo === 'cobro' ? 'ingreso' : 'gasto', accountId: current.cuenta_id, amount: Number(current.monto),
        date: effectiveDate, description: current.nombre.slice(0, 200), categoryId: current.categoria_id,
        destinationId: null, classification: current.tipo === 'pago' ? 'automatica' : null,
      }, id, current.categoria_id)
      const row = await this.load(db, userId, id)
      await emit(db, userId, 'CompromisoConfirmado', 'Compromiso', id, { ...this.eventData(row), fechaEfectiva: effectiveDate, movimientoId: row.movimiento_id })
      return toCommitment(row)
    })
  }

  async cancel(userId: string, req: Record<string, unknown>) {
    const id = v.uuid(req.id, 'El compromiso')
    const expected = v.version(req.expectedVersion)
    return writeAs(this.pool, userId, v.normalizeName, async db => {
      const current = await this.load(db, userId, id)
      if (current.estado === 'cancelado') return toCommitment(current)
      if (current.estado !== 'pendiente') throw precondition('El compromiso ya tiene un movimiento confirmado.')
      if (Number(current.version) !== expected) throw staleVersion('El compromiso')
      await db.query(
        `UPDATE compromisos SET estado = 'cancelado', cancelado_en = CURRENT_TIMESTAMP, version = version + 1,
           actualizado_en = greatest(CURRENT_TIMESTAMP, creado_en) WHERE usuario_id = $1 AND id = $2`, [userId, id])
      const row = await this.load(db, userId, id)
      await emit(db, userId, 'CompromisoCancelado', 'Compromiso', id, this.eventData(row))
      return toCommitment(row)
    })
  }
}
