import { status } from '@grpc/grpc-js'
import type { INestMicroservice } from '@nestjs/common'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { todayIn } from '../src/grpc/validation'
import { startServer } from '../src/server'
import { connect, newUser, rejectsWith, resetDatabase, testPool, testSettings, type Client } from './helpers'

const settings = testSettings()
const today = todayIn(settings.timeZone)
let app: INestMicroservice
let api: Client & { close(): void }

before(async () => {
  await resetDatabase(settings)
  app = await startServer(settings, '127.0.0.1')
  api = connect(settings.grpcPort)
})

after(async () => {
  api?.close()
  await app?.close()
})

async function account(user: string, initialBalance = 0, name = 'Cuenta corriente') {
  return api.CreateAccount({ name, type: 'ACCOUNT_TYPE_CHECKING', initialBalance, color: '#112233', description: '' }, user)
}

async function category(user: string, type: 'gasto' | 'ingreso') {
  const { categories } = await api.ListCategories({ type: type === 'gasto' ? 'CATEGORY_TYPE_EXPENSE' : 'CATEGORY_TYPE_INCOME' }, user)
  return categories[0].id as string
}

describe('identidad', () => {
  test('rechaza llamadas sin usuario', async () => {
    await rejectsWith(api.ListAccounts({}), status.UNAUTHENTICATED)
  })

  test('usa la convención del BFF: x-user-id y x-correlation-id', async () => {
    const user = newUser()
    // El nombre antiguo ya no identifica al usuario.
    await rejectsWith(api.ListAccounts({}, undefined, { 'x-billetera-user-id': user }), status.UNAUTHENTICATED)
    await rejectsWith(api.ListAccounts({}, user, { 'x-correlation-id': 'no-es-uuid' }), status.INVALID_ARGUMENT, /correlation/)
    const correlation = randomUUID()
    const acc = await account(user, 0)
    await api.CreateMovement({ type: 'MOVEMENT_TYPE_INCOME', accountId: acc.id, amount: 5, date: today, categoryId: await category(user, 'ingreso') },
      user, { 'x-correlation-id': correlation })
    const pool = testPool(settings)
    try {
      const { rows } = await pool.query('SELECT correlacion_id FROM outbox_eventos WHERE usuario_id = $1', [user])
      assert.deepEqual(rows.map(row => row.correlacion_id), [correlation])
    } finally {
      await pool.end()
    }
  })

  test('un usuario no ve ni modifica cuentas de otro', async () => {
    const owner = newUser()
    const other = newUser()
    const created = await account(owner)
    await rejectsWith(api.GetAccount({ id: created.id }, other), status.NOT_FOUND)
    await rejectsWith(api.UpdateAccount({ ...created, expectedVersion: created.version }, other), status.NOT_FOUND)
    assert.equal((await api.ListAccounts({}, other)).total, 0)
  })
})

describe('categorías', () => {
  test('crea las 9 predefinidas la primera vez', async () => {
    const { categories } = await api.ListCategories({}, newUser())
    assert.equal(categories.length, 9)
    assert.ok(categories.every((item: any) => item.builtIn && item.status === 'RECORD_STATUS_ACTIVE'))
  })

  test('no permite dos activas con el mismo nombre (sin tildes ni mayúsculas)', async () => {
    const user = newUser()
    await rejectsWith(api.CreateCategory({ name: '  alimentacion ', type: 'CATEGORY_TYPE_EXPENSE', icon: 'food', color: '#aabbcc' }, user), status.ALREADY_EXISTS)
    // El mismo nombre en otro tipo sí se permite.
    const income = await api.CreateCategory({ name: 'Alimentación', type: 'CATEGORY_TYPE_INCOME', icon: 'food', color: '#aabbcc' }, user)
    assert.equal(income.color, '#AABBCC')
  })

  test('archiva, restaura y no borra una categoría en uso', async () => {
    const user = newUser()
    const cat = await api.CreateCategory({ name: 'Mascotas', type: 'CATEGORY_TYPE_EXPENSE', icon: 'tag', color: '#123456' }, user)
    const archived = await api.ChangeCategoryStatus({ id: cat.id, expectedVersion: cat.version, status: 'RECORD_STATUS_ARCHIVED' }, user)
    assert.equal(archived.status, 'RECORD_STATUS_ARCHIVED')
    const acc = await account(user, 1000)
    // Una categoría archivada no se puede usar en movimientos nuevos.
    await rejectsWith(api.CreateMovement({ type: 'MOVEMENT_TYPE_EXPENSE', accountId: acc.id, amount: 10, date: today, categoryId: cat.id }, user),
      status.INVALID_ARGUMENT, /categoría compatible/)
    const restored = await api.ChangeCategoryStatus({ id: cat.id, expectedVersion: archived.version, status: 'RECORD_STATUS_ACTIVE' }, user)
    await api.CreateMovement({ type: 'MOVEMENT_TYPE_EXPENSE', accountId: acc.id, amount: 10, date: today, categoryId: cat.id }, user)
    await rejectsWith(api.DeleteCategory({ id: cat.id, expectedVersion: restored.version }, user), status.FAILED_PRECONDITION, /referencias/)
  })
})

describe('cuentas', () => {
  test('valida el saldo inicial y la fecha de apertura', async () => {
    const user = newUser()
    await rejectsWith(account(user, -1), status.INVALID_ARGUMENT, /saldo inicial/)
    await rejectsWith(api.CreateAccount({ name: 'X', type: 'ACCOUNT_TYPE_CASH', color: '#112233', openedOn: '2999-01-01' }, user), status.INVALID_ARGUMENT, /futura/)
    await rejectsWith(api.CreateAccount({ name: ' ', type: 'ACCOUNT_TYPE_CASH', color: '#112233' }, user), status.INVALID_ARGUMENT)
  })

  test('detecta versiones desactualizadas', async () => {
    const user = newUser()
    const acc = await account(user)
    const updated = await api.UpdateAccount({ ...acc, name: 'Nueva', expectedVersion: acc.version }, user)
    assert.equal(updated.name, 'Nueva')
    assert.equal(updated.version, '2')
    await rejectsWith(api.UpdateAccount({ ...acc, name: 'Vieja', expectedVersion: acc.version }, user), status.FAILED_PRECONDITION, /cambió/)
  })

  test('solo borra cuentas sin historial y con saldo 0', async () => {
    const user = newUser()
    const empty = await account(user)
    await api.DeleteAccount({ id: empty.id, expectedVersion: empty.version }, user)
    await rejectsWith(api.GetAccount({ id: empty.id }, user), status.NOT_FOUND)
    const used = await account(user, 0)
    await api.CreateMovement({ type: 'MOVEMENT_TYPE_INCOME', accountId: used.id, amount: 5, date: today, categoryId: await category(user, 'ingreso') }, user)
    await rejectsWith(api.DeleteAccount({ id: used.id, expectedVersion: used.version }, user), status.FAILED_PRECONDITION, /saldo de \$0/)
  })

  test('ajusta el saldo solo si el saldo visto no cambió', async () => {
    const user = newUser()
    const acc = await account(user, 1000)
    await rejectsWith(api.AdjustAccountBalance({ accountId: acc.id, previousBalance: 999, date: today, actualBalance: 800, reason: 'Conteo' }, user),
      status.FAILED_PRECONDITION, /saldo cambió/)
    const adj = await api.AdjustAccountBalance({ accountId: acc.id, previousBalance: 1000, date: today, actualBalance: 800, reason: 'Conteo' }, user)
    assert.equal(adj.difference, '-200')
    assert.equal(adj.account.currentBalance, '800')
    const listed = await api.ListAccountAdjustments({}, user)
    assert.equal(listed.total, 1)
    assert.equal(listed.adjustments[0].difference, '-200')
    assert.equal((await api.ListAccountAdjustments({}, newUser())).total, 0)
  })
})

describe('movimientos', () => {
  test('calcula saldos con ingresos, gastos y transferencias', async () => {
    const user = newUser()
    const a = await account(user, 1000, 'A')
    const b = await account(user, 0, 'B')
    await api.CreateMovement({ type: 'MOVEMENT_TYPE_INCOME', accountId: a.id, amount: 500, date: today, categoryId: await category(user, 'ingreso') }, user)
    const expense = await api.CreateMovement({ type: 'MOVEMENT_TYPE_EXPENSE', accountId: a.id, amount: 300, date: today, categoryId: await category(user, 'gasto'), description: 'Almuerzo' }, user)
    assert.equal(expense.classification, 'MICRO_EXPENSE_CLASSIFICATION_AUTOMATIC')
    await api.CreateMovement({ type: 'MOVEMENT_TYPE_TRANSFER', accountId: a.id, destinationId: b.id, amount: 200, date: today }, user)
    assert.equal((await api.GetAccount({ id: a.id }, user)).currentBalance, '1000')
    assert.equal((await api.GetAccount({ id: b.id }, user)).currentBalance, '200')
    const list = await api.ListMovements({ accountId: b.id }, user)
    assert.equal(list.total, 1)
    const search = await api.ListMovements({ search: 'almu' }, user)
    assert.equal(search.movements[0].id, expense.id)
  })

  test('no permite transferir más que el saldo ni fechas futuras', async () => {
    const user = newUser()
    const a = await account(user, 100, 'A')
    const b = await account(user, 0, 'B')
    await rejectsWith(api.CreateMovement({ type: 'MOVEMENT_TYPE_TRANSFER', accountId: a.id, destinationId: b.id, amount: 101, date: today }, user),
      status.INVALID_ARGUMENT, /insuficiente/)
    await rejectsWith(api.CreateMovement({ type: 'MOVEMENT_TYPE_TRANSFER', accountId: a.id, destinationId: a.id, amount: 1, date: today }, user),
      status.INVALID_ARGUMENT, /distinta/)
    await rejectsWith(api.CreateMovement({ type: 'MOVEMENT_TYPE_INCOME', accountId: a.id, amount: 1, date: '2999-01-01', categoryId: await category(user, 'ingreso') }, user),
      status.INVALID_ARGUMENT, /hoy o anterior/)
    await rejectsWith(api.CreateMovement({ type: 'MOVEMENT_TYPE_EXPENSE', accountId: a.id, amount: 1, date: today, categoryId: await category(user, 'ingreso') }, user),
      status.INVALID_ARGUMENT, /compatible/)
  })

  test('transferencias simultáneas nunca dejan saldo negativo', async () => {
    const user = newUser()
    const a = await account(user, 100, 'A')
    const b = await account(user, 0, 'B')
    const results = await Promise.allSettled(Array.from({ length: 5 }, () =>
      api.CreateMovement({ type: 'MOVEMENT_TYPE_TRANSFER', accountId: a.id, destinationId: b.id, amount: 40, date: today }, user)))
    assert.equal(results.filter(item => item.status === 'fulfilled').length, 2)
    assert.equal((await api.GetAccount({ id: a.id }, user)).currentBalance, '20')
  })

  test('la misma clave de idempotencia no duplica el movimiento', async () => {
    const user = newUser()
    const a = await account(user, 0)
    const key = randomUUID()
    const req = { type: 'MOVEMENT_TYPE_INCOME', accountId: a.id, amount: 50, date: today, categoryId: await category(user, 'ingreso'), idempotencyKey: key }
    const [first, second] = await Promise.all([api.CreateMovement(req, user), api.CreateMovement(req, user)])
    assert.equal(first.id, second.id)
    assert.equal((await api.ListMovements({}, user)).total, 1)
  })

  test('edita, clasifica, pagina y borra', async () => {
    const user = newUser()
    const a = await account(user, 10_000)
    const cat = await category(user, 'gasto')
    const ids: string[] = []
    for (let i = 0; i < 3; i++) {
      ids.push((await api.CreateMovement({ type: 'MOVEMENT_TYPE_EXPENSE', accountId: a.id, amount: 100 + i, date: today, categoryId: cat }, user)).id)
    }
    const page1 = await api.ListMovements({ page: { pageSize: 2 } }, user)
    assert.equal(page1.movements.length, 2)
    const page2 = await api.ListMovements({ page: { pageSize: 2, pageToken: page1.nextPageToken } }, user)
    assert.equal(page2.movements.length, 1)
    assert.equal(page2.nextPageToken, '')
    const classified = await api.ClassifyMicroExpenses({ movementIds: ids, classification: 'MICRO_EXPENSE_CLASSIFICATION_DISPENSABLE' }, user)
    assert.equal(classified.movements.length, 3)
    const current = await api.GetMovement({ id: ids[0] }, user)
    const edited = await api.UpdateMovement({ ...current, amount: 999, expectedVersion: current.version }, user)
    assert.equal(edited.amount, '999')
    assert.equal(edited.classification, 'MICRO_EXPENSE_CLASSIFICATION_DISPENSABLE')
    await api.DeleteMovement({ id: ids[0], expectedVersion: edited.version }, user)
    assert.equal((await api.GetAccount({ id: a.id }, user)).currentBalance, String(10_000 - 101 - 102))
  })
})
