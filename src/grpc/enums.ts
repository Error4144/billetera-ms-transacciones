import { invalid } from './errors'

// Traduce entre los nombres del contrato gRPC y los valores guardados en la base
// (los mismos que usa el frontend).
function mapping<T extends string>(pairs: Record<string, T>, message: string) {
  const reverse = Object.fromEntries(Object.entries(pairs).map(([proto, db]) => [db, proto])) as Record<T, string>
  return {
    toDb(value: unknown): T {
      const result = typeof value === 'string' ? pairs[value] : undefined
      if (!result) throw invalid(message)
      return result
    },
    // Para filtros: UNSPECIFIED (o vacío) significa "sin filtro".
    optionalToDb(value: unknown): T | null {
      if (value === undefined || value === null || value === '' || (typeof value === 'string' && value.endsWith('_UNSPECIFIED'))) return null
      return this.toDb(value)
    },
    toProto(value: T): string {
      return reverse[value]
    },
  }
}

export const recordStatus = mapping({
  RECORD_STATUS_ACTIVE: 'activa',
  RECORD_STATUS_ARCHIVED: 'archivada',
} as const, 'Elige un estado válido.')

export const accountType = mapping({
  ACCOUNT_TYPE_CASH: 'efectivo',
  ACCOUNT_TYPE_CHECKING: 'corriente',
  ACCOUNT_TYPE_VISTA: 'vista',
  ACCOUNT_TYPE_SAVINGS: 'ahorro',
  ACCOUNT_TYPE_DIGITAL: 'digital',
  ACCOUNT_TYPE_OTHER: 'otra',
} as const, 'Elige un tipo de cuenta válido.')

export const categoryType = mapping({
  CATEGORY_TYPE_INCOME: 'ingreso',
  CATEGORY_TYPE_EXPENSE: 'gasto',
} as const, 'Elige un tipo de categoría válido.')

export const movementType = mapping({
  MOVEMENT_TYPE_EXPENSE: 'gasto',
  MOVEMENT_TYPE_INCOME: 'ingreso',
  MOVEMENT_TYPE_TRANSFER: 'transferencia',
} as const, 'Elige un tipo de movimiento válido.')

export const classification = mapping({
  MICRO_EXPENSE_CLASSIFICATION_AUTOMATIC: 'automatica',
  MICRO_EXPENSE_CLASSIFICATION_NECESSARY: 'necesario',
  MICRO_EXPENSE_CLASSIFICATION_DISPENSABLE: 'prescindible',
  MICRO_EXPENSE_CLASSIFICATION_EXCLUDED: 'excluido',
} as const, 'Elige una clasificación válida.')

export const ACCOUNT_ICONS = ['efectivo', 'corriente', 'vista', 'ahorro', 'digital', 'otra'] as const
export const CATEGORY_ICONS = ['tag', 'food', 'transit', 'home', 'health', 'leisure', 'work', 'savings'] as const
