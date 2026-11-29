import { Controller, Inject } from '@nestjs/common'
import { GrpcMethod } from '@nestjs/microservices'
import type { Metadata, ServerUnaryCall } from '@grpc/grpc-js'
import { resolveUserId } from '../grpc/identity'
import { TRANSACTION_SETTINGS } from '../infrastructure/infrastructure.module'
import type { TransactionSettings } from '../infrastructure/settings'
import { AccountsService } from './accounts.service'
import { CategoriesService } from './categories.service'
import { MovementsService } from './movements.service'

type Call = ServerUnaryCall<unknown, unknown>
type Req = Record<string, any>
const SERVICE = 'FinanceService'

// Cada RPC: 1) obtiene el usuario desde el llamador autenticado, 2) delega.
// Las RPC del contrato que aún no están aquí responden UNIMPLEMENTED.
@Controller()
export class FinanceController {
  constructor(
    @Inject(TRANSACTION_SETTINGS) private readonly settings: TransactionSettings,
    private readonly accounts: AccountsService,
    private readonly categories: CategoriesService,
    private readonly movements: MovementsService,
  ) {}

  private user(metadata: Metadata, call: Call) {
    return resolveUserId(this.settings, metadata, call)
  }

  // Cuentas
  @GrpcMethod(SERVICE, 'ListAccounts')
  listAccounts(req: Req, m: Metadata, c: Call) { return this.accounts.list(this.user(m, c), req) }

  @GrpcMethod(SERVICE, 'GetAccount')
  getAccount(req: Req, m: Metadata, c: Call) { return this.accounts.get(this.user(m, c), req) }

  @GrpcMethod(SERVICE, 'CreateAccount')
  createAccount(req: Req, m: Metadata, c: Call) { return this.accounts.create(this.user(m, c), req) }

  @GrpcMethod(SERVICE, 'UpdateAccount')
  updateAccount(req: Req, m: Metadata, c: Call) { return this.accounts.update(this.user(m, c), req) }

  @GrpcMethod(SERVICE, 'ChangeAccountStatus')
  changeAccountStatus(req: Req, m: Metadata, c: Call) { return this.accounts.changeStatus(this.user(m, c), req) }

  @GrpcMethod(SERVICE, 'DeleteAccount')
  deleteAccount(req: Req, m: Metadata, c: Call) { return this.accounts.remove(this.user(m, c), req) }

  @GrpcMethod(SERVICE, 'AdjustAccountBalance')
  adjustAccountBalance(req: Req, m: Metadata, c: Call) { return this.accounts.adjust(this.user(m, c), req) }

  // Categorías
  @GrpcMethod(SERVICE, 'ListCategories')
  listCategories(req: Req, m: Metadata, c: Call) { return this.categories.list(this.user(m, c), req) }

  @GrpcMethod(SERVICE, 'CreateCategory')
  createCategory(req: Req, m: Metadata, c: Call) { return this.categories.create(this.user(m, c), req) }

  @GrpcMethod(SERVICE, 'UpdateCategory')
  updateCategory(req: Req, m: Metadata, c: Call) { return this.categories.update(this.user(m, c), req) }

  @GrpcMethod(SERVICE, 'ChangeCategoryStatus')
  changeCategoryStatus(req: Req, m: Metadata, c: Call) { return this.categories.changeStatus(this.user(m, c), req) }

  @GrpcMethod(SERVICE, 'DeleteCategory')
  deleteCategory(req: Req, m: Metadata, c: Call) { return this.categories.remove(this.user(m, c), req) }

  // Movimientos
  @GrpcMethod(SERVICE, 'ListMovements')
  listMovements(req: Req, m: Metadata, c: Call) { return this.movements.list(this.user(m, c), req) }

  @GrpcMethod(SERVICE, 'GetMovement')
  getMovement(req: Req, m: Metadata, c: Call) { return this.movements.get(this.user(m, c), req) }

  @GrpcMethod(SERVICE, 'CreateMovement')
  createMovement(req: Req, m: Metadata, c: Call) { return this.movements.create(this.user(m, c), req) }

  @GrpcMethod(SERVICE, 'UpdateMovement')
  updateMovement(req: Req, m: Metadata, c: Call) { return this.movements.update(this.user(m, c), req) }

  @GrpcMethod(SERVICE, 'DeleteMovement')
  deleteMovement(req: Req, m: Metadata, c: Call) { return this.movements.remove(this.user(m, c), req) }

  @GrpcMethod(SERVICE, 'ClassifyMicroExpenses')
  classifyMicroExpenses(req: Req, m: Metadata, c: Call) { return this.movements.classify(this.user(m, c), req) }
}
