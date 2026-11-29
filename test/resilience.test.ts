import type { INestMicroservice } from '@nestjs/common'
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import type { Pool } from 'pg'
import { todayIn } from '../src/grpc/validation'
import { startServer } from '../src/server'
import { connect, newUser, resetDatabase, testPool, testSettings, type Client } from './helpers'

// Kafka apunta a un puerto sin nada escuchando: el servicio debe seguir atendiendo gRPC.
const settings = testSettings({ KAFKA_ENABLED: 'true', KAFKA_BROKERS: '127.0.0.1:1' })
let app: INestMicroservice
let api: Client & { close(): void }
let pool: Pool

before(async () => {
  await resetDatabase(settings)
  app = await startServer(settings, '127.0.0.1')
  api = connect(settings.grpcPort)
  pool = testPool(settings)
})

after(async () => {
  api?.close()
  await pool?.end()
  await app?.close()
})

test('con Kafka caído el gRPC funciona y los eventos esperan en la outbox', async () => {
  const user = newUser()
  const account = await api.CreateAccount({ name: 'Cuenta', type: 'ACCOUNT_TYPE_CASH', initialBalance: 100, color: '#112233' }, user)
  const { categories } = await api.ListCategories({ type: 'CATEGORY_TYPE_INCOME' }, user)
  await api.CreateMovement({ type: 'MOVEMENT_TYPE_INCOME', accountId: account.id, amount: 5, date: todayIn(settings.timeZone), categoryId: categories[0].id }, user)
  assert.equal((await api.GetAccount({ id: account.id }, user)).currentBalance, '105')
  const pending = await pool.query('SELECT count(*)::INT AS n FROM outbox_eventos WHERE publicado_en IS NULL AND usuario_id = $1', [user])
  assert.equal(pending.rows[0].n, 1)
})
