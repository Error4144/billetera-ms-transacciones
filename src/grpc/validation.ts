import { invalid } from './errors'

export const MAX_AMOUNT = 999_999_999_999
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value)

export function uuid(value: unknown, what: string) {
  if (!isUuid(value)) throw invalid(`${what} no es válido.`)
  return value.toLowerCase()
}

export function optionalUuid(value: unknown, what: string) {
  return value === undefined || value === null || value === '' ? null : uuid(value, what)
}

// int64 llega como texto (longs: String) o número. Solo enteros seguros.
export function integer(value: unknown): number | null {
  const text = typeof value === 'number' ? String(value) : value
  if (typeof text !== 'string' || !/^-?\d{1,16}$/.test(text)) return null
  const number = Number(text)
  return Number.isSafeInteger(number) ? number : null
}

export function amount(value: unknown, message = 'Ingresa un monto entero entre 1 y 999.999.999.999 CLP.') {
  const number = integer(value)
  if (number === null || number < 1 || number > MAX_AMOUNT) throw invalid(message)
  return number
}

export function version(value: unknown) {
  const number = integer(value)
  if (number === null || number < 1) throw invalid('Falta la versión esperada.')
  return number
}

export function text(value: unknown, what: string, { min = 0, max }: { min?: number; max: number }) {
  const clean = typeof value === 'string' ? value.trim() : ''
  if (clean.length < min || clean.length > max) {
    throw invalid(min > 0 ? `${what}: usa de ${min} a ${max} caracteres.` : `${what}: usa hasta ${max} caracteres.`)
  }
  return clean
}

export function color(value: unknown) {
  if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value)) throw invalid('Elige un color válido.')
  return value.toUpperCase()
}

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

export function isoDate(value: unknown, message = 'Ingresa una fecha válida.') {
  if (!isIsoDate(value)) throw invalid(message)
  return value
}

export function optionalIsoDate(value: unknown, message?: string) {
  return value === undefined || value === null || value === '' ? null : isoDate(value, message)
}

export function oneOf<T extends string>(value: unknown, allowed: readonly T[], message: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) throw invalid(message)
  return value as T
}

// Fecha de hoy en la zona horaria configurada (formato AAAA-MM-DD).
export function todayIn(timeZone: string, now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
}

// Nombre comparable: sin tildes, espacios repetidos ni mayúsculas (igual que el frontend).
export const normalizeName = (name: string) =>
  name.normalize('NFKD').replace(/\p{Mark}/gu, '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('es-CL')
export const cleanName = (name: string) => name.trim().replace(/\s+/g, ' ')
