import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { MIGRATIONS_DIR } from '../paths'

interface Migration { version: string; checksum: string; sql: string }

const LOCK_KEY = 'billetera-ms-transacciones-migraciones'

export function loadMigrations(dir = MIGRATIONS_DIR): Migration[] {
  return readdirSync(dir)
    .filter(name => /^\d{6}_[a-z0-9_]+\.sql$/.test(name))
    .sort()
    .map(name => {
      const sql = readFileSync(join(dir, name), 'utf8').replace(/\r\n/g, '\n')
      return { version: name.slice(0, 6), checksum: createHash('sha256').update(sql).digest('hex'), sql }
    })
}

const CREATE_REGISTRY = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  checksum TEXT NOT NULL,
  aplicada_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
)`

// Aplica las migraciones pendientes en una transacción. Una versión ya aplicada
// con otro contenido es un error: los cambios van en una migración nueva.
export async function applyMigrations(pool: Pool, migrations = loadMigrations()) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [LOCK_KEY])
    await client.query(CREATE_REGISTRY)
    const { rows } = await client.query<{ version: string; checksum: string }>('SELECT version, checksum FROM schema_migrations')
    const applied = new Map(rows.map(row => [row.version, row.checksum]))
    let count = 0
    for (const migration of migrations) {
      const checksum = applied.get(migration.version)
      if (checksum === migration.checksum) continue
      if (checksum) throw new Error(`La migración ${migration.version} cambió después de aplicarse`)
      await client.query(migration.sql)
      await client.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)', [migration.version, migration.checksum])
      count++
    }
    await client.query('COMMIT')
    return count
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

// El servicio no migra al arrancar: solo verifica que la base esté al día.
export async function verifyMigrations(pool: Pool, migrations = loadMigrations()) {
  const exists = await pool.query(`SELECT to_regclass('public.schema_migrations') IS NOT NULL AS ok`)
  if (!exists.rows[0].ok) throw new Error('La base no tiene migraciones aplicadas; ejecuta la migración primero')
  const { rows } = await pool.query<{ version: string; checksum: string }>('SELECT version, checksum FROM schema_migrations')
  const applied = new Map(rows.map(row => [row.version, row.checksum]))
  for (const migration of migrations) {
    if (applied.get(migration.version) !== migration.checksum) {
      throw new Error(`Falta aplicar o cambió la migración ${migration.version}`)
    }
  }
}
