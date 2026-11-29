import type { KafkaConfig } from 'kafkajs'
import type { PoolConfig } from 'pg'

export type IdentityMode = 'mtls' | 'insecure-dev'

export interface TransactionSettings {
  grpcPort: number
  identityMode: IdentityMode
  trustedCallers: string[]
  tls: { certFile: string; keyFile: string; caFile: string } | null
  timeZone: string
  postgres: PoolConfig
  kafka: KafkaConfig
  events: {
    enabled: boolean
    createTopics: boolean
    publishTopic: string
    usersTopic: string
    groupId: string
  }
}

function bool(raw: string | undefined, key: string, fallback: boolean) {
  const value = raw?.trim().toLowerCase()
  if (!value) return fallback
  if (value === 'true') return true
  if (value === 'false') return false
  throw new Error(`${key} debe ser true o false`)
}

function topic(raw: string | undefined, fallback: string, key: string) {
  const value = raw?.trim() || fallback
  if (!/^[a-zA-Z0-9._-]{1,200}$/.test(value)) throw new Error(`${key} no es un nombre de tópico válido`)
  return value
}

function required(env: NodeJS.ProcessEnv, key: string) {
  const value = env[key]?.trim()
  if (!value) throw new Error(`Falta ${key}`)
  return value
}

function port(raw: string, key: string) {
  const value = Number(raw)
  if (!/^[1-9]\d{0,4}$/.test(raw) || value > 65535) throw new Error(`${key} debe ser un puerto válido`)
  return value
}

function timeZone(raw: string) {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: raw })
  } catch {
    throw new Error('TIME_ZONE debe ser una zona horaria IANA válida')
  }
  return raw
}

export function readSettings(env: NodeJS.ProcessEnv): TransactionSettings {
  const identityMode = (env.IDENTITY_MODE?.trim() || 'mtls') as IdentityMode
  if (identityMode !== 'mtls' && identityMode !== 'insecure-dev') {
    throw new Error('IDENTITY_MODE debe ser mtls o insecure-dev')
  }
  if (identityMode === 'insecure-dev' && env.NODE_ENV === 'production') {
    throw new Error('IDENTITY_MODE=insecure-dev no se permite con NODE_ENV=production')
  }
  const brokers = required(env, 'KAFKA_BROKERS').split(',').map(broker => broker.trim())
  if (brokers.some(broker => !/^[a-z0-9.-]+:\d{1,5}$/i.test(broker))) {
    throw new Error('KAFKA_BROKERS debe contener direcciones host:puerto separadas por coma')
  }
  const trustedCallers = (env.TRUSTED_CALLERS?.trim()
    || 'spiffe://billetera/bff-graphql,spiffe://billetera/ms-agente-mcp')
    .split(',').map(item => item.trim()).filter(Boolean)
  if (trustedCallers.some(item => !/^spiffe:\/\/[a-z0-9.-]+\/[a-z0-9./-]+$/.test(item))) {
    throw new Error('TRUSTED_CALLERS debe contener identidades spiffe:// separadas por coma')
  }
  return {
    grpcPort: port(env.GRPC_PORT?.trim() || '50052', 'GRPC_PORT'),
    identityMode,
    trustedCallers,
    tls: identityMode === 'mtls'
      ? {
          certFile: required(env, 'GRPC_TLS_CERT_FILE'),
          keyFile: required(env, 'GRPC_TLS_KEY_FILE'),
          caFile: required(env, 'GRPC_TLS_CA_FILE'),
        }
      : null,
    timeZone: timeZone(env.TIME_ZONE?.trim() || 'America/Santiago'),
    postgres: {
      host: required(env, 'POSTGRES_HOST'),
      port: port(env.POSTGRES_PORT?.trim() || '5432', 'POSTGRES_PORT'),
      database: required(env, 'POSTGRES_DB'),
      user: required(env, 'POSTGRES_USER'),
      password: required(env, 'POSTGRES_PASSWORD'),
      max: 10,
      connectionTimeoutMillis: 5000,
    },
    kafka: {
      clientId: 'ms-transacciones',
      brokers: required(env, 'KAFKA_BROKERS').split(',').map(broker => broker.trim()),
    },
    events: {
      enabled: bool(env.KAFKA_ENABLED, 'KAFKA_ENABLED', true),
      createTopics: bool(env.KAFKA_CREATE_TOPICS, 'KAFKA_CREATE_TOPICS', true),
      publishTopic: topic(env.KAFKA_TOPIC_EVENTOS, 'billetera.finanzas.eventos.v1', 'KAFKA_TOPIC_EVENTOS'),
      usersTopic: topic(env.KAFKA_TOPIC_USUARIOS, 'billetera.usuarios.eventos.v1', 'KAFKA_TOPIC_USUARIOS'),
      groupId: topic(env.KAFKA_GROUP_ID, 'ms-transacciones', 'KAFKA_GROUP_ID'),
    },
  }
}
