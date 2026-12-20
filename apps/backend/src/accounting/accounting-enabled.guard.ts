import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ServiceUnavailableException,
  Inject,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  AccountingDrizzleRepository,
  selectAccountingGate,
} from './accounting-drizzle.repository';

@Injectable()
export class AccountingEnabledGuard implements CanActivate {
  private readonly drizzleGate?: AccountingDrizzleRepository;

  constructor(
    private prisma: PrismaService,
    // Packet34-A 'accounting.gate' dual-path (flag OFF;
    // context-less stays Prisma). Trailing @Optional so manual
    // constructions keep working.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleGate = database
      ? new AccountingDrizzleRepository(database)
      : undefined;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    try {
      const gate = selectAccountingGate(this.flags, this.drizzleGate);
      const enabled = (await gate.repository.accountingEnabled(gate.tenantId));

      if (enabled) {
        return true;
      }
    } catch {
      // DB not available or setting table missing - treat as disabled
    }

    throw new ServiceUnavailableException(
      'Accounting module is not enabled. Enable it in System Settings to use this feature.',
    );
  }
}
