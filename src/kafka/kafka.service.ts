import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common'
import { Kafka, logLevel, Partitioners, type Consumer, type Producer } from 'kafkajs'
import type { Pool } from 'pg'
import { isUuid, normalizeName } from '../grpc/validation'
import { DATABASE_POOL, TRANSACTION_SETTINGS } from '../infrastructure/infrastructure.module'
import type { TransactionSettings } from '../infrastructure/settings'
import { ensureUserInitialized, inTransaction, lockUser } from '../finance/db'

interface OutboxRow {
  evento_id: string; usuario_id: string; tipo: string; version_esquema: number; ocurrido_en: Date
  agregado_tipo: string; agregado_id: string; correlacion_id: string; datos: Record<string, unknown>; intentos: number
}

const BATCH = 100
const POLL_MS = 1000

// Sobre del evento: mismo formato que publica ms-usuarios.
export function envelope(row: OutboxRow) {
  return {
    eventoId: row.evento_id, tipo: row.tipo, versionEsquema: row.version_esquema, ocurridoEn: row.ocurrido_en.toISOString(),
    usuarioId: row.usuario_id, agregadoTipo: row.agregado_tipo, agregadoId: row.agregado_id,
    correlacionId: row.correlacion_id, datos: row.datos,
  }
}

// Publica la outbox en Kafka y consume los eventos de ms-usuarios.
// Corre en segundo plano: si Kafka no está disponible, el gRPC sigue funcionando
// y los eventos quedan pendientes en la base hasta que Kafka vuelva.
@Injectable()
export class KafkaService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('Kafka')
  private producer?: Producer
  private consumer?: Consumer
  private timer?: NodeJS.Timeout
  private stopped = false
  private publishing = false
  private wake?: () => void

  constructor(
    @Inject(DATABASE_POOL) private readonly pool: Pool,
    @Inject(TRANSACTION_SETTINGS) private readonly settings: TransactionSettings,
  ) {}

  onApplicationBootstrap() {
    if (!this.settings.events.enabled) {
      this.logger.warn('KAFKA_ENABLED=false: los eventos quedan guardados en la outbox sin publicarse')
      return
    }
    void this.start()
  }

  async onApplicationShutdown() {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.wake?.()
    await Promise.allSettled([this.consumer?.disconnect(), this.producer?.disconnect()])
  }

  private async start() {
    const kafka = new Kafka({
      ...this.settings.kafka,
      logLevel: logLevel.ERROR,
      retry: { retries: 2, initialRetryTime: 500 },
      connectionTimeout: 3000,
    })
    while (!this.stopped) {
      try {
        if (this.settings.events.createTopics) await this.createTopics(kafka)
        this.producer = kafka.producer({ idempotent: true, maxInFlightRequests: 1, createPartitioner: Partitioners.DefaultPartitioner })
        await this.producer.connect()
        await this.startConsumer(kafka)
        this.logger.log(`Conectado. Publica en ${this.settings.events.publishTopic} y consume ${this.settings.events.usersTopic}`)
        this.schedule(0)
        return
      } catch (error) {
        this.logger.warn(`Kafka no disponible; se reintenta en 10 s (${error instanceof Error ? error.message : 'error'})`)
        await Promise.allSettled([this.producer?.disconnect(), this.consumer?.disconnect()])
        // Espera interrumpible: al apagar el servicio no se queda esperando.
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 10_000)
          this.wake = () => { clearTimeout(timer); resolve() }
        })
      }
    }
  }

  // Crea los tópicos si no existen (el Kafka del proyecto no los crea solo).
  private async createTopics(kafka: Kafka) {
    const admin = kafka.admin()
    await admin.connect()
    try {
      const existing = new Set(await admin.listTopics())
      const missing = [this.settings.events.publishTopic, this.settings.events.usersTopic].filter(topic => !existing.has(topic))
      if (missing.length) {
        await admin.createTopics({ waitForLeaders: true, topics: missing.map(topic => ({ topic, numPartitions: 3, replicationFactor: 1 })) })
      }
    } finally {
      await admin.disconnect()
    }
  }

  private schedule(delay = POLL_MS) {
    if (this.stopped) return
    this.timer = setTimeout(() => {
      void this.publishPending().finally(() => this.schedule())
    }, delay)
  }

  // Envía un lote de eventos pendientes. Kafka puede recibir un evento dos veces
  // (si el servicio cae entre el envío y el marcado); los consumidores deduplican por eventoId.
  async publishPending(): Promise<number> {
    if (!this.producer || this.publishing) return 0
    this.publishing = true
    const client = await this.pool.connect()
    let rows: OutboxRow[] = []
    try {
      await client.query('BEGIN')
      rows = (await client.query<OutboxRow>(
        `SELECT * FROM outbox_eventos WHERE publicado_en IS NULL AND proximo_intento_en <= CURRENT_TIMESTAMP
         ORDER BY ocurrido_en, evento_id LIMIT $1 FOR UPDATE SKIP LOCKED`, [BATCH])).rows
      if (rows.length) {
        await this.producer.send({
          topic: this.settings.events.publishTopic,
          acks: -1,
          messages: rows.map(row => ({
            key: row.usuario_id, value: JSON.stringify(envelope(row)), headers: { tipo: row.tipo },
          })),
        })
        await client.query(
          `UPDATE outbox_eventos SET publicado_en = greatest(CURRENT_TIMESTAMP, ocurrido_en), intentos = intentos + 1
           WHERE evento_id = ANY($1::UUID[])`, [rows.map(row => row.evento_id)])
      }
      await client.query('COMMIT')
      return rows.length
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      if (rows.length) {
        this.logger.warn(`No se pudieron publicar ${rows.length} eventos; se reintentará`)
        await this.pool.query(
          `UPDATE outbox_eventos SET intentos = intentos + 1,
             proximo_intento_en = CURRENT_TIMESTAMP + make_interval(secs => least(300, power(2, least(intentos, 9))))
           WHERE evento_id = ANY($1::UUID[])`, [rows.map(row => row.evento_id)]).catch(() => undefined)
      }
      return 0
    } finally {
      client.release()
      this.publishing = false
    }
  }

  private async startConsumer(kafka: Kafka) {
    this.consumer = kafka.consumer({ groupId: this.settings.events.groupId })
    await this.consumer.connect()
    await this.consumer.subscribe({ topic: this.settings.events.usersTopic, fromBeginning: true })
    await this.consumer.run({
      eachMessage: async ({ topic, message }) => {
        await this.handleUserEvent(topic, message.value?.toString('utf8') ?? '')
      },
    })
  }

  // Procesa un evento de ms-usuarios una sola vez (deduplica por eventoId).
  // Mensajes con formato inválido se registran y se saltan para no bloquear la partición.
  async handleUserEvent(topic: string, raw: string) {
    let event: { eventoId?: unknown; tipo?: unknown; usuarioId?: unknown }
    try {
      event = JSON.parse(raw)
    } catch {
      this.logger.warn(`Evento con JSON inválido en ${topic}; se omite`)
      return 'invalid'
    }
    if (!isUuid(event.eventoId) || typeof event.tipo !== 'string' || !event.tipo) {
      this.logger.warn(`Evento sin eventoId o tipo en ${topic}; se omite`)
      return 'invalid'
    }
    const userId = isUuid(event.usuarioId) ? event.usuarioId.toLowerCase() : null
    return inTransaction(this.pool, async db => {
      const inserted = await db.query(
        `INSERT INTO eventos_recibidos (evento_id, topico, tipo, usuario_id) VALUES ($1, $2, $3, $4)
         ON CONFLICT (evento_id) DO NOTHING RETURNING evento_id`,
        [String(event.eventoId).toLowerCase(), topic, String(event.tipo).slice(0, 100), userId])
      if (!inserted.rowCount) return 'duplicate'
      if (event.tipo === 'UsuarioRegistrado' && userId) {
        // Prepara las categorías iniciales apenas el usuario se registra.
        await lockUser(db, userId)
        await ensureUserInitialized(db, userId, normalizeName)
      }
      // PreferenciasActualizadas y otros tipos solo se registran: este servicio no los necesita aún.
      return 'processed'
    })
  }
}
