import type { INestMicroservice } from '@nestjs/common'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { Kafka, logLevel, Partitioners } from 'kafkajs'
import type { Pool } from 'pg'
import { todayIn } from '../src/grpc/validation'
import { startServer } from '../src/server'
import { connect, newUser, resetDatabase, testPool, testSettings, type Client } from './helpers'

// Requiere un Kafka real: KAFKA_TEST_BROKERS=host:puerto. Sin esa variable se omite.
const brokers = process.env.KAFKA_TEST_BROKERS
const skip = !brokers && 'define KAFKA_TEST_BROKERS para probar con Kafka real'
const suffix = randomUUID().slice(0, 8)
const settings = testSettings({
  KAFKA_ENABLED: 'true',
  KAFKA_BROKERS: brokers ?? 'localhost:9092',
  KAFKA_TOPIC_EVENTOS: `prueba.transacciones.${suffix}`,
  KAFKA_TOPIC_USUARIOS: `prueba.usuarios.${suffix}`,
  KAFKA_GROUP_ID: `prueba-${suffix}`,
})
const today = todayIn(settings.timeZone)
const kafka = new Kafka({ clientId: 'pruebas', brokers: [brokers ?? 'localhost:9092'], logLevel: logLevel.NOTHING })
let app: INestMicroservice
let api: Client & { close(): void }
let pool: Pool

const waitFor = async <T>(check: () => Promise<T | undefined>, ms = 40_000): Promise<T> => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const value = await check()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error('Se agotó el tiempo de espera')
}

before(async () => {
  if (skip) return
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

test('Transacciones → Kafka: publica los hechos financieros para Notificaciones', { skip }, async () => {
  const user = newUser()
  const account = await api.CreateAccount({ name: 'Cuenta', type: 'ACCOUNT_TYPE_CASH', initialBalance: 1000, color: '#112233' }, user)
  const { categories } = await api.ListCategories({ type: 'CATEGORY_TYPE_EXPENSE' }, user)
  const movement = await api.CreateMovement({ type: 'MOVEMENT_TYPE_EXPENSE', accountId: account.id, amount: 250, date: today, categoryId: categories[0].id }, user)

  // El servicio crea el tópico al conectarse a Kafka; se espera a que exista antes de leerlo.
  const admin = kafka.admin()
  await admin.connect()
  try {
    await waitFor(async () => (await admin.listTopics()).includes(settings.events.publishTopic))
  } finally {
    await admin.disconnect()
  }
  // Un consumidor como el de Notificaciones lee el tópico.
  const received: any[] = []
  const consumer = kafka.consumer({ groupId: `notificaciones-${suffix}` })
  await consumer.connect()
  await consumer.subscribe({ topic: settings.events.publishTopic, fromBeginning: true })
  await consumer.run({ eachMessage: async ({ message }) => { received.push({ key: message.key?.toString(), ...JSON.parse(message.value!.toString()) }) } })
  try {
    const event = await waitFor(async () => received.find(item => item.datos.movimientoId === movement.id))
    assert.equal(event.tipo, 'MovimientoRegistrado')
    assert.equal(event.usuarioId, user)
    assert.equal(event.key, user)
    assert.equal(event.agregadoTipo, 'Movimiento')
    assert.equal(event.datos.monto, '250')
    const pending = await pool.query('SELECT count(*)::INT AS n FROM outbox_eventos WHERE publicado_en IS NULL AND usuario_id = $1', [user])
    assert.equal(pending.rows[0].n, 0)
  } finally {
    await consumer.disconnect()
  }
})

test('Usuarios → Kafka → Transacciones: procesa UsuarioRegistrado una sola vez', { skip }, async () => {
  const user = newUser()
  const eventId = randomUUID()
  const admin = kafka.admin()
  await admin.connect()
  try {
    await waitFor(async () => (await admin.listTopics()).includes(settings.events.usersTopic))
  } finally {
    await admin.disconnect()
  }
  const producer = kafka.producer({ createPartitioner: Partitioners.DefaultPartitioner })
  await producer.connect()
  const message = JSON.stringify({
    eventoId: eventId, tipo: 'UsuarioRegistrado', versionEsquema: 1, ocurridoEn: new Date().toISOString(),
    usuarioId: user, agregadoTipo: 'Usuario', agregadoId: user, correlacionId: randomUUID(), datos: {},
  })
  try {
    // Mensaje inválido primero: no debe bloquear a los siguientes. Luego el mismo evento dos veces.
    await producer.send({ topic: settings.events.usersTopic, messages: [
      { key: user, value: 'esto no es json' }, { key: user, value: message }, { key: user, value: message },
    ] })
  } finally {
    await producer.disconnect()
  }
  await waitFor(async () => (await pool.query('SELECT 1 FROM usuarios_inicializados WHERE usuario_id = $1', [user])).rowCount)
  const categories = await pool.query('SELECT count(*)::INT AS n FROM categorias WHERE usuario_id = $1', [user])
  assert.equal(categories.rows[0].n, 9)
  const processed = await pool.query('SELECT count(*)::INT AS n FROM eventos_recibidos WHERE evento_id = $1', [eventId])
  assert.equal(processed.rows[0].n, 1)
})
