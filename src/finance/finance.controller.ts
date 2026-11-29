import { Controller, Inject } from '@nestjs/common'
import { GrpcMethod } from '@nestjs/microservices'
import type { Metadata, ServerUnaryCall } from '@grpc/grpc-js'
import { resolveCaller } from '../grpc/identity'
import { requestContext } from '../grpc/request-context'
import { TRANSACTION_SETTINGS } from '../infrastructure/infrastructure.module'
import type { TransactionSettings } from '../infrastructure/settings'
import { AccountsService } from './accounts.service'
import { BudgetsService } from './budgets.service'
import { CategoriesService } from './categories.service'
import { CommitmentsService } from './commitments.service'
import { IndicatorsService } from './indicators.service'
import { MovementsService } from './movements.service'
import { SavingsService } from './savings.service'

type Call = ServerUnaryCall<unknown, unknown>
type Req = Record<string, any>
const SERVICE = 'FinanceService'

// Cada RPC: 1) obtiene el usuario desde el llamador autenticado, 2) delega.
@Controller()
export class FinanceController {
  constructor(
    @Inject(TRANSACTION_SETTINGS) private readonly settings: TransactionSettings,
    private readonly accounts: AccountsService,
    private readonly categories: CategoriesService,
    private readonly movements: MovementsService,
    private readonly budgets: BudgetsService,
    private readonly commitments: CommitmentsService,
    private readonly savings: SavingsService,
    private readonly indicators: IndicatorsService,
  ) {}

  // Valida al llamador y ejecuta la operación dentro del contexto de la solicitud
  // (así los eventos que genere llevan su correlationId).
  private run<T>(metadata: Metadata, call: Call, operation: (userId: string) => Promise<T>) {
    const { userId, correlationId } = resolveCaller(this.settings, metadata, call)
    return requestContext.run({ correlationId }, () => operation(userId))
  }

  // Cuentas
  @GrpcMethod(SERVICE, 'ListAccounts')
  listAccounts(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.accounts.list(u, req)) }

  @GrpcMethod(SERVICE, 'GetAccount')
  getAccount(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.accounts.get(u, req)) }

  @GrpcMethod(SERVICE, 'CreateAccount')
  createAccount(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.accounts.create(u, req)) }

  @GrpcMethod(SERVICE, 'UpdateAccount')
  updateAccount(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.accounts.update(u, req)) }

  @GrpcMethod(SERVICE, 'ChangeAccountStatus')
  changeAccountStatus(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.accounts.changeStatus(u, req)) }

  @GrpcMethod(SERVICE, 'DeleteAccount')
  deleteAccount(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.accounts.remove(u, req)) }

  @GrpcMethod(SERVICE, 'AdjustAccountBalance')
  adjustAccountBalance(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.accounts.adjust(u, req)) }

  @GrpcMethod(SERVICE, 'ListAccountAdjustments')
  listAccountAdjustments(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.accounts.listAdjustments(u, req)) }

  // Categorías
  @GrpcMethod(SERVICE, 'ListCategories')
  listCategories(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.categories.list(u, req)) }

  @GrpcMethod(SERVICE, 'CreateCategory')
  createCategory(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.categories.create(u, req)) }

  @GrpcMethod(SERVICE, 'UpdateCategory')
  updateCategory(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.categories.update(u, req)) }

  @GrpcMethod(SERVICE, 'ChangeCategoryStatus')
  changeCategoryStatus(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.categories.changeStatus(u, req)) }

  @GrpcMethod(SERVICE, 'DeleteCategory')
  deleteCategory(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.categories.remove(u, req)) }

  // Movimientos
  @GrpcMethod(SERVICE, 'ListMovements')
  listMovements(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.movements.list(u, req)) }

  @GrpcMethod(SERVICE, 'GetMovement')
  getMovement(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.movements.get(u, req)) }

  @GrpcMethod(SERVICE, 'CreateMovement')
  createMovement(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.movements.create(u, req)) }

  @GrpcMethod(SERVICE, 'UpdateMovement')
  updateMovement(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.movements.update(u, req)) }

  @GrpcMethod(SERVICE, 'DeleteMovement')
  deleteMovement(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.movements.remove(u, req)) }

  @GrpcMethod(SERVICE, 'ClassifyMicroExpenses')
  classifyMicroExpenses(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.movements.classify(u, req)) }

  // Presupuestos
  @GrpcMethod(SERVICE, 'ListBudgets')
  listBudgets(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.budgets.list(u, req)) }

  @GrpcMethod(SERVICE, 'GetBudget')
  getBudget(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.budgets.get(u, req)) }

  @GrpcMethod(SERVICE, 'CreateBudget')
  createBudget(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.budgets.create(u, req)) }

  @GrpcMethod(SERVICE, 'UpdateBudget')
  updateBudget(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.budgets.update(u, req)) }

  @GrpcMethod(SERVICE, 'DeleteBudget')
  deleteBudget(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.budgets.remove(u, req)) }

  @GrpcMethod(SERVICE, 'DuplicateBudgets')
  duplicateBudgets(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.budgets.duplicate(u, req)) }

  // Compromisos
  @GrpcMethod(SERVICE, 'ListCommitments')
  listCommitments(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.commitments.list(u, req)) }

  @GrpcMethod(SERVICE, 'GetCommitment')
  getCommitment(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.commitments.get(u, req)) }

  @GrpcMethod(SERVICE, 'CreateCommitment')
  createCommitment(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.commitments.create(u, req)) }

  @GrpcMethod(SERVICE, 'UpdateCommitment')
  updateCommitment(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.commitments.update(u, req)) }

  @GrpcMethod(SERVICE, 'ConfirmCommitment')
  confirmCommitment(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.commitments.confirm(u, req)) }

  @GrpcMethod(SERVICE, 'CancelCommitment')
  cancelCommitment(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.commitments.cancel(u, req)) }

  // Ahorro
  @GrpcMethod(SERVICE, 'ListSavingsGoals')
  listSavingsGoals(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.savings.list(u, req)) }

  @GrpcMethod(SERVICE, 'GetSavingsGoal')
  getSavingsGoal(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.savings.get(u, req)) }

  @GrpcMethod(SERVICE, 'CreateSavingsGoal')
  createSavingsGoal(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.savings.create(u, req)) }

  @GrpcMethod(SERVICE, 'UpdateSavingsGoal')
  updateSavingsGoal(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.savings.update(u, req)) }

  @GrpcMethod(SERVICE, 'ChangeSavingsGoalStatus')
  changeSavingsGoalStatus(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.savings.changeStatus(u, req)) }

  @GrpcMethod(SERVICE, 'ReserveSavings')
  reserveSavings(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.savings.reserve(u, req)) }

  @GrpcMethod(SERVICE, 'ReleaseSavings')
  releaseSavings(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.savings.release(u, req)) }

  @GrpcMethod(SERVICE, 'ListSavingsOperations')
  listSavingsOperations(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.savings.listOperations(u, req)) }

  // Indicadores
  @GrpcMethod(SERVICE, 'GetDashboardSummary')
  getDashboardSummary(req: Req, m: Metadata, c: Call) { return this.run(m, c, u => this.indicators.dashboard(u, req)) }
}
