import { randomUUID } from 'node:crypto'
import { currentCorrelationId } from '../grpc/request-context'
import type { Db } from './db'

export type AggregateType = 'Cuenta' | 'Categoria' | 'Movimiento' | 'Presupuesto' | 'Compromiso' | 'MetaAhorro'

// Catálogo de hechos financieros que se publican en Kafka para Notificaciones.
// Los montos y versiones van como texto decimal (igual que ms-usuarios).
export type FinancialEvent =
  | 'MovimientoRegistrado' | 'MovimientoActualizado' | 'MovimientoEliminado'
  | 'PresupuestoAlertaAlcanzada'
  | 'CompromisoCreado' | 'CompromisoActualizado' | 'CompromisoConfirmado' | 'CompromisoCancelado'
  | 'MetaAhorroAlcanzada' | 'MetaAhorroCerrada'

// Se guarda en la misma transacción que el cambio: si el cambio se deshace, el
// evento también. El publicador lo envía a Kafka después.
export async function emit(db: Db, userId: string, type: FinancialEvent, aggregate: AggregateType,
  aggregateId: string, data: Record<string, string | number | boolean | null>) {
  const payload = Object.fromEntries(Object.entries(data).map(([key, value]) =>
    [key, typeof value === 'number' ? String(value) : value]))
  await db.query(
    `INSERT INTO outbox_eventos (evento_id, usuario_id, tipo, agregado_tipo, agregado_id, correlacion_id, datos)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [randomUUID(), userId, type, aggregate, aggregateId, currentCorrelationId() ?? randomUUID(), JSON.stringify(payload)])
}
