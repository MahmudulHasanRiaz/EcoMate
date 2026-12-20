import { Inject, Injectable, BadRequestException, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { SetOpeningBalanceDto } from './dto/set-opening-balance.dto';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { SHADOW_COMPARE, type ShadowCompareService } from '../database/shadow';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { OpeningBalancesDrizzleRepository } from './opening-balances-drizzle.repository';

@Injectable()
export class OpeningBalancesService {
  private readonly drizzleReads?: OpeningBalancesDrizzleRepository;

  constructor(
    private prisma: PrismaService,
    // Optional (appended last) so existing tests/boot without the
    // database modules keep working on Prisma (fail-to-Prisma);
    // construction never connects (lazy pool).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new OpeningBalancesDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet16-H, hr-schedule pattern):
   * 'opening-balances.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_OPENING_BALANCES_READS (+ cohort), gated by
   * DRIZZLE_DATABASE_ENABLED. Anything else is Prisma; rollback
   * is flipping the flag off. Pure read only (getBalances);
   * setBalance stays Prisma pinned incl. its account/period
   * pre-reads. Enabled but unwired throws rather than silently
   * serving Prisma.
   */
  private drizzleRead(): {
    repository: OpeningBalancesDrizzleRepository;
    tenantId: string;
  } {
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "opening-balances.reads" is enabled but ' +
          'DatabaseService is not wired into OpeningBalancesModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Packet22-A money closure selection:
   * 'opening-balances.set-balance' (granular; coordinator
   * registers it + env companions at integration — unknown
   * keys never enable, so this is fail-to-Prisma until then).
   * Enabled but unwired throws, never silent Prisma.
   */
  private drizzleSetBalance(): {
    repository: OpeningBalancesDrizzleRepository;
    tenantId: string;
  } {
    const tenantId = getTenantContext()?.tenantId;
    const key = 'opening-balances.set-balance' as ClosureKey;
    
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "opening-balances.set-balance" is enabled but ' +
          'DatabaseService is not wired into OpeningBalancesModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  async setBalance(dto: SetOpeningBalanceDto) {
    if (dto.debit > 0 && dto.credit > 0) {
      throw new BadRequestException(
        'Opening balance cannot have both debit and credit',
      );
    }

    if (dto.debit === 0 && dto.credit === 0) {
      throw new BadRequestException(
        'Opening balance must have either debit or credit',
      );
    }

    const drizzle = this.drizzleSetBalance();
    {
      return drizzle.repository.setBalance(drizzle.tenantId, dto);
    }
  }

  async getBalances(periodId: string) {
    const drizzle = this.drizzleRead();
    {
      return drizzle.repository.getBalances(drizzle.tenantId, periodId);
    }
  }
}
