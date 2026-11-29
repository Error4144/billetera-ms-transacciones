import { Global, Inject, Module, type DynamicModule, type OnApplicationShutdown } from '@nestjs/common'
import { Pool } from 'pg'
import type { TransactionSettings } from './settings'

export const TRANSACTION_SETTINGS = Symbol('TRANSACTION_SETTINGS')
export const DATABASE_POOL = Symbol('DATABASE_POOL')

@Global()
@Module({})
export class InfrastructureModule implements OnApplicationShutdown {
  static forRoot(settings: TransactionSettings): DynamicModule {
    return {
      module: InfrastructureModule,
      providers: [
        { provide: TRANSACTION_SETTINGS, useValue: settings },
        // El pool no abre conexiones hasta la primera consulta.
        { provide: DATABASE_POOL, useFactory: () => new Pool(settings.postgres) },
      ],
      exports: [TRANSACTION_SETTINGS, DATABASE_POOL],
    }
  }

  constructor(@Inject(DATABASE_POOL) private readonly pool: Pool) {}

  async onApplicationShutdown() {
    await this.pool.end()
  }
}
