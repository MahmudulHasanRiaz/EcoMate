import { Inject, Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { SHADOW_COMPARE, type ShadowCompareService } from '../database/shadow';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  CodMismatchDrizzleRepository,
  selectCodMismatchRecompute,
} from './cod-mismatch-drizzle.repository';
import { deriveOrderDue } from '../common/finance/order-due';


const OPEN = 'open';
const RESOLVED = 'resolved';
const CLEARED = 'cleared';

@Injectable()
export class CodMismatchService {
  private readonly drizzleReads?: CodMismatchDrizzleRepository;

  constructor(
    private readonly prisma: PrismaService,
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
      ? new CodMismatchDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet16-H, hr-schedule pattern):
   * 'cod-mismatch.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_COD_MISMATCH_READS (+ cohort), gated by
   * DRIZZLE_DATABASE_ENABLED. Anything else is Prisma; rollback
   * is flipping the flag off. Pure read only (listForOrder);
   * resolve has its own writes closure ('cod-mismatch.writes',
   * drizzleWrite below). recompute (deriveOrderDue money
   * computation + computed-amount alert writes + its timeline
   * leg) stays Prisma pinned incl. its pre-reads. Enabled but
   * unwired throws rather than silently serving Prisma.
   */
  private drizzleRead(): {
    repository: CodMismatchDrizzleRepository;
    tenantId: string;
  } {
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "cod-mismatch.reads" is enabled but ' +
          'DatabaseService is not wired into CodMismatchModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet18-B, categories pattern):
   * 'cod-mismatch.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_COD_MISMATCH_WRITES (+ optional _TENANTS
   * cohort), gated by DRIZZLE_DATABASE_ENABLED. Default off =
   * Prisma; rollback is flipping the flag off. Registry entry
   * + env companions land in the packet18 integration packet
   * (not touched here; the ClosureKey cast goes away then) —
   * until registered, production warns + fails to Prisma and
   * dev/test throw on the unknown key. Flags-unwired
   * short-circuits first.
   */
  private drizzleWrite(): {
    repository: CodMismatchDrizzleRepository;
    tenantId: string;
  } {
    
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "cod-mismatch.writes" is enabled but ' +
          'DatabaseService is not wired into CodMismatchModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /** Recompute COD mismatch alerts for an order. Shared single copy — called
   * from every collectable-affecting mutation (Task 4). Returns alerts
   * raised/refreshed in this run. */
  async recompute(orderId: string) {
    // Packet28 'cod-mismatch.recompute' (flag OFF): whole-method
    // exact-bignumber twin in one tx; Prisma float path below is
    // the fallback until flip.
    const drizzle = selectCodMismatchRecompute(this.flags, this.drizzleReads);
    {
      return drizzle.repository.recompute(drizzle.tenantId, orderId);
    }
  }

  /** List all alerts (open + resolved + cleared) for an order, newest first. */
  async listForOrder(orderId: string) {
    const drizzle = this.drizzleRead();
    {
      return drizzle.repository.listForOrder(drizzle.tenantId, orderId);
    }
  }

  async resolve(alertId: string, userId: string, orderId?: string) {
    const drizzle = this.drizzleWrite();
    {
      return drizzle.repository.resolve(
        drizzle.tenantId,
        alertId,
        userId,
        orderId,
      );
    }
  }

  // Prisma-pinned timeline leg for recompute (money closure);
  // resolve's copy is converted in the repository (packet18-B).
  
}

/**
 * Task 10 (owner-locked): approval_pending NEVER settles. Local copy of the
 * shared guard (kept dependency-free — mirrors
 * `courier-manager/courier-settle-guard.ts isUnsettledCourierStatus`).
 */
function isUnsettledCourierStatus(status: string | null | undefined): boolean {
  const s = String(status ?? '')
    .trim()
    .toLowerCase();
  if (!s) return false;
  if (s === 'exceptional') return true;
  return s.endsWith('_approval_pending');
}
