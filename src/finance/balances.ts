import { invalid, precondition } from '../grpc/errors'
import type { Db } from './db'

export const RESERVED_FUNDS_ERROR = 'Libera fondos de tus metas antes de usar el dinero reservado.'

interface Margin { reservas: boolean; margen: string | null; margen_reservas: string | null }

async function margin(db: Db, accountId: string, from: string) {
  const { rows } = await db.query<Margin>(
    `SELECT bool_or(r > 0) AS reservas,
            min(s - r)::TEXT AS margen,
            min(CASE WHEN r > 0 THEN s - r END)::TEXT AS margen_reservas
       FROM (SELECT saldo_en($1, d) AS s, reservado_en($1, d) AS r FROM fechas_control($1, $2::DATE) AS d) x`,
    [accountId, from])
  return rows[0]
}

// Se ejecuta DESPUÉS de aplicar un cambio, dentro de la misma transacción.
// Si falla, la transacción se deshace.
// - La cuenta de origen de una transferencia no puede quedar con saldo libre
//   negativo en ninguna fecha desde la transferencia hasta hoy.
// - Ninguna cuenta con reservas puede quedar con menos saldo que lo reservado.
export async function assertBalances(db: Db, accountIds: Iterable<string>, from: string, transferOrigin?: string | null) {
  for (const accountId of new Set(accountIds)) {
    const result = await margin(db, accountId, from)
    if (accountId === transferOrigin && Number(result.margen) < 0) {
      throw invalid(result.reservas
        ? 'Saldo disponible insuficiente. Los fondos reservados requieren liberación previa.'
        : 'Saldo disponible insuficiente en la cuenta de origen.')
    }
    if (result.margen_reservas !== null && Number(result.margen_reservas) < 0) {
      throw precondition(RESERVED_FUNDS_ERROR)
    }
  }
}

export async function balanceOn(db: Db, accountId: string, day: string) {
  const { rows } = await db.query<{ saldo: string }>('SELECT saldo_en($1, $2::DATE)::TEXT AS saldo', [accountId, day])
  return BigInt(rows[0].saldo)
}

export async function reservedOn(db: Db, accountId: string, day: string) {
  const { rows } = await db.query<{ reservado: string }>('SELECT reservado_en($1, $2::DATE)::TEXT AS reservado', [accountId, day])
  return Number(rows[0].reservado)
}
