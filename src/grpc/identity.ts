import type { Metadata, ServerUnaryCall } from '@grpc/grpc-js'
import { randomUUID } from 'node:crypto'
import type { TransactionSettings } from '../infrastructure/settings'
import { invalid, permissionDenied, unauthenticated } from './errors'
import { isUuid } from './validation'

// Misma convención que el BFF usa con Notificaciones.
export const USER_METADATA_KEY = 'x-user-id'
export const CORRELATION_METADATA_KEY = 'x-correlation-id'

// Identidades URI SAN del certificado del llamador, por ejemplo spiffe://billetera/bff-graphql.
export function callerIdentities(call: ServerUnaryCall<unknown, unknown>): string[] {
  const certificate = call.getAuthContext?.().sslPeerCertificate
  const altNames = certificate?.subjectaltname ?? ''
  return altNames.split(',').map(item => item.trim())
    .filter(item => item.startsWith('URI:')).map(item => item.slice(4))
}

function single(metadata: Metadata, key: string) {
  const values = metadata.get(key)
  return values.length === 1 ? String(values[0]) : values.length ? null : ''
}

// El servicio no valida sesiones: confía en el usuario indicado por un llamador
// autenticado con TLS mutuo (BFF o Agente), que ya validó la sesión en ms-usuarios.
// Así no depende del código de ms-usuarios.
export function resolveCaller(settings: TransactionSettings, metadata: Metadata, call: ServerUnaryCall<unknown, unknown>) {
  if (settings.identityMode === 'mtls') {
    const identities = callerIdentities(call)
    if (!identities.some(item => settings.trustedCallers.includes(item))) {
      throw permissionDenied('El servicio que llama no está autorizado.')
    }
  }
  const userId = single(metadata, USER_METADATA_KEY)
  if (!isUuid(userId)) throw unauthenticated('Falta la identidad del usuario.')
  const correlation = single(metadata, CORRELATION_METADATA_KEY)
  if (correlation === null || (correlation !== '' && !isUuid(correlation))) {
    throw invalid('x-correlation-id debe ser un UUID.')
  }
  return { userId: userId.toLowerCase(), correlationId: correlation ? correlation.toLowerCase() : randomUUID() }
}
