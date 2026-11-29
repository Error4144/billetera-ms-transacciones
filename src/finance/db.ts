import { types, type Pool, type PoolClient } from 'pg'
import { invalid } from '../grpc/errors'
import { uuid } from '../grpc/validation'

// DATE como texto AAAA-MM-DD (sin conversión de zona horaria). BIGINT ya llega como texto.
types.setTypeParser(1082, value => value)

export type Db = PoolClient

export async function inTransaction<T>(pool: Pool, run: (db: Db) => Promise<T>): Promise<T> {
  const db = await pool.connect()
  try {
    await db.query('BEGIN')
    const result = await run(db)
    await db.query('COMMIT')
    return result
  } catch (error) {
    await db.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    db.release()
  }
}

// Todas las escrituras de un usuario se hacen de a una. Así las validaciones de
// saldo y de nombres repetidos no se pisan si llegan dos solicitudes a la vez.
export async function lockUser(db: Db, userId: string) {
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`usuario:${userId}`])
}

const SEED_CATEGORIES: Array<[string, 'ingreso' | 'gasto', string, string]> = [
  ['Alimentación', 'gasto', 'food', '#10B981'],
  ['Transporte', 'gasto', 'transit', '#60A5FA'],
  ['Vivienda', 'gasto', 'home', '#818CF8'],
  ['Salud', 'gasto', 'health', '#2DD4BF'],
  ['Entretenimiento', 'gasto', 'leisure', '#F59E0B'],
  ['Otros', 'gasto', 'tag', '#64748B'],
  ['Sueldo', 'ingreso', 'work', '#10B981'],
  ['Trabajo independiente', 'ingreso', 'work', '#60A5FA'],
  ['Otros ingresos', 'ingreso', 'tag', '#818CF8'],
]

// Crea las categorías predefinidas la primera vez que el usuario usa el servicio.
export async function ensureUserInitialized(db: Db, userId: string, normalize: (name: string) => string) {
  const inserted = await db.query(
    'INSERT INTO usuarios_inicializados (usuario_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING usuario_id', [userId])
  if (!inserted.rowCount) return
  for (const [name, type, icon, color] of SEED_CATEGORIES) {
    await db.query(
      `INSERT INTO categorias (id, usuario_id, nombre, nombre_normalizado, tipo, icono, color, predefinida)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, true)`,
      [userId, name, normalize(name), type, icon, color])
  }
}

// Escritura de un usuario: transacción + bloqueo + inicialización.
export function writeAs<T>(pool: Pool, userId: string, normalize: (name: string) => string, run: (db: Db) => Promise<T>) {
  return inTransaction(pool, async db => {
    await lockUser(db, userId)
    await ensureUserInitialized(db, userId, normalize)
    return run(db)
  })
}

// Repite el resultado guardado si el llamador reintenta con la misma clave.
export async function idempotent<T extends object>(
  pool: Pool, userId: string, rawKey: unknown, operation: string,
  normalize: (name: string) => string, run: (db: Db) => Promise<T>,
): Promise<T> {
  if (rawKey === undefined || rawKey === null || rawKey === '') return writeAs(pool, userId, normalize, run)
  const key = uuid(rawKey, 'La clave de idempotencia')
  const previous = async () => {
    const { rows } = await pool.query<{ operacion: string; respuesta: T }>(
      'SELECT operacion, respuesta FROM claves_idempotencia WHERE usuario_id = $1 AND clave = $2', [userId, key])
    if (!rows.length) return null
    if (rows[0].operacion !== operation) throw invalid('La clave de idempotencia ya se usó en otra operación.')
    return rows[0].respuesta
  }
  const found = await previous()
  if (found) return found
  try {
    return await writeAs(pool, userId, normalize, async db => {
      const again = await db.query('SELECT 1 FROM claves_idempotencia WHERE usuario_id = $1 AND clave = $2', [userId, key])
      if (again.rowCount) throw new RetryIdempotent()
      const result = await run(db)
      await db.query(
        'INSERT INTO claves_idempotencia (usuario_id, clave, operacion, respuesta) VALUES ($1, $2, $3, $4)',
        [userId, key, operation, JSON.stringify(result)])
      return result
    })
  } catch (error) {
    if (error instanceof RetryIdempotent) {
      const stored = await previous()
      if (stored) return stored
    }
    throw error
  }
}

class RetryIdempotent extends Error {}

export interface PageInput { pageSize?: unknown; pageToken?: unknown }

export function readPage(page: PageInput | undefined | null, defaultSize = 50) {
  const requested = Number(page?.pageSize ?? 0)
  if (!Number.isInteger(requested) || requested < 0) throw invalid('page_size no es válido.')
  const limit = Math.min(requested || defaultSize, 100)
  let offset = 0
  const token = page?.pageToken
  if (typeof token === 'string' && token) {
    try {
      const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))
      offset = Number(parsed.o)
    } catch {
      offset = Number.NaN
    }
    if (!Number.isInteger(offset) || offset < 0) throw invalid('page_token no es válido.')
  }
  return { limit, offset }
}

export function nextToken(offset: number, limit: number, total: number) {
  const next = offset + limit
  return next < total ? Buffer.from(JSON.stringify({ o: next })).toString('base64url') : ''
}

export function timestamp(value: Date | null | undefined) {
  if (!value) return null
  const ms = value.getTime()
  return { seconds: String(Math.floor(ms / 1000)), nanos: (ms % 1000) * 1_000_000 }
}

export const PG_UNIQUE_VIOLATION = '23505'
export const isPgError = (error: unknown, code: string): error is { code: string; constraint?: string } =>
  typeof error === 'object' && error !== null && (error as { code?: string }).code === code
