import { status } from '@grpc/grpc-js'
import { RpcException } from '@nestjs/microservices'

// Mensajes en español pensados para mostrarse al usuario. Nunca incluyen SQL
// ni datos de otros usuarios.
const fail = (code: status, message: string) => new RpcException({ code, message })

export const invalid = (message: string) => fail(status.INVALID_ARGUMENT, message)
export const notFound = (message: string) => fail(status.NOT_FOUND, message)
export const precondition = (message: string) => fail(status.FAILED_PRECONDITION, message)
export const alreadyExists = (message: string) => fail(status.ALREADY_EXISTS, message)
export const unauthenticated = (message: string) => fail(status.UNAUTHENTICATED, message)
export const permissionDenied = (message: string) => fail(status.PERMISSION_DENIED, message)
export const aborted = (message: string) => fail(status.ABORTED, message)
export const idempotencyConflict = (message: string, legacy = false) =>
  fail(status.ALREADY_EXISTS, `${legacy ? 'IDEMPOTENCY_LEGACY_KEY' : 'IDEMPOTENCY_CONFLICT'}: ${message}`)

export const staleVersion = (what: string) =>
  precondition(`${what} cambió mientras la editabas. Vuelve a abrirla e inténtalo de nuevo.`)
