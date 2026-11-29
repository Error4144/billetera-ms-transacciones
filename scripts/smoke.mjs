// Prueba rápida contra un ms-transacciones en ejecución, usando el certificado de prueba del BFF.
// Uso: node scripts/smoke.mjs [host:puerto]     (por defecto localhost:50052)
// Requiere: npm ci y la carpeta .local-certs creada con scripts/dev-certs.sh.
import { credentials, loadPackageDefinition, Metadata } from '@grpc/grpc-js'
import { loadSync } from '@grpc/proto-loader'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

const address = process.argv[2] ?? 'localhost:50052'
const definition = loadSync('billetera/transacciones/v1/transacciones.proto', {
  keepCase: false, longs: String, enums: String, defaults: true, oneofs: true, includeDirs: ['proto'],
})
const { FinanceService } = loadPackageDefinition(definition).billetera.transacciones.v1
const certs = '.local-certs'
const client = new FinanceService(address, credentials.createSsl(
  readFileSync(`${certs}/ca.crt`), readFileSync(`${certs}/bff.key`), readFileSync(`${certs}/bff.crt`)))

const user = randomUUID()
const call = (method, request) => new Promise((resolve, reject) => {
  const metadata = new Metadata()
  metadata.set('x-user-id', user)
  client[method](request, metadata, { deadline: Date.now() + 10_000 }, (error, response) => error ? reject(error) : resolve(response))
})
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date())

try {
  console.log(`Usuario de prueba: ${user}`)
  const account = await call('CreateAccount', { name: 'Cuenta de prueba', type: 'ACCOUNT_TYPE_CHECKING', initialBalance: 100000, color: '#4F46E5' })
  console.log(`1) Cuenta creada con saldo ${account.currentBalance}`)
  const { categories } = await call('ListCategories', { type: 'CATEGORY_TYPE_EXPENSE' })
  console.log(`2) Categorías de gasto: ${categories.map(c => c.name).join(', ')}`)
  await call('CreateMovement', { type: 'MOVEMENT_TYPE_EXPENSE', accountId: account.id, amount: 15000, date: today, categoryId: categories[0].id, description: 'Supermercado' })
  console.log('3) Gasto de 15000 registrado')
  const budget = await call('CreateBudget', { categoryId: categories[0].id, period: today.slice(0, 7), limit: 20000 })
  console.log(`4) Presupuesto: gastado ${budget.spent} de ${budget.limit}`)
  const summary = await call('GetDashboardSummary', { period: 'SUMMARY_PERIOD_MONTH' })
  console.log(`5) Resumen del mes: saldo ${summary.totalBalance}, ingresos ${summary.income}, gastos ${summary.expense}`)
  console.log('Todo funcionó.')
} catch (error) {
  console.error(`Falló: ${error.details ?? error.message}`)
  process.exitCode = 1
} finally {
  client.close()
}
