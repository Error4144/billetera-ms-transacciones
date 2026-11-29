import { credentials, status } from '@grpc/grpc-js'
import type { INestMicroservice } from '@nestjs/common'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { startServer } from '../src/server'
import { connect, newUser, rejectsWith, resetDatabase, testSettings } from './helpers'

// Certificados de prueba generados con openssl en una carpeta temporal.
// Si openssl no está instalado (común en Windows), estas pruebas se omiten; el CI sí las corre.
const hasOpenssl = (() => { try { execFileSync('openssl', ['version'], { stdio: 'pipe' }); return true } catch { return false } })()
const dir = mkdtempSync(join(tmpdir(), 'tx-mtls-'))
const openssl = (...args: string[]) => execFileSync('openssl', args, { stdio: 'pipe' })

function leaf(name: string, ext: string) {
  writeFileSync(join(dir, `${name}.ext`), `${ext}\n`)
  openssl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', `/CN=${name}`,
    '-keyout', join(dir, `${name}.key`), '-out', join(dir, `${name}.csr`))
  openssl('x509', '-req', '-in', join(dir, `${name}.csr`), '-CA', join(dir, 'ca.crt'), '-CAkey', join(dir, 'ca.key'),
    '-CAcreateserial', '-days', '1', '-extfile', join(dir, `${name}.ext`), '-out', join(dir, `${name}.crt`))
}

if (hasOpenssl) {
openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1', '-subj', '/CN=ca-pruebas',
  '-keyout', join(dir, 'ca.key'), '-out', join(dir, 'ca.crt'))
leaf('server', 'subjectAltName=DNS:localhost,URI:spiffe://billetera/ms-transacciones')
leaf('bff', 'subjectAltName=URI:spiffe://billetera/bff-graphql')
leaf('intruso', 'subjectAltName=URI:spiffe://billetera/otro-servicio')
}

const settings = testSettings({
  IDENTITY_MODE: 'mtls',
  GRPC_TLS_CERT_FILE: join(dir, 'server.crt'),
  GRPC_TLS_KEY_FILE: join(dir, 'server.key'),
  GRPC_TLS_CA_FILE: join(dir, 'ca.crt'),
})
let app: INestMicroservice
const ca = hasOpenssl ? readFileSync(join(dir, 'ca.crt')) : Buffer.alloc(0)
const clientCreds = (name: string) =>
  credentials.createSsl(ca, readFileSync(join(dir, `${name}.key`)), readFileSync(join(dir, `${name}.crt`)))

before(async () => {
  if (!hasOpenssl) return
  await resetDatabase(settings)
  app = await startServer(settings, '127.0.0.1')
})
after(async () => { await app?.close(); rmSync(dir, { recursive: true, force: true }) })

test('el BFF con certificado válido puede llamar', { skip: !hasOpenssl && 'openssl no está instalado' }, async () => {
  const api = connect(settings.grpcPort, clientCreds('bff'))
  try {
    const result = await api.ListAccounts({}, newUser())
    assert.equal(result.total, 0)
  } finally { api.close() }
})

test('un servicio con certificado no autorizado es rechazado', { skip: !hasOpenssl && 'openssl no está instalado' }, async () => {
  const api = connect(settings.grpcPort, clientCreds('intruso'))
  try {
    await rejectsWith(api.ListAccounts({}, newUser()), status.PERMISSION_DENIED)
  } finally { api.close() }
})

test('sin certificado de cliente no hay conexión', { skip: !hasOpenssl && 'openssl no está instalado' }, async () => {
  const api = connect(settings.grpcPort, credentials.createSsl(ca))
  try {
    await rejectsWith(api.ListAccounts({}, newUser()), status.UNAVAILABLE)
  } finally { api.close() }
})
