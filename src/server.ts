import 'reflect-metadata'
import { readFileSync } from 'node:fs'
import { ServerCredentials } from '@grpc/grpc-js'
import { NestFactory } from '@nestjs/core'
import { Transport, type MicroserviceOptions } from '@nestjs/microservices'
import type { Pool } from 'pg'
import { AppModule } from './app.module'
import { DATABASE_POOL } from './infrastructure/infrastructure.module'
import { verifyMigrations } from './infrastructure/migrations'
import type { TransactionSettings } from './infrastructure/settings'
import { PROTO_FILE, PROTO_ROOT } from './paths'

export function credentials(settings: TransactionSettings) {
  if (!settings.tls) return ServerCredentials.createInsecure()
  // TLS mutuo: el llamador debe presentar un certificado firmado por la CA.
  return ServerCredentials.createSsl(
    readFileSync(settings.tls.caFile),
    [{ cert_chain: readFileSync(settings.tls.certFile), private_key: readFileSync(settings.tls.keyFile) }],
    true,
  )
}

export async function startServer(settings: TransactionSettings, host = '0.0.0.0') {
  const app = await NestFactory.createMicroservice<MicroserviceOptions>(AppModule.forRoot(settings), {
    transport: Transport.GRPC,
    logger: ['error', 'warn'],
    options: {
      package: 'billetera.transacciones.v1',
      protoPath: PROTO_FILE,
      url: `${host}:${settings.grpcPort}`,
      credentials: credentials(settings),
      loader: { keepCase: false, longs: String, enums: String, defaults: true, oneofs: true, includeDirs: [PROTO_ROOT] },
      maxReceiveMessageLength: 1024 * 1024,
    },
  })
  await verifyMigrations(app.get<Pool>(DATABASE_POOL))
  app.enableShutdownHooks()
  await app.listen()
  return app
}
