import { Inject, Injectable } from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { categoryType, CATEGORY_ICONS, recordStatus } from '../grpc/enums'
import { alreadyExists, invalid, notFound, precondition, staleVersion } from '../grpc/errors'
import * as v from '../grpc/validation'
import { DATABASE_POOL } from '../infrastructure/infrastructure.module'
import { ensureUserInitialized, inTransaction, isPgError, PG_UNIQUE_VIOLATION, timestamp, writeAs, type Db } from './db'

interface CategoryRow {
  id: string; nombre: string; tipo: string; icono: string; color: string; descripcion: string; estado: string
  predefinida: boolean; en_uso: boolean; creado_en: Date; version: string
}

const SELECT_CATEGORY = `SELECT k.id, k.nombre, k.tipo, k.icono, k.color, k.descripcion, k.estado, k.predefinida,
  k.creado_en, k.version,
  (EXISTS (SELECT 1 FROM movimientos m WHERE m.categoria_id = k.id)
   OR EXISTS (SELECT 1 FROM presupuestos p WHERE p.categoria_id = k.id)
   OR EXISTS (SELECT 1 FROM compromisos c WHERE c.categoria_id = k.id)) AS en_uso
  FROM categorias k`

const DUPLICATE = 'Ya existe una categoría activa del mismo tipo con este nombre.'

function toCategory(row: CategoryRow) {
  return {
    id: row.id, name: row.nombre, type: categoryType.toProto(row.tipo as never), icon: row.icono, color: row.color,
    description: row.descripcion, status: recordStatus.toProto(row.estado as never), builtIn: row.predefinida,
    inUse: row.en_uso, createdAt: timestamp(row.creado_en), version: row.version,
  }
}

@Injectable()
export class CategoriesService {
  constructor(@Inject(DATABASE_POOL) private readonly pool: Pool) {}

  private write<T>(userId: string, run: (db: Db) => Promise<T>) {
    return writeAs(this.pool, userId, v.normalizeName, run).catch(error => {
      // Respaldo por si dos solicitudes crean el mismo nombre a la vez.
      if (isPgError(error, PG_UNIQUE_VIOLATION) && error.constraint === 'categorias_nombre_activo_idx') {
        throw alreadyExists(DUPLICATE)
      }
      throw error
    })
  }

  private async load(db: Db | Pool, userId: string, id: string) {
    const { rows } = await db.query<CategoryRow>(`${SELECT_CATEGORY} WHERE k.usuario_id = $1 AND k.id = $2`, [userId, id])
    if (!rows.length) throw notFound('La categoría ya no está disponible.')
    return rows[0]
  }

  private async assertUniqueName(db: Db, userId: string, type: string, normalized: string, exceptId?: string) {
    const { rowCount } = await db.query(
      `SELECT 1 FROM categorias WHERE usuario_id = $1 AND tipo = $2 AND nombre_normalizado = $3
         AND estado = 'activa' AND id <> coalesce($4::UUID, '00000000-0000-0000-0000-000000000000')`,
      [userId, type, normalized, exceptId ?? null])
    if (rowCount) throw alreadyExists(DUPLICATE)
  }

  async list(userId: string, req: { type?: unknown; status?: unknown }) {
    const type = categoryType.optionalToDb(req.type)
    const status = recordStatus.optionalToDb(req.status)
    const exists = await this.pool.query('SELECT 1 FROM usuarios_inicializados WHERE usuario_id = $1', [userId])
    if (!exists.rowCount) {
      await inTransaction(this.pool, db => ensureUserInitialized(db, userId, v.normalizeName))
    }
    const { rows } = await this.pool.query<CategoryRow>(
      `${SELECT_CATEGORY} WHERE k.usuario_id = $1 AND ($2::TEXT IS NULL OR k.tipo = $2) AND ($3::TEXT IS NULL OR k.estado = $3)
       ORDER BY k.tipo, k.predefinida DESC, k.nombre_normalizado, k.id`, [userId, type, status])
    return { categories: rows.map(toCategory) }
  }

  private form(req: Record<string, unknown>) {
    const name = v.cleanName(v.text(req.name, 'Nombre', { min: 1, max: 60 }))
    return {
      name,
      normalized: v.normalizeName(name),
      icon: v.oneOf(req.icon, CATEGORY_ICONS, 'Elige un icono disponible.'),
      color: v.color(req.color),
      description: v.text(req.description, 'Descripción', { max: 160 }),
    }
  }

  async create(userId: string, req: Record<string, unknown>) {
    const type = categoryType.toDb(req.type)
    const form = this.form(req)
    return this.write(userId, async db => {
      await this.assertUniqueName(db, userId, type, form.normalized)
      const id = randomUUID()
      await db.query(
        `INSERT INTO categorias (id, usuario_id, nombre, nombre_normalizado, tipo, icono, color, descripcion)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [id, userId, form.name, form.normalized, type, form.icon, form.color, form.description])
      return toCategory(await this.load(db, userId, id))
    })
  }

  async update(userId: string, req: Record<string, unknown>) {
    const id = v.uuid(req.id, 'La categoría')
    const expected = v.version(req.expectedVersion)
    const form = this.form(req)
    return this.write(userId, async db => {
      const current = await this.load(db, userId, id)
      if (Number(current.version) !== expected) throw staleVersion('La categoría')
      if (current.estado === 'activa') await this.assertUniqueName(db, userId, current.tipo, form.normalized, id)
      await db.query(
        `UPDATE categorias SET nombre = $3, nombre_normalizado = $4, icono = $5, color = $6, descripcion = $7,
           version = version + 1, actualizado_en = greatest(CURRENT_TIMESTAMP, creado_en)
         WHERE usuario_id = $1 AND id = $2`,
        [userId, id, form.name, form.normalized, form.icon, form.color, form.description])
      return toCategory(await this.load(db, userId, id))
    })
  }

  async changeStatus(userId: string, req: Record<string, unknown>) {
    const id = v.uuid(req.id, 'La categoría')
    const expected = v.version(req.expectedVersion)
    const status = recordStatus.toDb(req.status)
    return this.write(userId, async db => {
      const current = await this.load(db, userId, id)
      if (Number(current.version) !== expected) throw staleVersion('La categoría')
      if (current.estado === status) return toCategory(current)
      if (status === 'archivada') {
        const pending = await db.query(
          `SELECT 1 FROM compromisos WHERE categoria_id = $1 AND estado = 'pendiente' LIMIT 1`, [id])
        if (pending.rowCount) throw precondition('Resuelve o cambia los compromisos pendientes antes de archivar esta categoría.')
      } else {
        await this.assertUniqueName(db, userId, current.tipo, v.normalizeName(current.nombre), id)
      }
      await db.query(
        `UPDATE categorias SET estado = $3, version = version + 1, actualizado_en = greatest(CURRENT_TIMESTAMP, creado_en)
         WHERE usuario_id = $1 AND id = $2`, [userId, id, status])
      return toCategory(await this.load(db, userId, id))
    })
  }

  async remove(userId: string, req: Record<string, unknown>) {
    const id = v.uuid(req.id, 'La categoría')
    const expected = v.version(req.expectedVersion)
    await this.write(userId, async db => {
      const current = await this.load(db, userId, id)
      if (Number(current.version) !== expected) throw staleVersion('La categoría')
      if (current.en_uso) {
        throw precondition('La categoría tiene referencias financieras. Puedes conservarlas archivando la categoría.')
      }
      await db.query('DELETE FROM categorias WHERE usuario_id = $1 AND id = $2', [userId, id])
    })
    return {}
  }

  // Para movimientos, presupuestos y compromisos: la categoría debe ser del tipo
  // pedido y estar activa (o ser la que ya tenía el registro que se edita).
  async requireUsable(db: Db, userId: string, id: string, type: 'ingreso' | 'gasto', retainedId?: string | null) {
    const { rows } = await db.query<{ tipo: string; estado: string }>(
      'SELECT tipo, estado FROM categorias WHERE usuario_id = $1 AND id = $2', [userId, id])
    const ok = rows.length && rows[0].tipo === type && (rows[0].estado === 'activa' || id === retainedId)
    if (!ok) throw invalid('Selecciona una categoría compatible.')
  }
}
