import type { Metadata, ServerUnaryCall } from '@grpc/grpc-js'
import type { TransactionSettings } from '../infrastructure/settings'
import { permissionDenied, unauthenticated } from './errors'
import { isUuid } from './validation'

export const USER_METADATA_KEY = 'x-billetera-user-id'

// Identidades URI SAN del certificado del llamador, por ejemplo spiffe://billetera/bff-graphql.
export function callerIdentities(call: ServerUnaryCall<unknown, unknown>): string[] {
  const certificate = call.getAuthContext?.().sslPeerCertificate
  const altNames = certificate?.subjectaltname ?? ''
  return altNames.split(',').map(item => item.trim())
    .filter(item => item.startsWith('URI:')).map(item => item.slice(4))
}

// El servicio no valida sesiones: confía en el usuario indicado por un llamador
// autenticado con TLS mutuo (BFF o Agente), que ya validó la sesión en ms-usuarios.
// Así no depende del código de ms-usuarios.
export function resolveUserId(settings: TransactionSettings, metadata: Metadata, call: ServerUnaryCall<unknown, unknown>) {
  if (settings.identityMode === 'mtls') {
    const identities = callerIdentities(call)
    if (!identities.some(item => settings.trustedCallers.includes(item))) {
      throw permissionDenied('El servicio que llama no está autorizado.')
    }
  }
  const values = metadata.get(USER_METADATA_KEY)
  const userId = values.length === 1 ? String(values[0]) : ''
  if (!isUuid(userId)) throw unauthenticated('Falta la identidad del usuario.')
  return userId.toLowerCase()
}
