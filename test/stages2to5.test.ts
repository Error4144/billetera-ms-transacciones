import { status } from '@grpc/grpc-js'
import type { INestMicroservice } from '@nestjs/common'
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import type { Pool } from 'pg'
import { todayIn } from '../src/grpc/validation'
import { startServer } from '../src/server'
import { connect, newUser, nextMonth, rejectsWith, resetDatabase, testPool, testSettings, type Client } from './helpers'

const settings = testSettings()
const today = todayIn(settings.timeZone)
const month = today.slice(0, 7)
let app: INestMicroservice
let api: Client & { close(): void }
let pool: Pool

before(async () => {
  await resetDatabase(settings)
  app = await startServer(settings, '127.0.0.1')
  api = connect(settings.grpcPort)
  pool = testPool(settings)
})

after(async () => {
  api?.close()
  await pool?.end()
  await app?.close()
})

async function setup(user: string, initialBalance = 100_000, openedOn = '') {
  const account = await api.CreateAccount({ name: 'Corriente', type: 'ACCOUNT_TYPE_CHECKING', initialBalance, color: '#112233', openedOn }, user)
  const { categories } = await api.ListCategories({}, user)
  const expense = categories.find((c: any) => c.type === 'CATEGORY_TYPE_EXPENSE').id as string
  const income = categories.find((c: any) => c.type === 'CATEGORY_TYPE_INCOME').id as string
  return { account, expense, income }
}

async function events(user: string, type: string) {
  const { rows } = await pool.query('SELECT datos FROM outbox_eventos WHERE usuario_id = $1 AND tipo = $2 ORDER BY ocurrido_en', [user, type])
  return rows.map(row => row.datos)
}

describe('etapa 2: presupuestos', () => {
  test('calcula lo gastado y avisa al cruzar umbral, límite y exceso', async () => {
    const user = newUser()
    const { account, expense } = await setup(user)
    const budget = await api.CreateBudget({ categoryId: expense, period: month, limit: 1000 }, user)
    assert.equal(budget.warningThreshold, 80)
    assert.equal(budget.spent, '0')
    const spend = (amount: number) => api.CreateMovement({ type: 'MOVEMENT_TYPE_EXPENSE', accountId: account.id, amount, date: today, categoryId: expense }, user)
    await spend(500)
    assert.equal((await events(user, 'PresupuestoAlertaAlcanzada')).length, 0)
    await spend(300)
    await spend(200)
    await spend(1)
    const alerts = await events(user, 'PresupuestoAlertaAlcanzada')
    assert.deepEqual(alerts.map((a: any) => a.alerta), ['umbral', 'limite', 'excedido'])
    assert.equal((await api.GetBudget({ id: budget.id }, user)).spent, '1001')
  })

  test('valida período, duplicados y copia a otro mes', async () => {
    const user = newUser()
    const { expense, income } = await setup(user)
    await rejectsWith(api.CreateBudget({ categoryId: expense, period: '2000-01', limit: 10 }, user), status.INVALID_ARGUMENT, /actual o uno futuro/)
    await rejectsWith(api.CreateBudget({ categoryId: income, period: month, limit: 10 }, user), status.INVALID_ARGUMENT, /gasto válida/)
    const budget = await api.CreateBudget({ categoryId: expense, period: month, limit: 10, warningThreshold: 50 }, user)
    await rejectsWith(api.CreateBudget({ categoryId: expense, period: month, limit: 20 }, user), status.ALREADY_EXISTS)
    const copy = await api.DuplicateBudgets({ budgetIds: [budget.id], targetPeriod: nextMonth(today) }, user)
    assert.equal(copy.budgets.length, 1)
    assert.equal(copy.budgets[0].warningThreshold, 50)
    await rejectsWith(api.DuplicateBudgets({ budgetIds: [budget.id], targetPeriod: nextMonth(today) }, user), status.ALREADY_EXISTS)
    const updated = await api.UpdateBudget({ id: budget.id, expectedVersion: budget.version, limit: 99, warningThreshold: 90 }, user)
    assert.equal(updated.limit, '99')
    await rejectsWith(api.DeleteBudget({ id: budget.id, expectedVersion: budget.version }, user), status.FAILED_PRECONDITION)
    await api.DeleteBudget({ id: budget.id, expectedVersion: updated.version }, user)
    assert.equal((await api.ListBudgets({ period: month }, user)).budgets.length, 0)
  })
})

describe('etapa 3: compromisos', () => {
  test('confirmar crea el movimiento y protege el vínculo', async () => {
    const user = newUser()
    const { account, expense, income } = await setup(user, 50_000)
    await rejectsWith(api.CreateCommitment({ type: 'COMMITMENT_TYPE_PAYMENT', name: 'Arriendo', amount: 1, accountId: account.id, categoryId: income, dueDate: today }, user),
      status.INVALID_ARGUMENT, /compatible/)
    const created = await api.CreateCommitment({ type: 'COMMITMENT_TYPE_PAYMENT', name: 'Arriendo', amount: 30_000, accountId: account.id, categoryId: expense, dueDate: today }, user)
    assert.equal(created.status, 'COMMITMENT_STATUS_PENDING')
    const confirmed = await api.ConfirmCommitment({ id: created.id, expectedVersion: created.version, effectiveDate: today }, user)
    assert.equal(confirmed.status, 'COMMITMENT_STATUS_CONFIRMED')
    assert.ok(confirmed.movementId)
    assert.equal((await api.GetAccount({ id: account.id }, user)).currentBalance, '20000')
    // Repetir con la misma fecha no duplica; con otra fecha se rechaza.
    const again = await api.ConfirmCommitment({ id: created.id, expectedVersion: created.version, effectiveDate: today }, user)
    assert.equal(again.movementId, confirmed.movementId)
    const movement = await api.GetMovement({ id: confirmed.movementId }, user)
    assert.equal(movement.commitmentId, created.id)
    await rejectsWith(api.DeleteMovement({ id: movement.id, expectedVersion: movement.version }, user), status.FAILED_PRECONDITION, /compromiso/)
    await rejectsWith(api.UpdateMovement({ ...movement, amount: 1, expectedVersion: movement.version }, user), status.FAILED_PRECONDITION, /compromiso/)
    await rejectsWith(api.CancelCommitment({ id: created.id, expectedVersion: confirmed.version }, user), status.FAILED_PRECONDITION)
    assert.deepEqual((await events(user, 'CompromisoConfirmado')).length, 1)
  })

  test('edita, reprograma, cancela y lista vencidos', async () => {
    const user = newUser()
    const { account, income } = await setup(user, 0, '2020-01-01')
    const created = await api.CreateCommitment({ type: 'COMMITMENT_TYPE_RECEIPT', name: 'Cobro cliente', amount: 5000, accountId: account.id, categoryId: income, dueDate: today }, user)
    await rejectsWith(api.UpdateCommitment({ ...created, dueDate: '2000-01-01', expectedVersion: created.version }, user), status.INVALID_ARGUMENT, /apertura/)
    await rejectsWith(api.UpdateCommitment({ ...created, dueDate: '2021-01-01', expectedVersion: created.version }, user), status.INVALID_ARGUMENT, /reprogramar/)
    const moved = await api.UpdateCommitment({ ...created, dueDate: `${nextMonth(today)}-15`, expectedVersion: created.version }, user)
    assert.equal(moved.originalDueDate, today)
    const list = await api.ListCommitments({ status: 'COMMITMENT_STATUS_PENDING' }, user)
    assert.equal(list.total, 1)
    const cancelled = await api.CancelCommitment({ id: created.id, expectedVersion: moved.version }, user)
    assert.equal(cancelled.status, 'COMMITMENT_STATUS_CANCELLED')
    await rejectsWith(api.ConfirmCommitment({ id: created.id, expectedVersion: cancelled.version, effectiveDate: today }, user), status.FAILED_PRECONDITION, /cancelado/)
  })
})

describe('etapa 4: ahorro', () => {
  test('reserva, protege lo reservado, libera y alcanza la meta', async () => {
    const user = newUser()
    const { account, expense } = await setup(user, 10_000)
    const other = await api.CreateAccount({ name: 'Efectivo', type: 'ACCOUNT_TYPE_CASH', initialBalance: 0, color: '#445566' }, user)
    const goal = await api.CreateSavingsGoal({ name: 'Viaje', target: 8000, template: 'viajes', color: '#2DD4BF', initialAccountId: account.id, initialAmount: 6000 }, user)
    assert.equal(goal.reserved, '6000')
    assert.equal((await api.GetAccount({ id: account.id }, user)).reservedAmount, '6000')
    // El dinero reservado no se puede gastar ni transferir.
    await rejectsWith(api.CreateMovement({ type: 'MOVEMENT_TYPE_TRANSFER', accountId: account.id, destinationId: other.id, amount: 4001, date: today }, user),
      status.INVALID_ARGUMENT, /reservados/)
    await rejectsWith(api.CreateMovement({ type: 'MOVEMENT_TYPE_EXPENSE', accountId: account.id, amount: 4001, date: today, categoryId: expense }, user),
      status.FAILED_PRECONDITION, /Libera fondos/)
    await rejectsWith(api.ChangeAccountStatus({ id: account.id, expectedVersion: '1', status: 'RECORD_STATUS_ARCHIVED' }, user), status.FAILED_PRECONDITION, /reservas/)
    // No se puede aportar más que el objetivo ni más que el dinero libre.
    await rejectsWith(api.ReserveSavings({ goalId: goal.id, accountId: account.id, date: today, amount: 2001 }, user), status.INVALID_ARGUMENT, /restante/)
    const release = await api.ReleaseSavings({ goalId: goal.id, accountId: account.id, date: today, amount: 1000 }, user)
    assert.equal(release.goal.reserved, '5000')
    await rejectsWith(api.ReleaseSavings({ goalId: goal.id, accountId: account.id, date: today, amount: 5001 }, user), status.INVALID_ARGUMENT, /liberable/)
    const reached = await api.ReserveSavings({ goalId: goal.id, accountId: account.id, date: today, amount: 3000 }, user)
    assert.equal(reached.goal.status, 'SAVINGS_GOAL_STATUS_REACHED')
    assert.equal((await events(user, 'MetaAhorroAlcanzada')).length, 1)
    const finished = await api.ChangeSavingsGoalStatus({ id: goal.id, expectedVersion: reached.goal.version, action: 'SAVINGS_GOAL_ACTION_FINISH' }, user)
    assert.equal(finished.status, 'SAVINGS_GOAL_STATUS_FINISHED')
    assert.equal(finished.reserved, '0')
    assert.equal((await api.ListSavingsOperations({ goalId: goal.id }, user)).total, 4)
  })

  test('no aporta dinero que la cuenta no tiene libre', async () => {
    const user = newUser()
    const { account } = await setup(user, 1000)
    const goal = await api.CreateSavingsGoal({ name: 'Fondo', target: 5000, template: 'emergencia', color: '#818CF8' }, user)
    await rejectsWith(api.ReserveSavings({ goalId: goal.id, accountId: account.id, date: today, amount: 1001 }, user), status.INVALID_ARGUMENT, /dinero libre/)
    const paused = await api.ChangeSavingsGoalStatus({ id: goal.id, expectedVersion: goal.version, action: 'SAVINGS_GOAL_ACTION_PAUSE' }, user)
    await rejectsWith(api.ReserveSavings({ goalId: goal.id, accountId: account.id, date: today, amount: 1 }, user), status.FAILED_PRECONDITION, /en progreso/)
    await rejectsWith(api.ChangeSavingsGoalStatus({ id: goal.id, expectedVersion: paused.version, action: 'SAVINGS_GOAL_ACTION_FINISH' }, user), status.FAILED_PRECONDITION)
  })
})

describe('etapa 5: indicadores', () => {
  test('resume saldo, ingresos, gastos, gráfico y compromisos', async () => {
    const user = newUser()
    const { account, expense, income } = await setup(user, 1000)
    await api.CreateMovement({ type: 'MOVEMENT_TYPE_INCOME', accountId: account.id, amount: 500, date: today, categoryId: income }, user)
    await api.CreateMovement({ type: 'MOVEMENT_TYPE_EXPENSE', accountId: account.id, amount: 200, date: today, categoryId: expense }, user)
    await api.CreateCommitment({ type: 'COMMITMENT_TYPE_PAYMENT', name: 'Luz', amount: 10, accountId: account.id, categoryId: expense, dueDate: today }, user)
    const summary = await api.GetDashboardSummary({ period: 'SUMMARY_PERIOD_MONTH' }, user)
    assert.equal(summary.totalBalance, '1300')
    assert.equal(summary.income, '500')
    assert.equal(summary.expense, '200')
    assert.equal(summary.net, '300')
    assert.equal(summary.points.length, Number(today.slice(8)))
    assert.equal(summary.points.at(-1).balance, '1300')
    assert.deepEqual(summary.expensesByCategory, [{ categoryId: expense, amount: '200' }])
    assert.equal(summary.pendingCommitments, 1)
    const year = await api.GetDashboardSummary({ period: 'SUMMARY_PERIOD_YEAR' }, user)
    assert.equal(year.points.length, Number(today.slice(5, 7)))
  })
})
