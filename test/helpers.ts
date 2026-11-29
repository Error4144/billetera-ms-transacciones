import { credentials, loadPackageDefinition, Metadata, type ChannelCredentials, type ServiceError } from '@grpc/grpc-js'
import { loadSync } from '@grpc/proto-loader'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { applyMigrations } from '../src/infrastructure/migrations'
import { readSettings, type TransactionSettings } from '../src/infrastructure/settings'
import { PROTO_FILE, PROTO_ROOT } from '../src/paths'

// Base de pruebas separada. Se rechaza cualquier otro nombre para no borrar datos reales.
export const TEST_DB = 'billetera_transacciones_test'

export function testSettings(overrides: NodeJS.ProcessEnv = {}): TransactionSettings {
  const env = {
    POSTGRES_HOST: process.env.POSTGRES_HOST ?? '127.0.0.1',
    POSTGRES_PORT: process.env.POSTGRES_PORT ?? '5432',
    POSTGRES_DB: process.env.POSTGRES_DB ?? TEST_DB,
    POSTGRES_USER: process.env.POSTGRES_USER ?? 'app_tx',
    POSTGRES_PASSWORD: process.env.POSTGRES_PASSWORD ?? 'prueba-local',
    KAFKA_BROKERS: 'kafka:9092',
    KAFKA_ENABLED: 'false',
    IDENTITY_MODE: 'insecure-dev',
    GRPC_PORT: String(40000 + Math.floor(Math.random() * 20000)),
    ...overrides,
  }
  if (env.POSTGRES_DB !== TEST_DB) throw new Error(`Las pruebas solo usan la base ${TEST_DB}`)
  return readSettings(env)
}

export async function resetDatabase(settings: TransactionSettings) {
  const pool = new Pool(settings.postgres)
  try {
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public')
    await applyMigrations(pool)
  } finally {
    await pool.end()
  }
}

const definition = loadSync(PROTO_FILE, { keepCase: false, longs: String, enums: String, defaults: true, oneofs: true, includeDirs: [PROTO_ROOT] })
const proto = loadPackageDefinition(definition) as any

export type Client = Record<string, (req: object, user?: string, extra?: Record<string, string>) => Promise<any>>

export function connect(port: number, creds: ChannelCredentials = credentials.createInsecure(), options: object = {}): Client & { close(): void } {
  const raw = new proto.billetera.transacciones.v1.FinanceService(`localhost:${port}`, creds, options)
  const client: any = { close: () => raw.close() }
  for (const method of Object.keys(proto.billetera.transacciones.v1.FinanceService.service)) {
    client[method] = (req: object, user?: string, extra: Record<string, string> = {}) => new Promise((resolve, reject) => {
      const metadata = new Metadata()
      if (user) metadata.set('x-user-id', user)
      for (const [key, value] of Object.entries(extra)) metadata.set(key, value)
      raw[method](req, metadata, { deadline: Date.now() + 10_000 }, (err: ServiceError | null, res: unknown) => err ? reject(err) : resolve(res))
    })
  }
  return client
}

export const newUser = () => randomUUID()

export function testPool(settings: TransactionSettings) {
  return new Pool(settings.postgres)
}

// Primer día del mes siguiente / mes siguiente en formato AAAA-MM.
export function nextMonth(today: string) {
  const [y, m] = today.split('-').map(Number)
  const index = y * 12 + m
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`
}

export async function rejectsWith(promise: Promise<unknown>, code: number, message?: RegExp) {
  try {
    await promise
  } catch (error) {
    const err = error as ServiceError
    if (err.code !== code) throw new Error(`Se esperaba código ${code} y llegó ${err.code}: ${err.details}`)
    if (message && !message.test(err.details)) throw new Error(`Mensaje inesperado: ${err.details}`)
    return err
  }
  throw new Error('Se esperaba un error y la llamada funcionó')
}
