import 'reflect-metadata'
import { Pool } from 'pg'
import { applyMigrations } from './infrastructure/migrations'
import { readSettings } from './infrastructure/settings'
import { startServer } from './server'

// Uso:
//   node dist/main.js --check-config   valida variables sin abrir conexiones
//   node dist/main.js --migrate        aplica migraciones pendientes y termina
//   node dist/main.js                  levanta el servidor gRPC
async function main(args: string[]) {
  const settings = readSettings(process.env)
  if (args.includes('--check-config')) {
    console.log('Configuración de Transacciones válida')
    return
  }
  if (args.includes('--migrate')) {
    const pool = new Pool(settings.postgres)
    try {
      const count = await applyMigrations(pool)
      console.log(`Migraciones de Transacciones al día (${count} nuevas)`)
    } finally {
      await pool.end()
    }
    return
  }
  await startServer(settings)
  console.log(`Transacciones gRPC escuchando en :${settings.grpcPort} (${settings.identityMode === 'mtls' ? 'TLS mutuo' : 'MODO DESARROLLO sin TLS'})`)
}

main(process.argv.slice(2)).catch(error => {
  // Los errores de conexión pueden traer datos privados: solo se muestra el mensaje.
  console.error(error instanceof Error ? error.message : 'Transacciones no pudo iniciar')
  process.exitCode = 1
})
