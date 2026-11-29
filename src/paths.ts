import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

// Raíz del servicio: la primera carpeta hacia arriba que tenga package.json
// (sirve para dist/, dist-test/ y la imagen Docker).
function findRoot(start: string) {
  let dir = start
  while (!existsSync(resolve(dir, 'package.json'))) {
    const parent = dirname(dir)
    if (parent === dir) return resolve(start, '..')
    dir = parent
  }
  return dir
}

export const SERVICE_ROOT = findRoot(__dirname)
export const PROTO_ROOT = resolve(SERVICE_ROOT, 'proto')
export const PROTO_FILE = resolve(PROTO_ROOT, 'billetera/transacciones/v1/transacciones.proto')
export const MIGRATIONS_DIR = resolve(SERVICE_ROOT, 'migrations')
