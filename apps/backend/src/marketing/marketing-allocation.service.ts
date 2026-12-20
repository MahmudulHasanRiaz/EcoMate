import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { marketingDrizzleAllocation } from './marketing-allocation-drizzle.repository';

export type AllocationMode = 'product_value' | 'equal' | 'quantity';

const ALLOCATION_MODE_SETTING = 'marketing_allocation_mode';
const ALLOCATION_MODES: AllocationMode[] = ['product_value', 'equal', 'quantity'];

interface SpendEntry {
  campaignId: string;
  date: Date;
  spend: number;
}

@Injectable()
export class MarketingAllocationService {
  private readonly logger = new Logger(MarketingAllocationService.name);

  constructor(
    private prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) private database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
  ) {}

  /**
   * Distribute recorded campaign spend to the store orders attributed to that
   * campaign on the same day. The split method is read from the
   * `marketing_allocation_mode` system setting (product_value: marketing cost
   * proportional to share of the day's attributed revenue; equal: uniform
   * split; quantity: proportional to ordered item quantities). Rows are fully
   * replaced per (order, campaign) — rerunning is deterministic and never
   * double-counts.
   */
  

  async allocateCampaignDate(entry: SpendEntry) {
    if (entry.spend <= 0) return { allocated: 0, orders: 0 };
    const dual = marketingDrizzleAllocation(this.database, this.flags);
    return dual.repository.allocateCampaignDate(dual.tenantId, entry);
  }

  /**
   * Re-run allocations for every (campaign, day) that has spend records in the
   * range. Consumptions drive the effective rate; allocations are replaced per
   * pair, so this is safe to rerun after attribution changes.
   */
  async runCampaignSpendAllocations(
    fromDate?: Date,
    toDate?: Date,
  ) {
    const dual = marketingDrizzleAllocation(this.database, this.flags);
    {
      return dual.repository.runCampaignSpendAllocations(
        dual.tenantId,
        fromDate,
        toDate,
      );
    }
  }

  /**
   * Rebuild allocations from raw insights directly (used by the recalculate
   * endpoint) — same math as spend_sync consumption path but driven by
   * insight rows, safe for dates where funding was added later.
   */
  async rebuildFromInsights(fromDate?: string, toDate?: string) {
    const dual = marketingDrizzleAllocation(this.database, this.flags);
    {
      return dual.repository.rebuildFromInsights(dual.tenantId, fromDate, toDate);
    }
  }
}