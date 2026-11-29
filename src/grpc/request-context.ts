import { AsyncLocalStorage } from 'node:async_hooks'

// Datos de la solicitud en curso, disponibles para todo el código que corre dentro de ella.
export interface RequestContext { correlationId: string }

export const requestContext = new AsyncLocalStorage<RequestContext>()

// correlacionId de los eventos: el de la solicitud que los causó, si existe.
export const currentCorrelationId = () => requestContext.getStore()?.correlationId
