import {
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  CodMismatchDrizzleRepository,
  selectCodMismatchRecompute,
} from './cod-mismatch-drizzle.repository';
import { deriveOrderDue } from '../common/finance/order-due';
import {
  receivedReturnValue,
  RECEIVED_RETURN_STATUSES,
} from '../common/finance/return-impact';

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
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('cod-mismatch.reads', tenantId)) {
      return null;
    }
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
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled(
        'cod-mismatch.writes' as ClosureKey,
        tenantId,
      )
    ) {
      return null;
    }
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
    if (drizzle) {
      return drizzle.repository.recompute(drizzle.tenantId, orderId);
    }
    const order = await this.prisma.order.findFirst({
      where: { id: orderId },
      include: {
        payments: true,
        dispatches: true,
        status: { select: { name: true } },
        items: {
          select: {
            productId: true,
            variantId: true,
            price: true,
            quantity: true,
            addonAmount: true,
            addonCostAmount: true,
          },
        },
        returns: {
          where: { status: { in: [...RECEIVED_RETURN_STATUSES] as any } },
          select: { id: true, status: true, receivedAt: true, items: true },
        },
      },
    });
    if (!order) return [];
    // ONE shared due derivation (total − PAID ∖ settlement − credit −
    // received returns). The expected collectable always matches the order
    // payment card; a received partial return lowers what the courier owes.
    const systemDue = deriveOrderDue({
      total: Number((order as any).total),
      payments: (order as any).payments,
      receivedReturnValue: receivedReturnValue({
        returns: (order as any).returns ?? [],
        orderItems: (order as any).items ?? [],
      }),
      cancelled: (order as any).status?.name === 'Cancelled',
      paymentStatus: (order as any).paymentStatus ?? null,
    }).due;
    // Task 10 (owner-locked): approval_pending NEVER settles — only
    // delivered/partial_delivered/cancelled count in the COD-alert. Unsettled
    // rows (anything ending `_approval_pending` + `exceptional`) are the
    // rider's word, not ours: skip them here AND in the stale-clear pass.
    const live = (order as any).dispatches.filter(
      (d: any) =>
        d.status !== 'CANCELLED' && !isUnsettledCourierStatus(d.courierStatus),
    );
    const out: any[] = [];
    for (const d of live) {
      // NULL courierAmount = pre-existing dispatch, cannot compare — skip, never fabricate 0.
      if (d.courierAmount === null || d.courierAmount === undefined) continue;
      const courierAmount = Number(d.courierAmount);
      if (courierAmount !== systemDue) {
        const existing = await this.prisma.codMismatchAlert.findFirst({
          where: { orderId, consignmentId: d.consignmentId, status: OPEN },
        });
        const amountsChanged =
          !existing ||
          Number((existing as any).courierAmount) !== courierAmount ||
          Number((existing as any).systemDue) !== systemDue;
        const row = existing
          ? await this.prisma.codMismatchAlert.update({
              where: { id: existing.id },
              data: { courierAmount, systemDue },
            })
          : await this.prisma.codMismatchAlert.create({
              data: {
                orderId,
                courier: String(d.courier),
                consignmentId: d.consignmentId,
                courierAmount,
                systemDue,
                status: OPEN,
              },
            });
        out.push(row);
        // Guard: "raised" timeline only on a new alert or a real amount
        // change — every recompute refreshes open rows, so an unconditional
        // write spams the timeline once all 9 mutation paths call it.
        if (amountsChanged) {
          await this.writeTimeline(
            orderId,
            `COD mismatch raised: courier ৳${courierAmount} vs due ৳${systemDue} (${d.consignmentId})`,
          );
        }
      }
    }
    // Clear stale open alerts: consignment gone/cancelled OR amounts match again.
    // 'cleared' is system-only — 'resolved' is manual-only via resolve().
    const open = await this.prisma.codMismatchAlert.findMany({
      where: { orderId, status: OPEN },
    });
    for (const a of open) {
      const stillMismatched = live.some(
        (d: any) =>
          d.consignmentId === a.consignmentId &&
          d.courierAmount !== null &&
          d.courierAmount !== undefined &&
          Number(d.courierAmount) !== systemDue,
      );
      if (!stillMismatched) {
        await this.prisma.codMismatchAlert.update({
          where: { id: a.id },
          data: { status: CLEARED },
        });
      }
    }
    return out;
  }

  /** List all alerts (open + resolved + cleared) for an order, newest first. */
  async listForOrder(orderId: string) {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.listForOrder(drizzle.tenantId, orderId);
    }
    // Packet48-G shadow dual-read; resolve/recompute excluded.
    const prismaRead = () =>
      this.prisma.codMismatchAlert.findMany({
        where: { orderId },
        orderBy: { createdAt: 'desc' },
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'cod-mismatch.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.listForOrder(tenantId, orderId) : null,
      ) ?? prismaRead()
    );
  }

  async resolve(alertId: string, userId: string, orderId?: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.resolve(
        drizzle.tenantId,
        alertId,
        userId,
        orderId,
      );
    }
    if (orderId) {
      const existing = await this.prisma.codMismatchAlert.findFirst({
        where: { id: alertId, orderId },
      });
      if (!existing) {
        throw new NotFoundException(
          `COD alert ${alertId} not found for order ${orderId}`,
        );
      }
    }
    const row = await this.prisma.codMismatchAlert.update({
      where: { id: alertId },
      data: { status: RESOLVED, resolvedBy: userId, resolvedAt: new Date() },
    });
    await this.writeTimeline(
      row.orderId,
      `COD mismatch resolved by ${userId} (${row.consignmentId})`,
    );
    return row;
  }

  // Prisma-pinned timeline leg for recompute (money closure);
  // resolve's copy is converted in the repository (packet18-B).
  private async writeTimeline(orderId: string, text: string) {
    // Timeline is Order.timeline Json (schema.prisma) — append, never a separate model.
    const order = await this.prisma.order.findFirst({
      where: { id: orderId },
      select: { timeline: true },
    });
    const arr = Array.isArray((order as any)?.timeline)
      ? [...((order as any).timeline as any[])]
      : [];
    arr.push({ event: text, at: new Date().toISOString() });
    await this.prisma.order.update({
      where: { id: orderId },
      data: { timeline: arr as any },
    });
  }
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
