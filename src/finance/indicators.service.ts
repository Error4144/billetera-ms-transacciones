import { Inject, Injectable } from '@nestjs/common'
import type { Pool } from 'pg'
import { invalid, precondition } from '../grpc/errors'
import * as v from '../grpc/validation'
import { DATABASE_POOL, TRANSACTION_SETTINGS } from '../infrastructure/infrastructure.module'
import type { TransactionSettings } from '../infrastructure/settings'

type Period = 'month' | 'quarter' | 'year'
const PERIODS: Record<string, Period> = {
  SUMMARY_PERIOD_MONTH: 'month', SUMMARY_PERIOD_QUARTER: 'quarter', SUMMARY_PERIOD_YEAR: 'year',
}

const pad = (n: number) => String(n).padStart(2, '0')
const minInt64 = -(1n << 63n)
const maxInt64 = (1n << 63n) - 1n

function exactInt64(value: string | bigint) {
  const amount = BigInt(value)
  if (amount < minInt64 || amount > maxInt64) throw precondition('El resumen excede el rango monetario admitido.')
  return amount.toString()
}

export function summaryAmounts(balance: string, reserved: string, income: string, expense: string) {
  return {
    totalBalance: exactInt64(balance), reserved: exactInt64(reserved),
    freeBalance: exactInt64(BigInt(balance) - BigInt(reserved)),
    income: exactInt64(income), expense: exactInt64(expense),
    net: exactInt64(BigInt(income) - BigInt(expense)),
  }
}
const monthStart = (year: number, month: number) => {
  const index = year * 12 + month - 1
  return `${Math.floor(index / 12)}-${pad((index % 12) + 1)}-01`
}
const monthEnd = (start: string) => {
  const [y, m] = start.split('-').map(Number)
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)
}
const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

// Igual que el frontend: mes = día 1 a hoy (un punto por día); trimestre = últimos
// 3 meses; año = enero a hoy (un punto por mes, el mes actual cierra hoy).
export function periodPoints(period: Period, today: string) {
  const [year, month, day] = today.split('-').map(Number)
  if (period === 'month') {
    const from = `${year}-${pad(month)}-01`
    const points = Array.from({ length: day }, (_, i) => { const d = addDays(from, i); return { date: d, from: d } })
    return { from, points }
  }
  const size = period === 'year' ? month : 3
  const months = Array.from({ length: size }, (_, i) => monthStart(year, month - size + 1 + i))
  const points = months.map(start => ({ date: start.slice(0, 7) === today.slice(0, 7) ? today : monthEnd(start), from: start }))
  return { from: months[0], points }
}

@Injectable()
export class IndicatorsService {
  constructor(
    @Inject(DATABASE_POOL) private readonly pool: Pool,
    @Inject(TRANSACTION_SETTINGS) private readonly settings: TransactionSettings,
  ) {}

  async dashboard(userId: string, req: { period?: unknown }) {
    const raw = req.period ?? 'SUMMARY_PERIOD_MONTH'
    const period = raw === 'SUMMARY_PERIOD_UNSPECIFIED' ? 'month' : PERIODS[String(raw)]
    if (!period) throw invalid('Elige un período válido.')
    const today = v.todayIn(this.settings.timeZone)
    const { from, points } = periodPoints(period, today)

    const totals = await this.pool.query<{ saldo: string; reservado: string; ingresos: string; gastos: string; pendientes: string; vencidos: string }>(
      `SELECT
         (SELECT COALESCE(sum(saldo_en(c.id, $2::DATE)), 0) FROM cuentas c WHERE c.usuario_id = $1)::TEXT AS saldo,
         (SELECT COALESCE(sum(reservado_en(c.id, $2::DATE)), 0) FROM cuentas c WHERE c.usuario_id = $1)::TEXT AS reservado,
         (SELECT COALESCE(sum(monto), 0) FROM movimientos WHERE usuario_id = $1 AND tipo = 'ingreso' AND fecha BETWEEN $3 AND $2)::TEXT AS ingresos,
         (SELECT COALESCE(sum(monto), 0) FROM movimientos WHERE usuario_id = $1 AND tipo = 'gasto' AND fecha BETWEEN $3 AND $2)::TEXT AS gastos,
         (SELECT count(*) FROM compromisos WHERE usuario_id = $1 AND estado = 'pendiente')::TEXT AS pendientes,
         (SELECT count(*) FROM compromisos WHERE usuario_id = $1 AND estado = 'pendiente' AND fecha_vencimiento < $2)::TEXT AS vencidos`,
      [userId, today, from])

    const chart = await this.pool.query<{ d: string; saldo: string; ingresos: string; gastos: string; reservado: string }>(
      `SELECT p.d::TEXT AS d,
         (SELECT COALESCE(sum(saldo_en(c.id, p.d)), 0) FROM cuentas c WHERE c.usuario_id = $1)::TEXT AS saldo,
         (SELECT COALESCE(sum(monto), 0) FROM movimientos WHERE usuario_id = $1 AND tipo = 'ingreso' AND fecha BETWEEN p.desde AND p.d)::TEXT AS ingresos,
         (SELECT COALESCE(sum(monto), 0) FROM movimientos WHERE usuario_id = $1 AND tipo = 'gasto' AND fecha BETWEEN p.desde AND p.d)::TEXT AS gastos,
         (SELECT COALESCE(sum(reservado_en(c.id, p.d)), 0) FROM cuentas c WHERE c.usuario_id = $1)::TEXT AS reservado
       FROM unnest($2::DATE[], $3::DATE[]) AS p(d, desde) ORDER BY p.d`,
      [userId, points.map(p => p.date), points.map(p => p.from)])

    const byCategory = await this.pool.query<{ categoria_id: string; monto: string }>(
      `SELECT categoria_id, sum(monto)::TEXT AS monto FROM movimientos
        WHERE usuario_id = $1 AND tipo = 'gasto' AND fecha BETWEEN $3 AND $2
        GROUP BY categoria_id ORDER BY sum(monto) DESC, categoria_id`, [userId, today, from])

    const t = totals.rows[0]
    return {
      ...summaryAmounts(t.saldo, t.reservado, t.ingresos, t.gastos),
      points: chart.rows.map(row => ({ date: row.d, balance: exactInt64(row.saldo), income: exactInt64(row.ingresos), expense: exactInt64(row.gastos), savings: exactInt64(row.reservado) })),
      expensesByCategory: byCategory.rows.map(row => ({ categoryId: row.categoria_id, amount: exactInt64(row.monto) })),
      pendingCommitments: Number(t.pendientes), overdueCommitments: Number(t.vencidos),
    }
  }
}
