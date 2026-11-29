import { Module, type DynamicModule } from '@nestjs/common'
import { AccountsService } from './finance/accounts.service'
import { CategoriesService } from './finance/categories.service'
import { FinanceController } from './finance/finance.controller'
import { MovementsService } from './finance/movements.service'
import { InfrastructureModule } from './infrastructure/infrastructure.module'
import type { TransactionSettings } from './infrastructure/settings'

@Module({})
export class AppModule {
  static forRoot(settings: TransactionSettings): DynamicModule {
    return {
      module: AppModule,
      imports: [InfrastructureModule.forRoot(settings)],
      controllers: [FinanceController],
      providers: [AccountsService, CategoriesService, MovementsService],
    }
  }
}
