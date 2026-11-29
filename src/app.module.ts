import { Module, type DynamicModule } from '@nestjs/common'
import { AccountsService } from './finance/accounts.service'
import { BudgetsService } from './finance/budgets.service'
import { CategoriesService } from './finance/categories.service'
import { CommitmentsService } from './finance/commitments.service'
import { FinanceController } from './finance/finance.controller'
import { IndicatorsService } from './finance/indicators.service'
import { MovementsService } from './finance/movements.service'
import { SavingsService } from './finance/savings.service'
import { InfrastructureModule } from './infrastructure/infrastructure.module'
import { KafkaService } from './kafka/kafka.service'
import type { TransactionSettings } from './infrastructure/settings'

@Module({})
export class AppModule {
  static forRoot(settings: TransactionSettings): DynamicModule {
    return {
      module: AppModule,
      imports: [InfrastructureModule.forRoot(settings)],
      controllers: [FinanceController],
      providers: [AccountsService, CategoriesService, MovementsService, BudgetsService, CommitmentsService, SavingsService, IndicatorsService, KafkaService],
    }
  }
}
