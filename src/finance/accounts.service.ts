import { Inject, Injectable } from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { accountType, ACCOUNT_ICONS, recordStatus } from '../grpc/enums'
import { invalid, notFound, precondition, staleVersion } from '../grpc/errors'
import * as v from '../grpc/validation'
import { DATABASE_POOL, TRANSACTION_SETTINGS } from '../infrastructure/infrastructure.module'
import type { TransactionSettings } from '../infrastructure/settings'
import { assertBalances, balanceOn } from './balances'
import { idempotent, nextToken, readPage, timestamp, writeAs, type Db, type PageInput } from './db'

interface AccountRow {
  id: string; nombre: string; tipo: string; moneda: string; saldo_inicial: string; saldo: string; reservado: string
  color: string; icono: string; descripcion: string; abierta_el: string; estado: string; creado_en: Date; version: string
}

const SELECT_ACCOUNT = `SELECT c.id, c.nombre, c.tipo, c.moneda, c.saldo_inicial, c.color, c.icono, c.descripcion,
  c.abierta_el, c.estado, c.creado_en, c.version,
  saldo_en(c.id, $2::DATE)::TEXT AS saldo, reservado_en(c.id, $2::DATE)::TEXT AS reservado
  FROM cuentas c`

export function toAccount(row: AccountRow) {
  return {
    id: row.id, name: row.nombre, type: accountType.toProto(row.tipo as never), currency: row.moneda,
    initialBalance: row.saldo_inicial, currentBalance: row.saldo, reservedAmount: row.reservado,
    color: row.color, icon: row.icono, description: row.descripcion, openedOn: row.abierta_el,
    status: recordStatus.toProto(row.estado as never), createdAt: timestamp(row.creado_en), version: row.version,
  }
}

@Injectable()
export class AccountsService {
  constructor(
    @Inject(DATABASE_POOL) private readonly pool: Pool,
    @Inject(TRANSACTION_SETTINGS) private readonly settings: TransactionSettings,
  ) {}

  private today() { return v.todayIn(this.settings.timeZone) }

  private write<T>(userId: string, run: (db: Db) => Promise<T>) {
    return writeAs(this.pool, userId, v.normalizeName, run)
  }

  async load(db: Db | Pool, userId: string, id: string) {
    const { rows } = await db.query<AccountRow>(`${SELECT_ACCOUNT} WHERE c.usuario_id = $1 AND c.id = $3`, [userId, this.today(), id])
    if (!rows.length) throw notFound('La cuenta ya no está disponible.')
    return rows[0]
  }

  async list(userId: string, req: { page?: PageInput; status?: unknown }) {
    const { limit, offset } = readPage(req.page)
    const status = recordStatus.optionalToDb(req.status)
    const params = [userId, this.today(), status, limit, offset]
    const where = 'WHERE c.usuario_id = $1 AND ($3::TEXT IS NULL OR c.estado = $3)'
    const { rows } = await this.pool.query<AccountRow>(
      `${SELECT_ACCOUNT} ${where} ORDER BY c.creado_en, c.id LIMIT $4 OFFSET $5`, params)
    const count = await this.pool.query<{ total: string }>(
      `SELECT count(*) AS total FROM cuentas c WHERE c.usuario_id = $1 AND ($2::TEXT IS NULL OR c.estado = $2)`, [userId, status])
    const total = Number(count.rows[0].total)
    return { accounts: rows.map(toAccount), nextPageToken: nextToken(offset, limit, total), total }
  }

  async get(userId: string, req: { id?: unknown }) {
    return toAccount(await this.load(this.pool, userId, v.uuid(req.id, 'La cuenta')))
  }

  private form(req: Record<string, unknown>) {
    const type = accountType.toDb(req.type)
    const icon = typeof req.icon === 'string' && req.icon ? req.icon : type
    return {
      name: v.text(req.name, 'Nombre', { min: 1, max: 60 }),
      type,
      icon: v.oneOf(icon, ACCOUNT_ICONS, 'Elige un icono válido.'),
      color: v.color(req.color),
      description: v.text(req.description, 'Descripción', { max: 200 }),
    }
  }

  async create(userId: string, req: Record<string, unknown>) {
    const form = this.form(req)
    const initial = v.integer(req.initialBalance)
    if (initial === null || initial < 0 || initial > v.MAX_AMOUNT) {
      throw invalid('Ingresa un saldo inicial entero entre 0 y 999.999.999.999 CLP.')
    }
    const today = this.today()
    const openedOn = v.optionalIsoDate(req.openedOn, 'Ingresa una fecha de apertura válida.') ?? today
    if (openedOn > today) throw invalid('La fecha de apertura no puede ser futura.')
    return this.write(userId, async db => {
      const id = randomUUID()
      await db.query(
        `INSERT INTO cuentas (id, usuario_id, nombre, tipo, saldo_inicial, color, icono, descripcion, abierta_el)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [id, userId, form.name, form.type, initial, form.color, form.icon, form.description, openedOn])
      return toAccount(await this.load(db, userId, id))
    })
  }

  async update(userId: string, req: Record<string, unknown>) {
    const id = v.uuid(req.id, 'La cuenta')
    const expected = v.version(req.expectedVersion)
    const form = this.form(req)
    return this.write(userId, async db => {
      const result = await db.query(
        `UPDATE cuentas SET nombre = $4, tipo = $5, color = $6, icono = $7, descripcion = $8,
           version = version + 1, actualizado_en = greatest(CURRENT_TIMESTAMP, creado_en)
         WHERE usuario_id = $1 AND id = $2 AND version = $3`,
        [userId, id, expected, form.name, form.type, form.color, form.icon, form.description])
      if (!result.rowCount) { await this.load(db, userId, id); throw staleVersion('La cuenta') }
      return toAccount(await this.load(db, userId, id))
    })
  }

  async changeStatus(userId: string, req: Record<string, unknown>) {
    const id = v.uuid(req.id, 'La cuenta')
    const expected = v.version(req.expectedVersion)
    const status = recordStatus.toDb(req.status)
    return this.write(userId, async db => {
      const current = await this.load(db, userId, id)
      if (Number(current.version) !== expected) throw staleVersion('La cuenta')
      if (current.estado === status) return toAccount(current)
      if (status === 'archivada' && Number(current.reservado) > 0) {
        throw precondition('Libera las reservas de esta cuenta antes de archivarla.')
      }
      await db.query(
        `UPDATE cuentas SET estado = $3, version = version + 1, actualizado_en = greatest(CURRENT_TIMESTAMP, creado_en)
         WHERE usuario_id = $1 AND id = $2`, [userId, id, status])
      return toAccount(await this.load(db, userId, id))
    })
  }

  async remove(userId: string, req: Record<string, unknown>) {
    const id = v.uuid(req.id, 'La cuenta')
    const expected = v.version(req.expectedVersion)
    await this.write(userId, async db => {
      const current = await this.load(db, userId, id)
      if (Number(current.version) !== expected) throw staleVersion('La cuenta')
      const { rows } = await db.query<{ historial: boolean; reservas: boolean; compromisos: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM movimientos WHERE cuenta_id = $1 OR cuenta_destino_id = $1)
                OR EXISTS (SELECT 1 FROM ajustes_cuenta WHERE cuenta_id = $1) AS historial,
                EXISTS (SELECT 1 FROM operaciones_ahorro WHERE cuenta_id = $1) AS reservas,
                EXISTS (SELECT 1 FROM compromisos WHERE cuenta_id = $1) AS compromisos`, [id])
      const refs = rows[0]
      const reason = [
        Number(current.saldo) !== 0 && 'Debe tener saldo de $0.',
        refs.historial && 'Tiene movimientos, transferencias o ajustes registrados en su historial.',
        Number(current.reservado) > 0 && 'Tiene fondos reservados para metas de ahorro.',
        Number(current.reservado) === 0 && refs.reservas && 'Tiene operaciones de reserva en su historial.',
        refs.compromisos && 'Tiene compromisos asociados.',
      ].find(Boolean)
      if (reason) throw precondition(`No se puede eliminar la cuenta. ${reason}`)
      await db.query('DELETE FROM cuentas WHERE usuario_id = $1 AND id = $2', [userId, id])
    })
    return {}
  }

  async adjust(userId: string, req: Record<string, unknown>) {
    const accountId = v.uuid(req.accountId, 'La cuenta')
    const date = v.isoDate(req.date)
    const reason = v.text(req.reason, 'Motivo', { min: 1, max: 160 })
    const actual = v.integer(req.actualBalance)
    if (actual === null || Math.abs(actual) > v.MAX_AMOUNT) throw invalid('Ingresa el saldo real en pesos enteros.')
    const seen = v.integer(req.previousBalance)
    if (seen === null) throw invalid('Falta el saldo que viste antes del ajuste.')
    return idempotent(this.pool, userId, req.idempotencyKey, 'AdjustAccountBalance', v.normalizeName, async db => {
      const account = await this.load(db, userId, accountId)
      if (account.estado !== 'activa') throw precondition('Reactiva la cuenta para registrar un ajuste.')
      if (date < account.abierta_el || date > this.today()) throw invalid('Elige una fecha entre la apertura y hoy.')
      const previous = await balanceOn(db, accountId, date)
      if (previous !== BigInt(seen)) throw precondition('El saldo cambió. Revisa la diferencia y vuelve a confirmar.')
      if (BigInt(actual) === previous) throw invalid('El saldo real debe ser distinto del saldo registrado.')
      const id = randomUUID()
      await db.query(
        `INSERT INTO ajustes_cuenta (id, usuario_id, cuenta_id, fecha, motivo, saldo_anterior, saldo_real)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`, [id, userId, accountId, date, reason, previous, actual])
      await assertBalances(db, [accountId], date)
      return {
        id, accountId, date, reason, previousBalance: String(previous), actualBalance: String(actual),
        difference: String(BigInt(actual) - previous), account: toAccount(await this.load(db, userId, accountId)),
      }
    })
  }

  async listAdjustments(userId: string, req: { accountId?: unknown; page?: PageInput }) {
    const { limit, offset } = readPage(req.page, 100)
    const accountId = v.optionalUuid(req.accountId, 'La cuenta')
    const where = 'WHERE usuario_id = $1 AND ($2::UUID IS NULL OR cuenta_id = $2)'
    const { rows } = await this.pool.query<{ id: string; cuenta_id: string; fecha: string; motivo: string; saldo_anterior: string; saldo_real: string; diferencia: string }>(
      `SELECT id, cuenta_id, fecha, motivo, saldo_anterior, saldo_real, diferencia FROM ajustes_cuenta ${where}
       ORDER BY fecha DESC, creado_en DESC, id LIMIT $3 OFFSET $4`, [userId, accountId, limit, offset])
    const count = await this.pool.query<{ total: string }>(`SELECT count(*) AS total FROM ajustes_cuenta ${where}`, [userId, accountId])
    const total = Number(count.rows[0].total)
    return {
      adjustments: rows.map(row => ({
        id: row.id, accountId: row.cuenta_id, date: row.fecha, reason: row.motivo, previousBalance: row.saldo_anterior,
        actualBalance: row.saldo_real, difference: row.diferencia, account: null,
      })),
      nextPageToken: nextToken(offset, limit, total), total,
    }
  }

  // Comprueba que la cuenta exista, esté activa y abierta en la fecha indicada.
  async requireActive(db: Db, userId: string, id: string, date: string, message = 'Selecciona una cuenta activa.') {
    const { rows } = await db.query<{ estado: string; abierta_el: string }>(
      'SELECT estado, abierta_el FROM cuentas WHERE usuario_id = $1 AND id = $2', [userId, id])
    if (!rows.length || rows[0].estado !== 'activa') throw invalid(message)
    if (date < rows[0].abierta_el) throw invalid('La fecha debe ser igual o posterior a la apertura de las cuentas.')
  }

}
