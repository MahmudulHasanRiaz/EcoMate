import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { OrdersService } from '../orders/orders.service';
import { appendOrderTimeline } from '../orders/order-timeline.util';
import { OrdersEventService } from '../orders/orders-event.service';
import { DispatchService } from '../dispatch/dispatch.service';
import { CancelReturnStockService } from '../stock/cancel-return-stock.service';
import { StockService } from '../stock/stock.service';
import { CacheService } from '../cache/cache.service';
import { Prisma } from '@prisma/client';
import { CreateReturnOrderDto } from './dto/create-return-order.dto';
import {
  generateReturnDisplayId,
  resolveReceivedById,
} from '../returns/return-guard';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { RtnDrizzleRepository } from './rtn-drizzle.repository';
import {
  RtnOwningDrizzleRepository,
  selectRtnCreate,
  selectRtnFinalizeFull,
} from './rtn-owning-drizzle.repository';
import {
  RtnFinalizePartialDrizzleRepository,
  selectRtnFinalizePartialDamage,
} from './rtn-finalize-partial-drizzle.repository';

export interface RtnActor {
  userId: string;
  email: string;
}

export interface DispatchDamageItem {
  productId: string;
  variantId?: string | null;
  quantity: number;
  damagedQuantity?: number;
}

export interface RtnOrderPreview {
  id: string;
  displayId: string;
  status: string;
  itemCount: number;
}

export interface FinalizeReturnResult {
  outcome: 'returned' | 'already_returned';
  dispatch: {
    id: string;
    // NULL until the courier booking exists (manual rows); readers are
    // null-safe (`?? ''`, template interpolation).
    consignmentId: string | null;
    courier: string;
    status: string;
    oldStatus: string;
  };
  order: { id: string; displayId: string; status: string };
  rtn: RtnOrderPreview | null;
  restoredItems: {
    productId: string;
    variantId: string | null;
    quantity: number;
    damagedQuantity?: number;
  }[];
}

/**
 * RtnService — the Partial-return / RTN domain.
 *
 * Business invariants implemented here (see AGENTS.md audit spec):
 *  - 'Partial' means partial CUSTOMER ACCEPTANCE, never short shipment.
 *  - One original order → at most ONE RTN order (DB-unique returnOfOrderId).
 *  - RTN display id is derived from the original: ORD-xxx → RTN-xxx.
 *  - RTN creation moves original Partial → Delivered and RTN starts
 *    'Return Pending'. Stock is NOT touched at creation.
 *  - RTN 'Returned' restores EXACTLY the RTN item quantities (idempotent via
 *    Order.stockRestored). The original order stays 'Delivered'.
 *  - Full returns keep the existing direct workflow (original → Returned,
 *    restoreForOrder) — no RTN is created for them.
 */
@Injectable()
export class RtnService {
  private readonly logger = new Logger(RtnService.name);
  private readonly drizzleReads?: RtnDrizzleRepository;
  private readonly drizzleOwning?: RtnOwningDrizzleRepository;
  private readonly drizzleFinalizePartial?: RtnFinalizePartialDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional so
   * existing tests and any boot without those modules keep
   * working on the Prisma path (fail-to-Prisma). RtnModule
   * imports both; construction never connects (lazy pool),
   * so flag-off boot is unchanged.
   */
  constructor(
    private readonly prisma: PrismaService,
    private readonly ordersService: OrdersService,
    private readonly events: OrdersEventService,
    private readonly dispatchService: DispatchService,
    private readonly cancelReturnStock: CancelReturnStockService,
    private readonly stockService: StockService,
    private readonly cache: CacheService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new RtnDrizzleRepository(database)
      : undefined;
    this.drizzleOwning = database
      ? new RtnOwningDrizzleRepository(database)
      : undefined;
    this.drizzleFinalizePartial = database
      ? new RtnFinalizePartialDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet13-B, tags pattern): the
   * closure-flag system is the only enable path — 'rtn.reads'
   * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_RTN_READS
   * (+ optional tenant cohort), gated by the
   * DRIZZLE_DATABASE_ENABLED master switch. Anything else —
   * flags unwired, default off, master off, cohort mismatch
   * — is the Prisma path. Rollback is flipping the closure
   * flag off.
   *
   * The cohort check uses the tenant from request context
   * when one is present (cohort configured + no tenant =
   * off, per closure-flag semantics); requireTenantId()
   * runs only once Drizzle is selected, for the query
   * itself, so the Prisma path never gains a tenant-context
   * requirement it did not have. Enabled but no
   * DatabaseService wired is a misconfiguration and throws —
   * silently serving Prisma would mask it, and a Drizzle
   * error likewise surfaces instead of falling back. Writes
   * (and every read inside a write transaction) stay on
   * Prisma; see rtn-drizzle.repository.ts for the slice.
   *
   * 'rtn.reads' registry entry + env companions land in the
   * coordinator integration packet; defaults off.
   */
  private drizzleRead(): {
    repository: RtnDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('rtn.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "rtn.reads" is enabled but DatabaseService ' +
          'is not wired into RtnModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  // ---------------------------------------------------------------------------
  // Queries
  // ---------------------------------------------------------------------------

  async findForOriginalOrder(
    originalOrderId: string,
  ): Promise<RtnOrderPreview | null> {
    // The OPEN return order — the one still awaiting physical receipt. A
    // Returned RTN no longer blocks a fresh split, so the latest row is not
    // necessarily the relevant one.
    const drizzle = this.drizzleRead();
    // Packet52-G shadow (OFF): RTN lookup/list/detail only;
    // create/finalize stock restore never dual-execute.
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    // Assembled preview shape compared (repo row is a subset of
    // the Prisma order row; live shaping uses only these fields).
    const prismaRead = async () => {
      const row = await this.prisma.order.findFirst({
        where: { returnOfOrderId: originalOrderId, returnedAt: null },
        include: { status: true, _count: { select: { items: true } } },
        orderBy: { createdAt: 'desc' },
      });
      return row
        ? {
            id: row.id,
            displayId: row.displayId,
            createdAt: row.createdAt,
            returnedAt: row.returnedAt,
            status: { name: row.status.name },
            _count: { items: row._count.items },
          }
        : null;
    };
    const rtn = drizzle
      ? await drizzle.repository.findForOriginalOrder(
          drizzle.tenantId,
          originalOrderId,
        )
      : ((await shadowReadOrNull(
          this.shadow,
          'rtn.reads',
          tenantId,
          prismaRead,
          repo && tenantId
            ? () => repo.findForOriginalOrder(tenantId, originalOrderId)
            : null,
        )) ?? (await prismaRead()));
    if (!rtn) return null;
    return {
      id: rtn.id,
      displayId: rtn.displayId,
      status: rtn.status.name,
      itemCount: rtn._count.items,
    };
  }

  /** Every return order ever raised against an original, newest first. */
  async findAllForOriginalOrder(originalOrderId: string) {
    const drizzle = this.drizzleRead();
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    const prismaRead = async () => {
      const rows = await this.prisma.order.findMany({
        where: { returnOfOrderId: originalOrderId },
        include: { status: true, _count: { select: { items: true } } },
        orderBy: { createdAt: 'desc' },
      });
      return rows.map((row) => ({
        id: row.id,
        displayId: row.displayId,
        createdAt: row.createdAt,
        returnedAt: row.returnedAt,
        status: { name: row.status.name },
        _count: { items: row._count.items },
      }));
    };
    const rows = drizzle
      ? await drizzle.repository.findAllForOriginalOrder(
          drizzle.tenantId,
          originalOrderId,
        )
      : ((await shadowReadOrNull(
          this.shadow,
          'rtn.reads',
          tenantId,
          prismaRead,
          repo && tenantId
            ? () => repo.findAllForOriginalOrder(tenantId, originalOrderId)
            : null,
        )) ?? (await prismaRead()));
    return rows.map((r) => ({
      id: r.id,
      displayId: r.displayId,
      status: r.status.name,
      itemCount: r._count.items,
      createdAt: r.createdAt,
      isOpen: r.returnedAt === null,
    }));
  }

  async findById(id: string) {
    const drizzle = this.drizzleRead();
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    const prismaRead = () =>
      this.prisma.order.findFirst({
          where: { id },
          include: {
            status: true,
            returnOfOrder: { include: { status: true } },
            items: {
              include: {
                product: {
                  select: { id: true, name: true, sku: true, images: true },
                },
                variant: { select: { id: true, sku: true } },
                combo: { select: { id: true, name: true } },
              },
              orderBy: { createdAt: 'asc' },
            },
          },
        });
    const rtn = drizzle
      ? await drizzle.repository.findById(drizzle.tenantId, id)
      : ((await shadowReadOrNull(
          this.shadow,
          'rtn.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findById(tenantId, id) : null,
        )) ?? (await prismaRead()));
    if (!rtn || rtn.trashedAt)
      throw new NotFoundException('Return order not found');
    return rtn;
  }

  // ---------------------------------------------------------------------------
  // RTN creation (Partial order → RTN + original adjustment)
  // ---------------------------------------------------------------------------

  /**
   * Create the RTN return order from a Partial original order.
   * ALL-OR-NOTHING: original quantity reduction + RTN creation + original
   * Partial → Delivered happen in ONE transaction. The unique constraint on
   * Order.returnOfOrderId is the last-line concurrency guard: two simultaneous
   * creations → exactly one wins, the other gets a deterministic 409.
   */
  async createFromPartialOrder(
    originalOrderId: string,
    dto: CreateReturnOrderDto,
    actor: RtnActor,
  ) {
    // ---- Request-level validation (before touching the database) ----------
    if (!dto.items?.length) {
      throw new BadRequestException('Select at least one item to return.');
    }
    const seen = new Set<string>();
    for (const item of dto.items) {
      if (seen.has(item.orderItemId)) {
        throw new BadRequestException(
          'Duplicate item lines are not allowed — combine quantities into one line.',
        );
      }
      seen.add(item.orderItemId);
      if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
        throw new BadRequestException(
          'Return quantity must be a positive whole number.',
        );
      }
    }

    const original = await this.prisma.order.findFirst({
      where: { id: originalOrderId },
      include: {
        status: true,
        items: {
          include: {
            product: {
              select: {
                id: true,
                name: true,
                availabilityMode: true,
                manageStock: true,
              },
            },
            variant: { select: { id: true } },
            combo: { select: { id: true } },
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    if (!original || original.trashedAt) {
      throw new NotFoundException('Order not found');
    }
    if (original.kind === 'RETURN') {
      throw new BadRequestException(
        'A Return Order cannot be created from another Return Order.',
      );
    }

    // One original → at most one OPEN RTN. A Returned RTN frees the original for
    // a fresh split (requirements: repeated partial returns must be possible).
    // Checked BEFORE the status gate so an already-resolved order gets the
    // specific 409; the partial unique index
    // `Order_returnOfOrderId_open_key` is the database-level backstop.
    const existing = await this.findForOriginalOrder(originalOrderId);
    if (existing) {
      throw new ConflictException(
        `An open Return Order already exists for this order (${existing.displayId}). ` +
          `Resolve it first, then create another return.`,
      );
    }

    if (original.status.name !== 'Partial') {
      throw new BadRequestException(
        `Only a Partial order can be resolved into a Return Order. Current status: ${original.status.name}.`,
      );
    }

    // Per-item validation against the ORIGINAL order lines.
    const lines = dto.items.map((line) => {
      const item = original.items.find((i) => i.id === line.orderItemId);
      if (!item) {
        throw new BadRequestException(
          'Every returned item must belong to the original order.',
        );
      }
      if (line.quantity > item.quantity) {
        throw new BadRequestException(
          `Return quantity cannot exceed the current order quantity for "${item.product?.name ?? 'item'}" (available: ${item.quantity}).`,
        );
      }
      return { line, item };
    });

    const rtnDisplayId = this.deriveRtnDisplayId(original.displayId);

    // ---- Resolve the ORIGINAL's financial adjustment ---------------------
    // Defaults to the original's current values, so a caller that sends nothing
    // gets exactly today's behaviour. These values are applied ONLY to the
    // original; the RTN is created with zero shipping and zero discount so the
    // money exists in exactly one place (§3, §6).
    const adjShipping =
      dto.adjustOriginalShippingCharge ?? Number(original.shippingCharge);
    const adjDiscount = dto.adjustOriginalDiscount ?? Number(original.discount);
    const adjDiscountType =
      dto.adjustOriginalDiscountType ?? original.discountType ?? 'flat';

    if (adjShipping < 0) {
      throw new BadRequestException('Shipping charge cannot be negative.');
    }
    if (adjDiscount < 0) {
      throw new BadRequestException('Discount cannot be negative.');
    }

    // A flat discount larger than the remaining subtotal would make the bill
    // negative; `recalculate` clamps the total to 0 but the stored discount
    // would then exceed the sale, which is not a meaningful adjustment.
    const remainingSubtotal = original.items.reduce((sum, item) => {
      const line = lines.find((l) => l.line.orderItemId === item.id);
      const remainingQty = item.quantity - (line?.line.quantity ?? 0);
      return remainingQty > 0 ? sum + Number(item.price) * remainingQty : sum;
    }, 0);
    if (adjDiscountType === 'flat' && adjDiscount > remainingSubtotal) {
      throw new BadRequestException(
        `Discount (${adjDiscount}) cannot exceed the remaining order amount (${remainingSubtotal.toFixed(2)}).`,
      );
    }

    // Whether the remaining original quantity is delivered now (§5).
    const deliverImmediately = dto.deliverRemainingImmediately !== false;

    try {
      // Packet29-C 'rtn.create' (flag OFF): whole-tx SQL twin;
      // selection only at the tx boundary, pre/post shared.
      const drizzleCreate = selectRtnCreate(this.flags, this.drizzleOwning);
      const rtn = drizzleCreate
        ? await drizzleCreate.repository.createFromPartial(
            drizzleCreate.tenantId,
            {
              originalOrderId,
              rtnDisplayId,
              lines: lines.map(({ line }) => ({
                orderItemId: line.orderItemId,
                quantity: line.quantity,
              })),
              adjustShipping: dto.adjustOriginalShippingCharge ?? null,
              adjustDiscount: dto.adjustOriginalDiscount ?? null,
              adjustDiscountType: dto.adjustOriginalDiscountType ?? null,
              deliverImmediately,
              reason: dto.reason,
              actorEmail: actor.email,
              nowIso: new Date().toISOString(),
            },
          )
        : await this.prisma.$transaction(async (tx) => {
            // Re-read inside the transaction: a concurrent creator must not slip
            // through the pre-check above.
            const fresh = await tx.order.findFirst({
              where: { id: originalOrderId },
              include: { status: true },
            });
            if (!fresh || fresh.trashedAt)
              throw new NotFoundException('Order not found');
            if (fresh.status.name !== 'Partial') {
              throw new ConflictException(
                'This order is no longer Partial — it may already have been resolved.',
              );
            }
            const race = await tx.order.findFirst({
              where: { returnOfOrderId: originalOrderId, returnedAt: null },
              select: { id: true, displayId: true },
            });
            if (race) {
              throw new ConflictException(
                `An open Return Order already exists for this order (${race.displayId}).`,
              );
            }

            const [returnPending, delivered] = await Promise.all([
              tx.orderStatus.findFirst({ where: { name: 'Return Pending' } }),
              tx.orderStatus.findFirst({ where: { name: 'Delivered' } }),
            ]);
            if (!returnPending || !delivered) {
              throw new Error('Order status configuration is incomplete');
            }

            // ---- Create the RTN order (new id, RTN- display id, kind=RETURN) ----
            const rtnSubtotal = lines.reduce(
              (sum, { line, item }) => sum + Number(item.price) * line.quantity,
              0,
            );
            const now = new Date().toISOString();

            const created = await tx.order.create({
              data: {
                displayId: rtnDisplayId,
                kind: 'RETURN',
                returnOfOrderId: original.id,
                statusId: returnPending.id,
                source: 'MANUAL',
                subtotal: rtnSubtotal,
                shippingCharge: 0,
                discount: 0,
                discountType: 'flat',
                total: rtnSubtotal,
                // Customer snapshot copied from the original (who is returning).
                customerEmail: original.customerEmail,
                customerPhone: original.customerPhone,
                customerFirstName: original.customerFirstName,
                customerLastName: original.customerLastName,
                customerCity: original.customerCity,
                customerState: original.customerState,
                customerZip: original.customerZip,
                customerCountry: original.customerCountry,
                guestName: original.guestName,
                guestPhone: original.guestPhone,
                shippingAddress: original.shippingAddress as any,
                // §2: ONE overall reason for the whole return, stored as the RTN's
                // office note. No per-item reasons exist by design.
                ...(dto.reason ? { officeNotes: dto.reason } : {}),
                timeline: [
                  {
                    status: 'Return Pending',
                    oldStatus: null,
                    timestamp: now,
                    note: `Return Order created from ${original.displayId} (partial return).`,
                    performedBy: actor.email,
                    ...(dto.reason ? { reason: dto.reason } : {}),
                  },
                ] as any,
              },
            });

            // ---- RTN items (exact returned quantities) + combo snapshots --------
            for (const { line, item } of lines) {
              const rtnItem = await tx.orderItem.create({
                data: {
                  orderId: created.id,
                  productId: item.productId,
                  variantId: item.variantId,
                  comboId: item.comboId,
                  comboSelection: item.comboSelection as any,
                  quantity: line.quantity,
                  price: item.price,
                  sourceWarehouseId: item.sourceWarehouseId,
                  sourceOrderItemId: item.id,
                  managedStockReserved: false,
                  managedStockDeducted: false,
                },
              });

              if (item.comboId) {
                const snapshots = await tx.orderItemComboComponent.findMany({
                  where: { orderItemId: item.id },
                  include: { product: true },
                });
                for (const snap of snapshots) {
                  await tx.orderItemComboComponent.create({
                    data: {
                      orderItemId: rtnItem.id,
                      comboItemId: snap.comboItemId,
                      productId: snap.productId,
                      variantId: snap.variantId,
                      unitQuantity: snap.unitQuantity,
                      totalQuantity: snap.unitQuantity * line.quantity,
                      managedStockReserved: false,
                      managedStockDeducted: false,
                    },
                  });
                }
              }
            }

            // ---- Reduce the original order lines (never leave quantity 0) ------
            // The line's stock holds must be released BEFORE the line disappears:
            // the release paths resolve holds per order item, so a deleted item
            // can never be visited again (orphaned reservation = availability
            // understated forever).
            const activeCycle = await tx.orderStockCycle.findFirst({
              where: { orderId: original.id, status: 'ACTIVE' },
              select: { id: true },
            });
            const remainingItems: { price: number; quantity: number }[] = [];
            for (const item of original.items) {
              const found = lines.find((l) => l.line.orderItemId === item.id);
              if (!found) {
                remainingItems.push({
                  price: Number(item.price),
                  quantity: item.quantity,
                });
                continue;
              }
              const { line } = found;
              const newQty = item.quantity - line.quantity;
              if (newQty <= 0) {
                // Full-line return: release the holds, then remove the line
                // (cascades combo snapshots).
                await this.releaseHoldsForRemovedLine(
                  tx,
                  original.id,
                  activeCycle?.id ?? null,
                  item,
                  rtnDisplayId,
                );
                await tx.orderItem.delete({ where: { id: item.id } });
                continue;
              }
              await tx.orderItem.update({
                where: { id: item.id },
                data: { quantity: newQty },
              });
              remainingItems.push({
                price: Number(item.price),
                quantity: newQty,
              });
              if (item.comboId) {
                // Keep the frozen component snapshot consistent with the new qty.
                const snapshots = await tx.orderItemComboComponent.findMany({
                  where: { orderItemId: item.id },
                });
                for (const snap of snapshots) {
                  await tx.orderItemComboComponent.update({
                    where: { id: snap.id },
                    data: { totalQuantity: snap.unitQuantity * newQty },
                  });
                }
              }
            }

            // ---- Original order: totals, optional status change, timeline ----------
            // No stock side effects run here — the accepted portion's stock was
            // already handled by the original order's own lifecycle (dispatch
            // deduction). The returned portion is restored only when the RTN is
            // physically received (§5).
            const totals = this.ordersService.recalculate(
              remainingItems,
              adjShipping,
              adjDiscount,
              adjDiscountType,
            );

            // Only write the financial columns when they actually differ, so an
            // untouched split leaves the original's discount/shipping untouched.
            const financialUpdate: Record<string, unknown> = {};
            if (adjShipping !== Number(original.shippingCharge)) {
              financialUpdate.shippingCharge = adjShipping;
            }
            if (adjDiscount !== Number(original.discount)) {
              financialUpdate.discount = adjDiscount;
            }
            if (adjDiscountType !== (original.discountType || 'flat')) {
              financialUpdate.discountType = adjDiscountType;
            }

            const timelineEntries: any[] = [];
            if (adjShipping !== Number(original.shippingCharge)) {
              timelineEntries.push({
                type: 'shipping',
                visibility: 'public',
                timestamp: now,
                oldValue: Number(original.shippingCharge),
                newValue: adjShipping,
                note: `Shipping adjusted on split: ৳${Number(original.shippingCharge)} → ৳${adjShipping}`,
                performedBy: actor.email,
              });
            }
            if (
              adjDiscount !== Number(original.discount) ||
              adjDiscountType !== (original.discountType || 'flat')
            ) {
              timelineEntries.push({
                type: 'discount',
                visibility: 'public',
                timestamp: now,
                oldValue: Number(original.discount),
                newValue: adjDiscount,
                discountType: adjDiscountType,
                note: `Discount adjusted on split: ৳${Number(original.discount)} (${original.discountType || 'flat'}) → ৳${adjDiscount} (${adjDiscountType})`,
                performedBy: actor.email,
              });
            }

            if (deliverImmediately) {
              // This is the ONLY legitimate Partial → Delivered path: the generic
              // status machine no longer exposes it (see migration
              // 20260930010000_rtn_return_orders).
              financialUpdate.statusId = delivered.id;
              timelineEntries.push({
                status: 'Delivered',
                oldStatus: 'Partial',
                timestamp: now,
                note: `Return Order ${rtnDisplayId} created — returned quantities removed and the remaining items marked delivered.`,
                performedBy: actor.email,
              });
            } else {
              // §5: the remaining quantity continues its courier lifecycle; the
              // webhook will drive the final status.
              timelineEntries.push({
                status: 'Partial',
                oldStatus: 'Partial',
                timestamp: now,
                note: `Return Order ${rtnDisplayId} created — returned quantities removed. Remaining items stay Partial and will be resolved by the courier.`,
                performedBy: actor.email,
              });
            }
            if (dto.reason) {
              timelineEntries.push({
                type: 'return-reason',
                visibility: 'private',
                timestamp: now,
                note: `Return reason: ${dto.reason}`,
                performedBy: actor.email,
              });
            }

            await tx.order.update({
              where: { id: original.id },
              data: {
                subtotal: totals.subtotal,
                total: totals.total,
                ...financialUpdate,
              },
            });
            // Atomic append: a timeline read outside this transaction must never
            // overwrite entries written concurrently (notes, status changes).
            await appendOrderTimeline(tx, original.id, timelineEntries);

            return created;
          });

      this.emitStatusChanged(rtn.id, rtn.displayId, 'Return Pending');
      this.emitStatusChanged(
        original.id,
        original.displayId,
        deliverImmediately ? 'Delivered' : 'Partial',
      );
      this.invalidateAnalytics();

      return this.findById(rtn.id);
    } catch (err) {
      // Database-level enforcement of the one-OPEN-RTN-per-original rule: the
      // partial unique index rejects the second concurrent creator.
      if (
        (err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002') ||
        (err as { code?: string })?.code === 'P2002'
      ) {
        throw new ConflictException(
          'An open Return Order already exists for this order.',
        );
      }
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // Dispatch return finalization (scanner + admin entry point)
  // ---------------------------------------------------------------------------

  /**
   * finalizeReturnFromDispatch — the controlled final Return action.
   *
   * One atomic operation:
   *   1. load + validate dispatch state
   *   2. resolve original order and (for Partial returns) the RTN
   *   3. atomically claim dispatch → RETURNED
   *   4. full return:    original Return Pending → Returned + restoreForOrder
   *      partial return:  RTN Return Pending → Returned + restore exact RTN qty
   *   5. timeline/audit on every mutated order
   *
   * Idempotent: a dispatch whose return is already fully settled returns
   * outcome 'already_returned' WITHOUT any mutation.
   */
  async finalizeDispatchReturn(
    dispatchId: string,
    actor: RtnActor,
    items?: DispatchDamageItem[],
  ): Promise<FinalizeReturnResult> {
    const dispatch = await this.prisma.dispatch.findFirst({
      where: { id: dispatchId },
    });
    if (!dispatch) throw new NotFoundException('Dispatch not found.');
    if (!dispatch.orderId) {
      throw new BadRequestException(
        'This dispatch is not assigned to an order yet — assign it before finalizing a return.',
      );
    }
    const dispatchOrderId: string = dispatch.orderId;

    const order = await this.prisma.order.findFirst({
      where: { id: dispatchOrderId },
      include: { status: true },
    });
    if (!order || order.trashedAt) {
      throw new NotFoundException('Order not found');
    }
    if (order.kind === 'RETURN') {
      throw new BadRequestException(
        'A Return Order dispatch cannot be finalized as a sale return.',
      );
    }

    const rtn = await this.prisma.order.findFirst({
      where: { returnOfOrderId: order.id },
      include: { status: true },
    });

    // ---- Eligibility --------------------------------------------------------
    const eligibleDispatchStates = ['RETURN_PENDING', 'PARTIAL', 'RETURNED'];
    if (!eligibleDispatchStates.includes(dispatch.status)) {
      throw new BadRequestException(
        `This dispatch cannot be marked Returned from its current state (${dispatch.status}).`,
      );
    }

    // Partial order still unresolved → recoverable business exception that
    // guides the user to the RTN creation workflow. Nothing is mutated.
    if (order.status.name === 'Partial') {
      throw new BadRequestException(
        'This Partial order has not been resolved into a Return Order yet.',
      );
    }

    const rtnPending = rtn && rtn.status.name === 'Return Pending';
    const fullReturnPending = order.status.name === 'Return Pending';
    const partialResolved = order.status.name === 'Delivered' && rtnPending;
    // Heal path: the dispatch advanced into a return state without the order
    // following it (webhook / sync gap). ONLY a full-consignment return may
    // heal this way — a PARTIAL dispatch means part of the goods was actually
    // delivered, and restoring the FULL order quantity would add stock that
    // left the building. A partial return on a delivered order must be
    // resolved through the RTN workflow (or a manual Return Pending → Returned).
    const fullHeal =
      order.status.name === 'Delivered' &&
      !rtn &&
      (dispatch.status === 'RETURN_PENDING' || dispatch.status === 'RETURNED');

    if (!fullReturnPending && !partialResolved && !fullHeal) {
      // dispatch RETURNED but everything already settled → idempotent no-op.
      if (dispatch.status === 'RETURNED') {
        return {
          outcome: 'already_returned',
          dispatch: {
            id: dispatch.id,
            consignmentId: dispatch.consignmentId,
            courier: dispatch.courier,
            status: dispatch.status,
            oldStatus: dispatch.status,
          },
          order: {
            id: order.id,
            displayId: order.displayId,
            status: order.status.name,
          },
          rtn: rtn
            ? {
                id: rtn.id,
                displayId: rtn.displayId,
                status: rtn.status.name,
                itemCount: 0,
              }
            : null,
          restoredItems: [],
        };
      }
      throw new BadRequestException(
        `This dispatch cannot be marked Returned from its current state (${dispatch.status}).`,
      );
    }

    // ---- Atomic execution ----------------------------------------------------
    const restoredItems: FinalizeReturnResult['restoredItems'] = [];
    // Packet29-C 'rtn.finalize-full-return' (flag OFF): whole-tx
    // SQL twin for FULL no-damage. Packet30-A
    // 'rtn.finalize-partial-damage' (flag OFF): whole-tx SQL
    // twin for partialResolved (damage optional) and FULL
    // with damage, on the restoreForReturnOrder /
    // restoreForReturnItems SQL leaf. Selection only at the
    // $transaction boundary; never split the tx.
    const hasDamage = (items ?? []).some(
      (i) => Math.floor(Number(i.damagedQuantity ?? 0) || 0) > 0,
    );
    const drizzleFinalize =
      !partialResolved && !hasDamage
        ? selectRtnFinalizeFull(this.flags, this.drizzleOwning)
        : null;
    const drizzlePartial =
      partialResolved || hasDamage
        ? selectRtnFinalizePartialDamage(
            this.flags,
            this.drizzleFinalizePartial,
          )
        : null;
    const result = drizzlePartial
      ? await drizzlePartial.repository.finalizePartialDamage(
          drizzlePartial.tenantId,
          {
            mode: partialResolved ? 'PARTIAL' : 'FULL',
            dispatchId: dispatch.id,
            expectedDispatchStatus: dispatch.status,
            orderId: order.id,
            orderStatusName: order.status.name,
            rtnId: rtn?.id ?? null,
            consignmentId: dispatch.consignmentId,
            courier: dispatch.courier,
            actorEmail: actor.email,
            damageItems: items,
          },
        )
      : drizzleFinalize
        ? await drizzleFinalize.repository.finalizeFullReturn(
            drizzleFinalize.tenantId,
            {
              dispatchId: dispatch.id,
              expectedDispatchStatus: dispatch.status,
              orderId: order.id,
              orderStatusName: order.status.name,
              consignmentId: dispatch.consignmentId,
              actorEmail: actor.email,
            },
          )
        : await this.prisma.$transaction(async (tx) => {
            // Atomic claim: only one scanner/webhook race wins the transition.
            const claim = await tx.dispatch.updateMany({
              where: { id: dispatch.id, status: dispatch.status as any },
              data: { status: 'RETURNED', deliveredAt: null },
            });
            if (claim.count === 0) {
              // Lost the race — another actor finalized concurrently. Reload and
              // report the settled state without mutating anything.
              const current = await tx.dispatch.findFirst({
                where: { id: dispatch.id },
              });
              const freshOrder = await tx.order.findFirst({
                where: { id: dispatchOrderId },
                include: { status: true },
              });
              return {
                raced: true,
                dispatchStatus: current?.status ?? 'RETURNED',
                orderStatus: freshOrder?.status.name ?? 'Unknown',
              };
            }

            const now = new Date().toISOString();

            if (partialResolved && rtn) {
              // ---- Partial return: RTN Return Pending → Returned + exact stock ----
              const returned = await tx.orderStatus.findFirst({
                where: { name: 'Returned' },
              });
              if (!returned)
                throw new Error('Order status configuration is incomplete');

              const rtnFull = await tx.order.findFirst({
                where: { id: rtn.id },
                include: {
                  status: true,
                  items: { include: { product: true, combo: true } },
                },
              });
              if (!rtnFull || rtnFull.status.name !== 'Return Pending') {
                throw new BadRequestException(
                  'The Return Order is not in a returnable state.',
                );
              }

              const damageByKey = this.buildDamageMap(items, rtnFull.items);
              if (damageByKey.size > 0) {
                await this.persistDispatchDamage(tx, {
                  orderId: order.id,
                  dispatch,
                  type: 'PARTIAL',
                  settlementItems: rtnFull.items,
                  damageByKey,
                  actor,
                  now,
                });
              }

              const restoreResult =
                await this.cancelReturnStock.restoreForReturnOrder({
                  rtnOrderId: rtn.id,
                  performedBy: actor.email,
                  tx,
                  damageByKey,
                });
              if (
                !restoreResult?.restored &&
                !(restoreResult as any)?.alreadyRestored
              ) {
                // HONEST SETTLEMENT (audit item 7): a required stock leg could
                // not run (no warehouse resolvable, reservation missing,
                // allocations short). Fail the finalize — the transaction rolls
                // back, the dispatch stays RETURN_PENDING and the RTN stays
                // 'Return Pending', so staff can fix the stock data and retry.
                // Reporting the request quantities as "restored" here would
                // settle a return whose goods never came back into stock.
                throw new BadRequestException(
                  `Returned quantities could not be fully restored to stock: ` +
                    `${restoreResult?.reason ?? 'unknown stock restore failure'}. ` +
                    `Nothing was settled — fix the stock data and retry.`,
                );
              }

              const rtnTimelineEntry = {
                status: 'Returned',
                oldStatus: 'Return Pending',
                timestamp: now,
                note: `Return confirmed via dispatch ${dispatch.consignmentId}; returned quantities restored to stock.`,
                performedBy: actor.email,
              };
              const updatedRtn = await tx.order.update({
                where: { id: rtn.id },
                data: { statusId: returned.id, returnedAt: new Date(now) },
              });
              // Atomic append — never rewrite the RTN's timeline wholesale.
              await appendOrderTimeline(tx, rtn.id, [rtnTimelineEntry]);

              // Audit entry on the ORIGINAL order — it stays Delivered.
              const original = await tx.order.findFirst({
                where: { id: order.id },
                include: { status: true },
              });
              if (original) {
                await appendOrderTimeline(tx, order.id, [
                  {
                    status: original.status.name,
                    oldStatus: original.status.name,
                    timestamp: now,
                    note: `Return Order ${rtn.displayId} marked Returned — returned quantities restored to stock.`,
                    performedBy: actor.email,
                  },
                ]);
              }

              for (const item of rtnFull.items) {
                const damaged = Math.min(
                  item.quantity,
                  damageByKey.get(
                    `${item.productId ?? ''}::${item.variantId ?? ''}`,
                  ) ?? 0,
                );
                restoredItems.push({
                  productId: item.productId ?? '',
                  variantId: item.variantId,
                  quantity: item.quantity - damaged,
                  ...(damaged > 0 ? { damagedQuantity: damaged } : {}),
                });
              }

              return {
                raced: false,
                rtnDisplayId: updatedRtn.displayId,
                rtnStatus: 'Returned',
                orderStatus: 'Delivered',
                restoredItems,
              };
            }

            // ---- Full return: original → Returned + restoreForOrder ---------------
            const returned = await tx.orderStatus.findFirst({
              where: { name: 'Returned' },
            });
            if (!returned)
              throw new Error('Order status configuration is incomplete');

            // Heal path: order never reached Return Pending (dispatch advanced
            // without the order). Step it through first so the audit trail shows
            // the real path.
            let fromStatus = order.status.name;
            if (order.status.name !== 'Return Pending') {
              const returnPending = await tx.orderStatus.findFirst({
                where: { name: 'Return Pending' },
              });
              if (!returnPending)
                throw new Error('Order status configuration is incomplete');
              await tx.order.update({
                where: { id: order.id },
                data: { statusId: returnPending.id },
              });
              await appendOrderTimeline(tx, order.id, [
                {
                  status: 'Return Pending',
                  oldStatus: order.status.name,
                  timestamp: now,
                  note: `Return initiated via dispatch ${dispatch.consignmentId}.`,
                  performedBy: actor.email,
                },
              ]);
              fromStatus = 'Return Pending';
            }

            // Exact inverse of the forward flow — same primitive the manual
            // order-detail 'Returned' path uses. Damaged lines restore GOOD units
            // only through the item-level claim authority.
            const fullItems = await tx.orderItem.findMany({
              where: { orderId: order.id },
              select: {
                productId: true,
                variantId: true,
                quantity: true,
                sourceWarehouseId: true,
              },
            });
            const damageByKey = this.buildDamageMap(items, fullItems);
            let fullReturnId: string | null = null;
            if (damageByKey.size > 0) {
              const damageReturn = await this.persistDispatchDamage(tx, {
                orderId: order.id,
                dispatch,
                type: 'FULL',
                settlementItems: fullItems,
                damageByKey,
                actor,
                now,
              });
              fullReturnId = damageReturn.id;
              await this.cancelReturnStock.restoreForReturnItems({
                orderId: order.id,
                items: fullItems.map((it) => {
                  const damaged =
                    damageByKey.get(
                      `${it.productId ?? ''}::${it.variantId ?? ''}`,
                    ) ?? 0;
                  return {
                    productId: it.productId ?? '',
                    variantId: it.variantId,
                    quantity: it.quantity,
                    damagedQuantity: damaged,
                  };
                }),
                returnId: fullReturnId!,
                performedBy: actor.email,
                tx,
              });
            } else {
              await this.cancelReturnStock.restoreForOrder({
                orderId: order.id,
                referencePrefix: 'return',
                performedBy: actor.email,
                tx,
              });
            }

            const finalTimelineEntries = [
              {
                status: 'Return Pending',
                oldStatus: order.status.name,
                timestamp: now,
                note: `Return initiated via dispatch ${dispatch.consignmentId}.`,
                performedBy: actor.email,
              },
              {
                status: 'Returned',
                oldStatus: fromStatus,
                timestamp: now,
                note: `Return confirmed via dispatch ${dispatch.consignmentId}; stock restored.`,
                performedBy: actor.email,
              },
            ];
            await tx.order.update({
              where: { id: order.id },
              data: { statusId: returned.id },
            });
            await appendOrderTimeline(tx, order.id, finalTimelineEntries);

            for (const item of fullItems) {
              const damaged =
                damageByKey.get(
                  `${item.productId ?? ''}::${item.variantId ?? ''}`,
                ) ?? 0;
              restoredItems.push({
                productId: item.productId ?? '',
                variantId: item.variantId,
                quantity: item.quantity - damaged,
                ...(damaged > 0 ? { damagedQuantity: damaged } : {}),
              });
            }

            return {
              raced: false,
              rtnDisplayId: null,
              rtnStatus: null,
              orderStatus: 'Returned',
              restoredItems,
            };
          });

    // Lost the race — report the settled state idempotently.
    if ((result as any).raced) {
      return {
        outcome: 'already_returned',
        dispatch: {
          id: dispatch.id,
          consignmentId: dispatch.consignmentId,
          courier: dispatch.courier,
          status: (result as any).dispatchStatus,
          oldStatus: dispatch.status,
        },
        order: {
          id: order.id,
          displayId: order.displayId,
          status: (result as any).orderStatus,
        },
        rtn: rtn
          ? {
              id: rtn.id,
              displayId: rtn.displayId,
              status: rtn.status.name,
              itemCount: 0,
            }
          : null,
        restoredItems: [],
      };
    }
    void 0;

    const rtnPreview: RtnOrderPreview | null = (result as any).rtnDisplayId
      ? {
          id: rtn!.id,
          displayId: (result as any).rtnDisplayId,
          status: 'Returned',
          itemCount: 0,
        }
      : null;

    if ((drizzleFinalize || drizzlePartial) && !(result as any).raced) {
      restoredItems.push(...((result as any).restoredItems ?? []));
      // Stock-restore cache leg moves post-commit (pinned).
      try {
        void this.cache?.invalidateByPrefix('product:');
      } catch {
        /* cache failure must never break the return workflow */
      }
    }
    this.emitStatusChanged(
      order.id,
      order.displayId,
      (result as any).orderStatus,
    );
    if (rtnPreview)
      this.emitStatusChanged(rtnPreview.id, rtnPreview.displayId, 'Returned');
    this.invalidateAnalytics();

    return {
      outcome: 'returned',
      dispatch: {
        id: dispatch.id,
        consignmentId: dispatch.consignmentId,
        courier: dispatch.courier,
        status: 'RETURNED',
        oldStatus: dispatch.status,
      },
      order: {
        id: order.id,
        displayId: order.displayId,
        status: (result as any).orderStatus,
      },
      rtn: rtnPreview,
      restoredItems,
    };
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /** Validate requested damage lines against the settlement items and cap. */
  private buildDamageMap(
    requested: DispatchDamageItem[] | undefined,
    settlementItems: Array<{
      productId?: string | null;
      variantId?: string | null;
      quantity: number;
    }>,
  ): Map<string, number> {
    const map = new Map<string, number>();
    for (const req of requested ?? []) {
      const qty = Math.floor(Number(req.damagedQuantity ?? 0) || 0);
      if (qty <= 0) continue;
      if (!req.productId) {
        throw new BadRequestException('Damage line is missing a product.');
      }
      const key = `${req.productId}::${req.variantId ?? ''}`;
      const line = settlementItems.find(
        (it) => `${it.productId ?? ''}::${it.variantId ?? ''}` === key,
      );
      if (!line) {
        throw new BadRequestException(
          'A damaged line is not part of this return.',
        );
      }
      const next = (map.get(key) ?? 0) + qty;
      if (next > line.quantity) {
        throw new BadRequestException(
          `Damaged quantity exceeds the returned quantity for product ${req.productId}.`,
        );
      }
      map.set(key, next);
    }
    return map;
  }

  /**
   * Persist receive-time damage on the Return row in the SAME transaction as
   * the stock movement. Creates the row when the courier flow had none.
   */
  private async persistDispatchDamage(
    tx: Prisma.TransactionClient,
    input: {
      orderId: string;
      dispatch: { consignmentId: string | null; courier: string };
      type: 'FULL' | 'PARTIAL';
      settlementItems: Array<{
        productId?: string | null;
        variantId?: string | null;
        quantity: number;
        sourceWarehouseId?: string | null;
      }>;
      damageByKey: Map<string, number>;
      actor: RtnActor;
      now: string;
    },
  ): Promise<{ id: string }> {
    const {
      orderId,
      dispatch,
      type,
      settlementItems,
      damageByKey,
      actor,
      now,
    } = input;
    const existing = await tx.return.findFirst({
      where: {
        orderId,
        status: { not: 'CLOSED' as any },
        ...(type === 'PARTIAL' && dispatch.consignmentId
          ? { courierReturnId: dispatch.consignmentId }
          : {}),
      },
      orderBy: { createdAt: 'desc' },
    });
    if (
      existing &&
      ((existing as any).stockReconciled ||
        (existing as any).status === 'RESTOCKED')
    ) {
      throw new BadRequestException(
        `Return ${(existing as any).displayId} was already received — mark damage from its detail page.`,
      );
    }

    const previousRows = Array.isArray((existing as any)?.items)
      ? ((existing as any).items as any[])
      : [];
    const rows = settlementItems.map((it) => {
      const key = `${it.productId ?? ''}::${it.variantId ?? ''}`;
      const damaged = Math.min(it.quantity, damageByKey.get(key) ?? 0);
      const prev = previousRows.find(
        (r) => `${r?.productId ?? ''}::${r?.variantId ?? ''}` === key,
      );
      const prevDamaged = Math.max(
        0,
        Math.floor(Number(prev?.damagedQuantity ?? 0) || 0),
      );
      const totalDamaged = Math.min(it.quantity, prevDamaged + damaged);
      return {
        productId: it.productId,
        variantId: it.variantId ?? null,
        quantity: it.quantity,
        damagedQuantity: totalDamaged,
        ...(it.sourceWarehouseId ? { warehouseId: it.sourceWarehouseId } : {}),
        ...(totalDamaged > 0
          ? {
              damageLog: [
                ...(Array.isArray(prev?.damageLog) ? prev.damageLog : []),
                {
                  qty: damaged,
                  at: now,
                  phase: 'receive',
                  by: actor.email,
                },
              ].filter((e) => Number(e.qty) > 0),
            }
          : {}),
      };
    });

    // WHO received it — the scanner act is always a logged-in staff member
    // (never "system"): the actor email resolves to the UserProfile id, the
    // same way Refund.processedBy does.
    const receivedById = await resolveReceivedById(tx, actor.email);
    if (existing) {
      return tx.return.update({
        where: { id: (existing as any).id },
        data: {
          status: 'RESTOCKED' as any,
          items: rows as unknown as any,
          stockReconciled: true,
          stockReconciledAt: new Date(now),
          receivedAt: (existing as any).receivedAt ?? new Date(now),
          receivedById,
        },
        select: { id: true },
      });
    }
    const displayId = await generateReturnDisplayId(tx);
    return tx.return.create({
      data: {
        orderId,
        displayId,
        type: type as any,
        status: 'RESTOCKED' as any,
        source: 'COURIER' as any,
        courier: dispatch.courier,
        courierReturnId: dispatch.consignmentId,
        items: rows as unknown as any,
        stockReconciled: true,
        stockReconciledAt: new Date(now),
        receivedAt: new Date(now),
        receivedById,
        createdBy: actor.email,
      },
      select: { id: true },
    });
  }

  /** ORD-260930-0001 → RTN-260930-0001 (new internal id, same business tail). */
  private deriveRtnDisplayId(originalDisplayId: string): string {
    return originalDisplayId.startsWith('ORD-')
      ? `RTN-${originalDisplayId.slice(4)}`
      : `RTN-${originalDisplayId}`;
  }

  /**
   * Release the stock holds a fully-returned line still owns.
   *
   * The release paths walk `order.items`, so a line that is removed here can
   * never be visited again — an ACTIVE physical reservation or a managed
   * reservation would keep holding availability for goods the order no longer
   * contains (permanently understated stock). Deducted lines are left alone:
   * their reservation is CONSUMED / managedStockDeducted and
   * `restoreForReturnOrder` restores exactly the returned quantity when the
   * Return Order is finalized. Idempotent (the release primitives no-op on a
   * CONSUMED/RELEASED reservation and on an already-zero counter).
   */
  private async releaseHoldsForRemovedLine(
    tx: Prisma.TransactionClient,
    orderId: string,
    cycleId: string | null,
    item: {
      id: string;
      productId: string | null;
      variantId: string | null;
      quantity: number;
      managedStockReserved: boolean;
      managedStockDeducted: boolean;
      comboId: string | null;
      product?: { availabilityMode: string; manageStock: boolean } | null;
    },
    rtnDisplayId: string,
  ): Promise<void> {
    const reference = `Return Order: ${rtnDisplayId}`;

    if (item.comboId) {
      const snapshots = await tx.orderItemComboComponent.findMany({
        where: { orderItemId: item.id },
        include: {
          product: { select: { availabilityMode: true, manageStock: true } },
        },
      });
      for (const snap of snapshots) {
        if (snap.managedStockReserved && !snap.managedStockDeducted) {
          await this.releaseManagedHold(
            tx,
            snap.product,
            snap.productId,
            snap.variantId,
            snap.totalQuantity,
            reference,
          );
        }
        if (cycleId) {
          await this.stockService.releasePhysicalAllocated({
            orderId,
            cycleId,
            comboComponentId: snap.id,
            tx,
          });
        }
      }
      return;
    }

    if (
      item.managedStockReserved &&
      !item.managedStockDeducted &&
      item.productId
    ) {
      await this.releaseManagedHold(
        tx,
        item.product,
        item.productId,
        item.variantId,
        item.quantity,
        reference,
      );
    }
    if (cycleId) {
      await this.stockService.releasePhysicalAllocated({
        orderId,
        cycleId,
        orderItemId: item.id,
        tx,
      });
    }
  }

  private async releaseManagedHold(
    tx: Prisma.TransactionClient,
    product:
      { availabilityMode: string; manageStock: boolean } | null | undefined,
    productId: string,
    variantId: string | null,
    quantity: number,
    reference: string,
  ): Promise<void> {
    if (!product) return;
    if (product.availabilityMode !== 'MANAGED_STOCK' || !product.manageStock) {
      return;
    }
    try {
      await this.stockService.operate('release', {
        productId,
        variantId: variantId ?? undefined,
        quantity,
        reference,
        performedBy: 'system',
        tx,
        ledgerType: 'RELEASE',
        referenceType: 'ORDER',
      });
    } catch (e) {
      // The counter may already be 0 (legacy/drifted rows) — a hold with
      // nothing left to release must never block the return workflow.
      this.logger.warn(
        `RTN removed-line hold release skipped (${productId}): ${(e as Error).message}`,
      );
    }
  }

  private emitStatusChanged(
    orderId: string,
    displayId: string,
    statusName: string,
  ) {
    try {
      this.events.emit({
        type: 'order.status_changed',
        data: { id: orderId, displayId, statusName },
      });
    } catch (e) {
      this.logger.error(`Failed to emit status_changed for ${orderId}:`, e);
    }
  }

  private invalidateAnalytics() {
    try {
      void this.cache?.invalidateByPrefix('analytics:');
    } catch {
      /* cache failure must never break the return workflow */
    }
  }
}
