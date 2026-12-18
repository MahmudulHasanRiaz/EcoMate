import { getTenantContext, tenantCompound } from '../tenancy/tenant-context';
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
import { ReturnsService, ReturnItemInput } from '../returns/returns.service';
import { appendOrderTimeline } from '../orders/order-timeline.util';
import { OrdersEventService } from '../orders/orders-event.service';
import { CacheService } from '../cache/cache.service';
import { normalizeInvoiceForCompare } from '../courier-manager/courier-settle-guard';
import { dhakaDateParts } from '../common/utils/dhaka-time';
import { Prisma } from '@prisma/client';
import { CreateExchangeOrderDto } from './dto/create-exchange-order.dto';
import { assertNoManualLines } from '../returns/return-guard';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import {
  ExchangeDrizzleRepository,
  selectExchangeDisplayId,
  selectExchangeReads,
} from './exchange-drizzle.repository';
import {
  ExchangeCreateDrizzleRepository,
  selectExchangeCreate,
} from './exchange-create-drizzle.repository';

export interface ExchangeActor {
  userId: string;
  email: string;
}

/** Original-order statuses an exchange may be raised from (§1). */
export const EXCHANGE_ALLOWED_ORIGINAL_STATUSES: readonly string[] = [
  'Shipping',
  'Delivered',
  'Partial',
  'Return Pending',
];

/** Which settlement branch applied (§4). */
export type SettlementStatus =
  'SETTLED_DUE' | 'SETTLED_EXACT' | 'SETTLED_REFUND';

export interface ExchangeSettlement {
  /**
   * Hardening (4): the paid figure settlement ran on — paidConfirmed when the
   * dialog supplied one, else the recorded Σ PAID. due(exchange) =
   * total − this figure (capped at the bill).
   */
  originalPaid: number;
  /** Recorded Σ PAID on the original (before any dialog adjustment). */
  recordedPaid: number;
  /** Dialog-confirmed figure, or null when the recorded figure was used. */
  paidConfirmed: number | null;
  /** Why the confirmed figure differs (null when it does not). */
  paidAdjustmentReason: string | null;
  /** Credit still available to this exchange (paid minus siblings' usage). */
  availableCredit: number;
  /** The freshly computed exchange bill. */
  exchangeTotal: number;
  /** Portion of the bill covered by carried-over credit. */
  creditApplied: number;
  /**
   * UNUSED credit — money paid on the original that this exchange did not
   * consume, and which therefore has to come back to the customer.
   * > 0 ⇒ Refund Due, <= 0 ⇒ collect the shortfall.
   */
  delta: number;
  status: SettlementStatus;
  refundId: string | null;
}

/**
 * ExchangeService — replacement orders raised against an existing sale.
 *
 * An exchange is a NEW sale (kind = EXCHANGE) whose billing is settled
 * against what the customer already paid on the original:
 *
 *   exchangeTotal > originalPaid → collect only the difference (§4)
 *   exchangeTotal = originalPaid → nothing to collect or refund
 *   exchangeTotal < originalPaid → refund the difference
 *
 * Invariants:
 *  - The ORIGINAL's financials are never rewritten. Only its status moves to
 *    'Return Pending' so the returned goods can be received.
 *  - The original's PAID amount is consumed AT MOST ONCE across all exchanges.
 *    The consumed figure is written to `exchangedCreditAmount` and checked
 *    before applying, so a second exchange cannot re-spend the same money.
 *  - The exchange reserves stock exactly like a normal new order, so it
 *    behaves like a real sale through packing, courier and delivery.
 *  - The refund is raised against the ORIGINAL (whose money is coming back) and
 *    carries `exchangeOrderId` + `sourcePaymentId` for traceability.
 */
@Injectable()
export class ExchangeService {
  private readonly logger = new Logger(ExchangeService.name);
  private readonly drizzleReads?: ExchangeDrizzleRepository;
  private readonly drizzleCreate?: ExchangeCreateDrizzleRepository;

  constructor(
    private readonly prisma: PrismaService,
    private readonly ordersService: OrdersService,
    private readonly events: OrdersEventService,
    private readonly cache: CacheService,
    private readonly returns: ReturnsService,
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
      ? new ExchangeDrizzleRepository(database)
      : undefined;
    this.drizzleCreate = database
      ? new ExchangeCreateDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet16-F, hr-schedule pattern):
   * 'exchange.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_EXCHANGE_READS (+ cohort), gated by
   * DRIZZLE_DATABASE_ENABLED. Anything else is Prisma; rollback
   * is flipping the flag off. Pure reads only
   * (getSettlementPreview/getExchangeReadiness);
   * createFromOrder and findById stay Prisma pinned incl. every
   * money/stock pre-read. Packet18-B census: exchange has ZERO
   * safe write sites — createFromOrder is one settlement +
   * stock-reserve/verify + refund/payment-transfer + return-leg
   * transaction and deriveExchangeDisplayId is an exactly-once
   * counter upsert, so no 'exchange.writes' closure exists.
   * Packet24-E census REFUSED (createFromOrder, ~510 lines):
   * pre-tx Prisma reads (original+items, products/variants,
   * recorded-paid aggregate, returns.orderItemsSnapshot) +
   * deriveExchangeDisplayId counter tx, then ONE Prisma tx:
   * order FOR UPDATE, fresh paid aggregate, status lookups,
   * order+items create, ordersService.applyStockForLine(
   * 'reserve', tx) per line + verifyStockForOrder(tx) — orders-
   * create batch territory, no tx-scoped SQL leaf exported —
   * linkUnmatchedDispatches(tx), settle(tx) (sibling credit/
   * refund aggregates, refund create, exchangedCreditAmount
   * update), transfer payment create, returns.create(tx)
   * return leg, original status+timeline update. Converting
   * needs SQL leaves for applyStock/verify + returns.create +
   * settle in the same tx; converting any leg alone splits
   * exactly-once credit/stock across pools. Packet28-B:
   * 'exchange.create' converts the whole tx (reserve/verify +
   * returns.create SQL InTx leaves landed); see
   * exchange-create-drizzle.repository.ts. Pre-tx logic and
   * post-commit legs stay shared; flag OFF byte-identical.
   * Enabled but unwired throws rather than silently serving
   * Prisma.
   */
  private drizzleRead() {
    return selectExchangeReads(this.flags, this.drizzleReads);
  }

  /** Preview for the creation screen: what the customer already paid. */
  async getSettlementPreview(orderId: string) {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      const read = await drizzle.repository.settlementPreview(
        drizzle.tenantId,
        orderId,
      );
      if (!read.order || read.order.trashedAt) {
        throw new NotFoundException('Order not found');
      }
      // Same arithmetic as availableCredit() on the Prisma path:
      // paid minus sibling credit minus sibling-exchange refunds,
      // floored at 0; Decimal sums Number()ed exactly as Prisma's.
      const available = Math.max(
        0,
        Number(read.paidSum || 0) -
          Number(read.priorCreditSum || 0) -
          Number(read.refundedSum || 0),
      );
      return {
        orderId: read.order.id,
        displayId: read.order.displayId,
        orderTotal: Number(read.order.total),
        originalPaid: available,
        creditAvailable: available,
      };
    }
    // Packet51-G shadow (OFF): settlement preview read only;
    // create/settle/stock/display-id mint never dual-execute.
    // Assembled preview (or null) compared, hashed diffs only.
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    const prismaRead = async () => {
      const order = await this.prisma.order.findFirst({
        where: { id: orderId },
        select: {
          id: true,
          displayId: true,
          kind: true,
          total: true,
          trashedAt: true,
        },
      });
      if (!order || order.trashedAt) return null;
      const available = await this.availableCredit(orderId);
      return {
        orderId: order.id,
        displayId: order.displayId,
        orderTotal: Number(order.total),
        originalPaid: available,
        creditAvailable: available,
      };
    };
    const preview = await (shadowReadOrNull(
      this.shadow,
      'exchange.reads',
      tenantId,
      prismaRead,
      repo && tenantId
        ? async () => {
            const read = await repo.settlementPreview(tenantId, orderId);
            if (!read.order || read.order.trashedAt) return null;
            const available = Math.max(
              0,
              Number(read.paidSum || 0) -
                Number(read.priorCreditSum || 0) -
                Number(read.refundedSum || 0),
            );
            return {
              orderId: read.order.id,
              displayId: read.order.displayId,
              orderTotal: Number(read.order.total),
              originalPaid: available,
              creditAvailable: available,
            };
          }
        : null,
    ) ?? prismaRead());
    if (!preview) throw new NotFoundException('Order not found');
    return preview;
  }

  /**
   * Task 4 (Fix 8): BOTH signals for confirming the original Returned.
   * - exchange-delivered: EVERY exchange order of the original has a DELIVERED
   *   dispatch (existing dispatch maps — no new signal).
   * - return-arrived: EVERY Return(EXCHANGE) leg is RECEIVED or RESTOCKED.
   *
   * Unlinked orders (no exchange, no EXCHANGE return) report linked=false and
   * are NOT gated. Legacy exchanges (pre-Feature, no Return record) gate on
   * delivery only. NEVER auto-transitions anything — staff confirm separately
   * via the normal Return Pending → Returned path, which enforces this check.
   */
  async getExchangeReadiness(originalOrderId: string) {
    const drizzle = this.drizzleRead();
    const drizzleData = drizzle
      ? await drizzle.repository.exchangeReadiness(
          drizzle.tenantId,
          originalOrderId,
        )
      : null;
    const children = drizzleData
      ? drizzleData.children
      : await this.prisma.order.findMany({
          where: { exchangeOfOrderId: originalOrderId, trashedAt: null },
          select: {
            id: true,
            displayId: true,
            // The exchange order's product lines — the order detail's linked
            // section renders them (image, name, variant, SKU, qty) instead of a
            // bare displayId.
            items: {
              select: {
                productId: true,
                variantId: true,
                quantity: true,
                price: true,
                product: {
                  select: { id: true, name: true, sku: true, images: true },
                },
                variant: {
                  select: {
                    id: true,
                    sku: true,
                    image: true,
                    images: true,
                    attributeValues: {
                      select: {
                        attributeValue: {
                          select: {
                            value: true,
                            hexCode: true,
                            attribute: { select: { name: true } },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          orderBy: { createdAt: 'asc' },
        });
    // An order is never its own exchange child (also keeps arg-insensitive
    // test doubles from false-positiving on the order row itself).
    const exchanges = (children ?? []).filter((e) => e?.id !== originalOrderId);
    const exReturns = drizzleData
      ? drizzleData.exReturns
      : await this.prisma.return.findMany({
          where: { orderId: originalOrderId, type: 'EXCHANGE' },
          select: { id: true, displayId: true, status: true },
          orderBy: { createdAt: 'asc' },
        });
    if (exchanges.length === 0 && exReturns.length === 0) {
      return {
        orderId: originalOrderId,
        linked: false,
        exchanges: [],
        returns: [],
        exchangeDelivered: false,
        returnArrived: false,
        canConfirmReturned: true,
        blockReason: null as string | null,
      };
    }

    const dispatches = drizzleData
      ? drizzleData.dispatches
      : exchanges.length > 0
        ? await this.prisma.dispatch.findMany({
            where: { orderId: { in: exchanges.map((e) => e.id) } },
            select: { orderId: true, status: true },
          })
        : [];
    const delivered = new Set(
      dispatches.filter((d) => d.status === 'DELIVERED').map((d) => d.orderId),
    );
    const undelivered = exchanges.filter((e) => !delivered.has(e.id));
    const exchangeDelivered = exchanges.length > 0 && undelivered.length === 0;

    const unarrived = exReturns.filter(
      (r) =>
        (r as any).status !== 'RECEIVED' && (r as any).status !== 'RESTOCKED',
    );
    const returnArrived = exReturns.length > 0 && unarrived.length === 0;

    let blockReason: string | null = null;
    if (!exchangeDelivered) {
      const first = undelivered[0] ?? exchanges[0];
      blockReason =
        `Cannot mark Returned yet — exchange order ${first.displayId ?? first.id} ` +
        `has not been delivered.`;
    } else if (exReturns.length > 0 && !returnArrived) {
      const first = unarrived[0];
      blockReason =
        `Cannot mark Returned yet — return ${(first as any).displayId ?? (first as any).id} ` +
        `has not arrived (needs RECEIVED or RESTOCKED).`;
    }

    return {
      orderId: originalOrderId,
      linked: true,
      exchanges: exchanges.map((e) => ({
        id: e.id,
        displayId: (e as any).displayId,
        delivered: delivered.has(e.id),
        items: ((e as any).items ?? []).map((it: any) => ({
          productId: it.productId,
          variantId: it.variantId ?? null,
          quantity: Number(it.quantity) || 0,
          price:
            it.price === null || it.price === undefined
              ? null
              : Number(it.price),
          productName: it.product?.name ?? null,
          productSku: it.product?.sku ?? null,
          productImages: it.product?.images ?? [],
          variantSku: it.variant?.sku ?? null,
          variantImage: it.variant?.image ?? null,
          variantImages: it.variant?.images ?? [],
          variantAttributes: (it.variant?.attributeValues ?? []).map(
            (av: any) => ({
              value: av?.attributeValue?.value ?? null,
              hexCode: av?.attributeValue?.hexCode ?? null,
              attributeName: av?.attributeValue?.attribute?.name ?? null,
            }),
          ),
        })),
      })),
      returns: exReturns.map((r) => ({
        id: (r as any).id,
        displayId: (r as any).displayId,
        status: (r as any).status,
      })),
      exchangeDelivered,
      returnArrived,
      canConfirmReturned: blockReason === null,
      blockReason,
    };
  }

  async findById(id: string) {
    const exchange = await this.prisma.order.findFirst({
      where: { id },
      include: {
        status: true,
        exchangeOfOrder: {
          select: {
            id: true,
            displayId: true,
            status: { select: { name: true } },
          },
        },
        payments: true,
        refunds: true,
        items: {
          include: {
            product: {
              select: { id: true, name: true, sku: true, images: true },
            },
            variant: { select: { id: true, sku: true } },
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    if (!exchange || exchange.trashedAt)
      throw new NotFoundException('Exchange order not found');
    return exchange;
  }

  /**
   * Create the exchange + settle it, atomically.
   *
   * Task 4 (Fix 8): FULL vs PARTIAL.
   * - FULL (default): the whole original comes back — the Return(EXCHANGE)
   *   record carries the full order snapshot.
   * - PARTIAL: `returningItems` (staff-picked) become the Return(EXCHANGE)
   *   items. Exchange order + Return are created in ONE transaction (TWO
   *   records at once, exactly ONE new Order — no phantom Orders, ever).
   */
  async createFromOrder(
    originalOrderId: string,
    dto: CreateExchangeOrderDto,
    actor: ExchangeActor,
  ) {
    const mode = dto.mode ?? 'FULL';
    if (mode !== 'FULL' && mode !== 'PARTIAL') {
      throw new BadRequestException(`Invalid exchange mode: ${dto.mode}`);
    }
    const original = await this.prisma.order.findFirst({
      where: { id: originalOrderId },
      include: {
        status: true,
        items: {
          select: {
            productId: true,
            variantId: true,
            quantity: true,
            isManual: true,
            manualName: true,
          },
        },
      },
    });
    if (!original || original.trashedAt) {
      throw new NotFoundException('Order not found');
    }
    if (original.kind !== 'SALE') {
      throw new BadRequestException(
        'An exchange can only be created from a sale order.',
      );
    }
    const originalStatus = (original as any)?.status?.name as
      string | undefined;
    if (
      !EXCHANGE_ALLOWED_ORIGINAL_STATUSES.includes(originalStatus as string)
    ) {
      throw new BadRequestException(
        'An exchange can only be created from an order in Shipping, Delivered, ' +
          `Partial or Return Pending status (current: ${originalStatus ?? 'unknown'}).`,
      );
    }
    if (dto.items.length === 0) {
      throw new BadRequestException(
        'Select at least one product for the exchange.',
      );
    }

    // ---- Returning leg (Task 4 Fix 8) ------------------------------------
    // Resolved BEFORE the transaction so a bad pick fails fast with a clean
    // message and creates nothing.
    let returningItems: ReturnItemInput[];
    if (mode === 'PARTIAL') {
      if (!dto.returningItems || dto.returningItems.length === 0) {
        throw new BadRequestException(
          'Select at least one returning item for a partial exchange.',
        );
      }
      // Workstream C (decision 6): manual lines are non-exchangeable —
      // refused on the raw request before shape validation (a manual line
      // has no productId to key on). The FULL path needs no check: the
      // order snapshot it builds skips product-less lines by construction,
      // and ReturnsService.create re-runs the gate for the EXCHANGE leg.
      assertNoManualLines(
        ((original as any).items ?? []) as any[],
        dto.returningItems as any[],
      );
      returningItems = this.returns.validateItemsInput(dto.returningItems);
      const inOriginal = new Set(
        ((original as any).items ?? [])
          .filter((i: any) => i.productId)
          .map((i: any) => `${i.productId}::${i.variantId ?? ''}`),
      );
      // Ordered quantities per line, so a returning line can never exceed
      // what the original ordered (direct-POST qty inflation guard).
      const orderedQtyByKey = new Map<string, number>();
      for (const i of (original as any).items ?? []) {
        if (!i?.productId) continue;
        const key = `${i.productId}::${i.variantId ?? ''}`;
        orderedQtyByKey.set(
          key,
          (orderedQtyByKey.get(key) ?? 0) + Number(i.quantity ?? 0),
        );
      }
      if (inOriginal.size > 0) {
        for (const line of returningItems) {
          if (!inOriginal.has(`${line.productId}::${line.variantId ?? ''}`)) {
            throw new BadRequestException(
              'A returning item is not part of the original order.',
            );
          }
          const ordered = orderedQtyByKey.get(
            `${line.productId}::${line.variantId ?? ''}`,
          );
          if (ordered !== undefined && line.quantity > ordered) {
            throw new BadRequestException(
              `Returning quantity (${line.quantity}) exceeds the ordered quantity (${ordered}).`,
            );
          }
        }
      }
    } else {
      returningItems = await this.returns.orderItemsSnapshot(original.id);
    }

    // Resolve products + availability BEFORE the transaction so a stock
    // problem fails fast with a clean message.
    const productIds = [...new Set(dto.items.map((i) => i.productId))];
    const variantIds = [
      ...new Set(dto.items.map((i) => i.variantId).filter(Boolean)),
    ] as string[];

    // Variants are a relation ON Product, not a top-level model, so they are read
    // through their products rather than queried separately.
    type ProductRow = {
      id: string;
      name: string;
      manageStock: boolean;
      reservedStock: number;
      availabilityMode: string;
      managedStockQuantity: number;
      variants: {
        id: string;
        managedStockQuantity: number;
        reservedStock: number;
      }[];
    };

    const products = (await this.prisma.product.findMany({
      where: { id: { in: productIds } },
      select: {
        id: true,
        name: true,
        manageStock: true,
        reservedStock: true,
        availabilityMode: true,
        managedStockQuantity: true,
        variants: {
          where: { id: { in: variantIds } },
          select: { id: true, managedStockQuantity: true, reservedStock: true },
        },
      },
    })) as ProductRow[];

    const productById = new Map(products.map((p) => [p.id, p]));
    const variantById = new Map(
      products.flatMap((p) => p.variants).map((v) => [v.id, v] as const),
    );

    for (const line of dto.items) {
      const product = productById.get(line.productId);
      if (!product) {
        throw new BadRequestException('A selected product no longer exists.');
      }
      // The variant must exist AND belong to the line's product, otherwise the
      // order would record a variant of a different product.
      const variant = line.variantId
        ? variantById.get(line.variantId)
        : undefined;
      if (line.variantId && !variant) {
        throw new BadRequestException(
          `A selected variant of "${product.name}" no longer exists.`,
        );
      }
      if (product.availabilityMode === 'ALWAYS_OUT_OF_STOCK') {
        throw new BadRequestException(
          `Product "${product.name}" is out of stock and cannot be ordered.`,
        );
      }
      // Managed-stock availability gate, mirroring feed._availableStock.
      const managed = variant ?? product;
      const qty = Number(managed.managedStockQuantity ?? 0);
      const reserved = Number(managed.reservedStock ?? 0);
      if (
        product.availabilityMode === 'MANAGED_STOCK' &&
        product.manageStock &&
        qty - reserved < line.quantity
      ) {
        throw new BadRequestException(
          `Only ${qty - reserved} unit(s) of "${product.name}" are in stock (requested ${line.quantity}).`,
        );
      }
    }

    // ---- Fresh pricing for the exchange (§2) -----------------------------
    const shipping = dto.shippingCharge ?? 0;
    const discount = dto.discount ?? 0;
    const discountType = dto.discountType ?? 'flat';
    const { subtotal, total } = this.ordersService.recalculate(
      dto.items.map((i) => ({ price: i.price, quantity: i.quantity })),
      shipping,
      discount,
      discountType,
    );
    if (discountType === 'flat' && discount > subtotal) {
      throw new BadRequestException(
        `Discount (${discount}) cannot exceed the order amount (${subtotal.toFixed(2)}).`,
      );
    }

    const displayId = await this.deriveExchangeDisplayId();
    const now = new Date().toISOString();

    // Hardening (4): the dialog confirms what the customer paid. Recorded Σ
    // PAID stays the default; a differing confirmed figure needs a reason
    // (fail-closed — silent money adjustments are never allowed).
    const recordedAgg = await this.prisma.payment.aggregate({
      where: { orderId: original.id, status: 'PAID' },
      _sum: { amount: true },
    });
    const recordedPaid = Number(recordedAgg._sum.amount || 0);
    const paidConfirmed = dto.paidConfirmed ?? null;
    if (
      paidConfirmed !== null &&
      Math.abs(paidConfirmed - recordedPaid) > 0.005
    ) {
      const reason = (dto.paidAdjustmentReason ?? '').trim();
      if (!reason) {
        throw new BadRequestException(
          `paidConfirmed (${paidConfirmed}) differs from recorded payments (${recordedPaid}) — ` +
            `provide paidAdjustmentReason explaining the difference.`,
        );
      }
    }
    const paidAdjustmentReason =
      paidConfirmed !== null && Math.abs(paidConfirmed - recordedPaid) > 0.005
        ? (dto.paidAdjustmentReason ?? '').trim() || null
        : null;

    try {
      // Packet28-B ('exchange.create', flag-off): whole settlement
      // tx in one withTenant money tx. Pre-tx logic above and
      // post-commit legs below are shared on both paths.
      const drizzleCreate = selectExchangeCreate(this.flags, this.drizzleCreate);
      if (drizzleCreate) {
        const outcome = await drizzleCreate.repository.createExchange(
          drizzleCreate.tenantId,
          {
            original: {
              id: original.id,
              displayId: original.displayId,
              statusName: original.status.name,
              customerId: original.customerId,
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
              shippingAddress: original.shippingAddress,
            },
            mode,
            displayId,
            items: dto.items.map((i) => ({
              productId: i.productId,
              variantId: i.variantId ?? null,
              quantity: i.quantity,
              price: i.price,
            })),
            shipping,
            discount,
            discountType,
            subtotal,
            total,
            paymentOptionType: dto.paymentOptionType ?? 'CASH_ON_DELIVERY',
            customerNotes: dto.customerNotes ?? null,
            officeNotes: dto.officeNotes ?? null,
            actor,
            nowIso: now,
            paidConfirmed,
            paidAdjustmentReason,
            returningItems: returningItems as unknown[],
            returnReason: dto.returnReason ?? null,
            resolveStockDecision: (m, op, im, sync) =>
              this.ordersService.resolveStockDecision(m, op, im, sync),
          },
        );
        this.emitStatusChanged(outcome.exchangeId, outcome.exchangeDisplayId, 'Confirmed');
        this.emitStatusChanged(original.id, original.displayId, 'Return Pending');
        this.invalidateAnalytics();
        return {
          exchange: await this.findById(outcome.exchangeId),
          settlement: outcome.settlement,
          mode,
          returnRecord: outcome.returnRecord,
        };
      }
      const result = await this.prisma.$transaction(async (tx) => {
        // Money-integrity atomic guard: lock the ORIGINAL order row for
        // the whole transaction. Concurrent exchanges against the same
        // original (double-submit, two staff) serialise here — the second
        // only reads sibling credit / refunds AFTER the first commits, so
        // the same paid taka can never be credited twice. Payment writes
        // take the same row lock (payments.service), so the recorded-paid
        // re-read below is stable too.
        if (typeof tx.$queryRawUnsafe === 'function') {
          await tx.$queryRawUnsafe(
            'SELECT id FROM "Order" WHERE id = $1 FOR UPDATE',
            original.id,
          );
        }
        const freshAgg = await tx.payment.aggregate({
          where: { orderId: original.id, status: 'PAID' },
          _sum: { amount: true },
        });
        const freshRecordedPaid = Number(freshAgg._sum.amount || 0);
        if (
          paidConfirmed !== null &&
          Math.abs(paidConfirmed - freshRecordedPaid) > 0.005 &&
          !paidAdjustmentReason
        ) {
          throw new BadRequestException(
            `paidConfirmed (${paidConfirmed}) differs from recorded payments (${freshRecordedPaid}) — ` +
              `provide paidAdjustmentReason explaining the difference.`,
          );
        }
        const freshPaid = {
          effectivePaid: paidConfirmed ?? freshRecordedPaid,
          recordedPaid: freshRecordedPaid,
          paidConfirmed,
          paidAdjustmentReason,
        };
        const confirmed = await tx.orderStatus.findFirst({
          where: { name: 'Confirmed' },
        });
        const returnPending = await tx.orderStatus.findFirst({
          where: { name: 'Return Pending' },
        });
        if (!confirmed || !returnPending) {
          throw new Error('Order status configuration is incomplete');
        }

        const created = await tx.order.create({
          data: {
            displayId,
            kind: 'EXCHANGE',
            exchangeOfOrderId: original.id,
            exchangeScope: mode,
            statusId: confirmed.id,
            source: 'MANUAL',
            subtotal,
            shippingCharge: shipping,
            discount,
            discountType,
            total,
            paymentOptionType: dto.paymentOptionType ?? 'CASH_ON_DELIVERY',
            paymentStatus: 'UNPAID',
            // Customer + shipping snapshot copied from the original (§2) —
            // identity only, never the original's money.
            customerId: original.customerId,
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
            customerNotes: dto.customerNotes ?? null,
            officeNotes: dto.officeNotes ?? null,
            timeline: [
              {
                status: 'Confirmed',
                oldStatus: null,
                timestamp: now,
                note: `Exchange Order created from ${original.displayId}.`,
                performedBy: actor.email,
              },
            ] as any,
          },
        });

        for (const line of dto.items) {
          await tx.orderItem.create({
            data: {
              orderId: created.id,
              productId: line.productId,
              variantId: line.variantId ?? null,
              quantity: line.quantity,
              price: line.price,
              managedStockReserved: false,
              managedStockDeducted: false,
            },
          });
        }

        // ---- Reserve stock exactly like a normal new order (§6) -----------
        // The exchange is a real sale, so it must hold stock from the moment it
        // exists. This goes through the SAME StockRouterService path the order
        // lifecycle uses, so managed and physical inventory behave identically
        // to any other new order. The RTN path deliberately does NOT do this.
        for (const line of dto.items) {
          const item = await tx.orderItem.findFirst({
            where: { orderId: created.id, productId: line.productId },
            select: { id: true },
          });
          await this.ordersService.applyStockForLine(
            'reserve',
            line.productId,
            line.variantId ?? null,
            line.quantity,
            displayId,
            tx,
            {
              orderId: created.id,
              orderItemId: item?.id,
              performedBy: actor.email,
            },
          );
        }

        // ---- Confirm-time allocation parity --------------------------------
        // The exchange order is created directly in the Confirmed status, so
        // the transition hook a normal order passes through never fires for
        // it. Run the same verification/allocation pass now: for a
        // MANAGED_STOCK replacement under inventory management this is what
        // creates the physical allocation that delivery-time deduction later
        // consumes (its managed leg no-ops — the reserve above already set
        // managedStockReserved on every line).
        await this.ordersService.verifyStockForOrder(created.id, tx);

        // ---- Retro-link a courier-first exchange consignment -------------
        // When the courier-side exchange was booked BEFORE this exchange
        // existed here (e.g. a Pathao panel exchange under the original's
        // invoice), its consignment is waiting as an UNMATCHED dispatch.
        // Attach it to this exchange now (owner design, 2026-11-01).
        await this.linkUnmatchedDispatches(tx, original, created.id);

        // ---- Settlement against the original's ACTUAL payments (§4) ------
        const settlement = await this.settle(
          tx,
          original,
          total,
          created.id,
          actor,
          now,
          freshPaid,
        );

        // ---- Transfer-linked payment rows (hardening 4) --------------------
        // The reallocation is recorded transparently: ONE PAID row on the
        // EXCHANGE (gateway 'exchange_transfer', sourceOrderId = original,
        // sourcePaymentId = largest PAID row of the original (null when none),
        // appliedCreditAmount NULL). D-C actuals-only ledger: coverage comes
        // from `amount` alone — mirroring the customer_credit row convention —
        // so the same taka is never double-counted, and due(exchange) =
        // total − ΣPAID(exchange) holds for every reader. The ORIGINAL's rows
        // are never touched (its financials are append-only history).
        if (settlement.creditApplied > 0) {
          let transferSourcePaymentId: string | null = null;
          try {
            const largest = await tx.payment.findFirst({
              where: { orderId: original.id, status: 'PAID' },
              orderBy: { amount: 'desc' },
            });
            transferSourcePaymentId = (largest as any)?.id ?? null;
          } catch {
            transferSourcePaymentId = null;
          }
          await tx.payment.create({
            data: {
              orderId: created.id,
              gatewayCode: 'exchange_transfer',
              account: 'exchange_transfer',
              amount: settlement.creditApplied,
              appliedCreditAmount: null,
              status: 'PAID',
              sourceOrderId: original.id,
              sourcePaymentId: transferSourcePaymentId,
              recordedBy: `staff:${actor.userId}`,
              submittedBy: `staff:${actor.userId}`,
              verifiedBy: actor.userId,
              verifiedAt: new Date(now),
              recordedAt: new Date(now),
              notes:
                `Credit transferred from ${original.displayId} ` +
                `(recorded paid ${settlement.recordedPaid}` +
                (paidConfirmed !== null ? `, confirmed ${paidConfirmed}` : '') +
                `, applied ${settlement.creditApplied})` +
                (paidAdjustmentReason ? ` — ${paidAdjustmentReason}` : ''),
            },
          });
        }

        // ---- Return(EXCHANGE) leg (Task 4 Fix 8) --------------------------
        // The return leg is a Return RECORD, never a phantom Order. Created in
        // the SAME transaction as the exchange order (TWO records at once).
        // Stock is NOT restored here — only on return receipt (markReceived /
        // reconcile), exactly like every other Return.
        const returnRecord = await this.returns.create(
          {
            orderId: original.id,
            type: 'EXCHANGE',
            source: 'EXCHANGE',
            items: returningItems,
            reason: dto.returnReason ?? `Exchange ${displayId} return leg`,
            exchangeOrderId: created.id,
          },
          actor.email,
          tx,
        );

        // ---- Original → Return Pending (§5) -------------------------------
        // Even when it was already Delivered: the goods are coming back, and
        // the return leg must be receivable. Stock is NOT restored here —
        // only when the return is physically received (§7).
        await tx.order.update({
          where: { id: original.id },
          data: { statusId: returnPending.id },
        });
        await appendOrderTimeline(tx, original.id, [
          {
            status: 'Return Pending',
            oldStatus: original.status.name,
            timestamp: now,
            note: `Exchange Order ${displayId} created — original goods are being returned. Stock restores on return receipt.`,
            performedBy: actor.email,
          },
        ]);

        return { exchange: created, settlement, returnRecord };
      });

      this.emitStatusChanged(
        result.exchange.id,
        result.exchange.displayId,
        'Confirmed',
      );
      this.emitStatusChanged(original.id, original.displayId, 'Return Pending');
      this.invalidateAnalytics();

      return {
        exchange: await this.findById(result.exchange.id),
        settlement: result.settlement,
        mode,
        returnRecord: result.returnRecord,
      };
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException(
          'Could not allocate a unique exchange order number. Please retry.',
        );
      }
      throw err;
    }
  }

  /**
   * Settlement (§4). Consumes the original's PAID amount at most once across
   * all exchanges: every prior exchange that already spent credit reduces what
   * is still available.
   */
  /**
   * Attach UNMATCHED courier dispatches that belong to this exchange
   * (owner design, 2026-11-01). A row qualifies when its recorded invoice
   * matches the ORIGINAL's displayId (cut-tolerant compare) AND the
   * original already has its own dispatch with that courier — otherwise
   * the stray row is the original's own panel booking and must stay
   * available for assignment to the original, not this exchange. At most
   * one row per courier is attached here; further rows stay unmatched for
   * staff assignment or the next exchange.
   */
  private async linkUnmatchedDispatches(
    tx: Prisma.TransactionClient,
    original: { id: string; displayId: string },
    exchangeOrderId: string,
  ): Promise<void> {
    if (typeof tx.dispatch?.findMany !== 'function') return;
    const unmatched = await tx.dispatch.findMany({
      where: { orderId: null, courierInvoiceRef: { not: null } },
      select: { id: true, courier: true, courierInvoiceRef: true },
      orderBy: { createdAt: 'asc' },
    });
    if (unmatched.length === 0) return;
    const target = normalizeInvoiceForCompare(original.displayId);
    const attachedCouriers = new Set<string>();
    for (const row of unmatched) {
      if (attachedCouriers.has(row.courier)) continue;
      if (
        !row.courierInvoiceRef ||
        normalizeInvoiceForCompare(row.courierInvoiceRef) !== target
      ) {
        continue;
      }
      const originalHasOwn = await tx.dispatch.count({
        where: {
          orderId: original.id,
          courier: row.courier,
          consignmentId: { not: null },
        },
      });
      if (originalHasOwn === 0) continue;
      await tx.dispatch.update({
        where: { id: row.id },
        data: { orderId: exchangeOrderId },
      });
      attachedCouriers.add(row.courier);
    }
  }

  private async settle(
    tx: Prisma.TransactionClient,
    original: { id: string; displayId: string },
    exchangeTotal: number,
    exchangeId: string,
    actor: ExchangeActor,
    now: string,
    paid: {
      effectivePaid: number;
      recordedPaid: number;
      paidConfirmed: number | null;
      paidAdjustmentReason: string | null;
    },
  ): Promise<ExchangeSettlement> {
    const originalPaid = paid.effectivePaid;

    // Credit already consumed by SIBLING exchanges of this same original.
    const priorAgg = await tx.order.aggregate({
      where: {
        exchangeOfOrderId: original.id,
        exchangedCreditAmount: { not: null },
      },
      _sum: { exchangedCreditAmount: true },
    });
    const priorCredit = Number(priorAgg._sum.exchangedCreditAmount || 0);

    // Money conservation: unused credit already REFUNDED by a sibling
    // exchange is consumed too. Counting only exchangedCreditAmount let
    // a second exchange re-spend money the first had already refunded
    // (paid 1000 -> credit 600 + refund 400, then available read 400
    // again). Rejected refunds never paid out, so they do not consume.
    let priorRefunded = 0;
    if (typeof (tx as any)?.refund?.aggregate === 'function') {
      const refundAgg = await tx.refund.aggregate({
        where: {
          orderId: original.id,
          exchangeOrderId: { not: null },
          status: { in: ['pending', 'approved', 'completed'] },
        },
        _sum: { amount: true },
      });
      priorRefunded = Number(refundAgg._sum.amount || 0);
    }

    const available = Math.max(0, originalPaid - priorCredit - priorRefunded);
    const creditApplied = Math.min(available, exchangeTotal);

    // MED transfer-leg cap: creditApplied must never exceed the RECORDED Σ
    // PAID unless an adjustment reason justifies the inflated effectivePaid
    // (fail-closed — silent money creation is never allowed).
    if (
      !paid.paidAdjustmentReason &&
      priorCredit + priorRefunded + creditApplied > paid.recordedPaid + 0.005
    ) {
      throw new BadRequestException(
        `Exchange credit (${creditApplied}) exceeds recorded payments (${paid.recordedPaid}) — ` +
          `provide paidAdjustmentReason explaining the difference.`,
      );
    }

    // Requirements §4, read literally:
    //   exchange > paid  → the DIFFERENCE is Due for collection
    //   exchange = paid  → fully settled, nothing moves
    //   exchange < paid  → the DIFFERENCE is Refund Due
    //
    // The refund case is driven by UNUSED CREDIT, not by a negative delta of
    // (exchange − paid): once credit is capped at the bill, `exchange − credit`
    // is always 0 or negative-by-shortfall and can never express "the customer
    // overpaid". Refunding `available − creditApplied` is the same number and
    // is correct in both the single-exchange and sibling cases.
    const shortfall = round2(exchangeTotal - creditApplied);
    const unusedCredit = round2(available - creditApplied);

    let status: SettlementStatus;
    let delta: number;
    if (shortfall > 0.005) {
      status = 'SETTLED_DUE';
      delta = shortfall;
    } else if (unusedCredit > 0.005) {
      status = 'SETTLED_REFUND';
      delta = unusedCredit;
    } else {
      status = 'SETTLED_EXACT';
      delta = 0;
    }

    let refundId: string | null = null;
    if (status === 'SETTLED_REFUND') {
      // Money comes back from the ORIGINAL (it is the original's collection
      // being returned), linked to this exchange and to the exact payment.
      // Hardening (4): sourcePaymentId names the largest PAID row the money
      // came back from (best-effort, null when the original has no payments)
      // so the refund reconciles against the exact collection.
      let sourcePaymentId: string | null = null;
      try {
        const largest = await tx.payment.findFirst({
          where: { orderId: original.id, status: 'PAID' },
          orderBy: { amount: 'desc' },
        });
        sourcePaymentId = (largest as any)?.id ?? null;
      } catch {
        sourcePaymentId = null;
      }
      const refund = await tx.refund.create({
        data: {
          orderId: original.id,
          amount: unusedCredit,
          reason: `Exchange ${exchangeId} unused credit refund`,
          status: 'pending',
          exchangeOrderId: exchangeId,
          sourcePaymentId,
          notes: `Settlement refund for exchange against ${original.displayId}.`,
        },
      });
      refundId = refund.id;
    }

    await tx.order.update({
      where: { id: exchangeId },
      data: {
        exchangedCreditAmount: creditApplied,
        settlementStatus: status,
        settlementDelta: delta,
        // EXACT is fully settled on creation. DUE is settled once the
        // difference is collected; REFUND once the refund completes.
        settlementSettledAt: status === 'SETTLED_EXACT' ? new Date(now) : null,
      },
    });

    await appendOrderTimeline(tx, exchangeId, [
      {
        type: 'settlement',
        visibility: 'private',
        timestamp: now,
        note:
          `Settlement vs ${original.displayId}: paid ৳${originalPaid} ` +
          `(recorded ৳${paid.recordedPaid}` +
          (paid.paidConfirmed !== null
            ? `, confirmed ৳${paid.paidConfirmed}${paid.paidAdjustmentReason ? ` — ${paid.paidAdjustmentReason}` : ''}`
            : '') +
          `), credit available ৳${available}, ` +
          `applied ৳${creditApplied}, exchange total ৳${exchangeTotal}, ` +
          (status === 'SETTLED_DUE'
            ? `collect ৳${delta.toFixed(2)}.`
            : status === 'SETTLED_REFUND'
              ? `refund ৳${delta.toFixed(2)} of unused credit.`
              : 'fully settled, nothing to collect or refund.'),
        performedBy: actor.email,
      },
    ]);

    return {
      originalPaid,
      recordedPaid: paid.recordedPaid,
      paidConfirmed: paid.paidConfirmed,
      paidAdjustmentReason: paid.paidAdjustmentReason,
      availableCredit: available,
      exchangeTotal,
      creditApplied,
      delta,
      status,
      refundId,
    };
  }

  /**
   * Remaining PAID credit on an original, i.e. total paid minus what sibling
   * exchanges have already consumed.
   */
  private async availableCredit(orderId: string): Promise<number> {
    const [paid, prior, refunded] = await Promise.all([
      this.prisma.payment.aggregate({
        where: { orderId, status: 'PAID' },
        _sum: { amount: true },
      }),
      this.prisma.order.aggregate({
        where: {
          exchangeOfOrderId: orderId,
          exchangedCreditAmount: { not: null },
        },
        _sum: { exchangedCreditAmount: true },
      }),
      // Sibling-exchange refunds already returned the unused credit —
      // it is not available a second time (see settle()).
      typeof (this.prisma as any)?.refund?.aggregate === 'function'
        ? this.prisma.refund.aggregate({
            where: {
              orderId,
              exchangeOrderId: { not: null },
              status: { in: ['pending', 'approved', 'completed'] },
            },
            _sum: { amount: true },
          })
        : Promise.resolve({ _sum: { amount: 0 } }),
    ]);
    return Math.max(
      0,
      Number(paid._sum.amount || 0) -
        Number(prior._sum.exchangedCreditAmount || 0) -
        Number((refunded as any)._sum.amount || 0),
    );
  }

  /**
   * Ex-YYMMDD-NNNN from the 'Ex' family of OrderCounter (one sequence per
   * (date, family) — dashboard-counts audit 2026-11-13 §1c/§6 P1.4), so
   * exchange numbers stay unique without consuming order numbers.
   * Sheet Rule 20 is literal: the exchange displayId is `Ex-XXXX`, NOT
   * `ORD-XXXX` (and not `EX-` — conformance 2026-10-23).
   */
  private async deriveExchangeDisplayId(): Promise<string> {
    const { year, month, day } = dhakaDateParts();
    const yy = String(year).slice(2);
    const mm = String(month).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    const dateStr = `${yy}${mm}${dd}`;
    const prefix = `Ex-${dateStr}`;

    // Packet23-D ('exchange.display-id', flag-off): counter mint
    // only; settlement + stock legs stay Prisma pinned.
    const drizzle = selectExchangeDisplayId(this.flags, this.drizzleReads);
    if (drizzle) {
      return drizzle.repository.mintExchangeDisplayId(
        drizzle.tenantId,
        dateStr,
      );
    }
    return this.prisma.$transaction(async (tx) => {
      const counter = await tx.orderCounter.upsert({
        where: {
          tenantId_date_family: tenantCompound({ date: dateStr, family: 'Ex' }),
        },
        create: { date: dateStr, family: 'Ex', seq: 1 },
        update: { seq: { increment: 1 } },
      });
      return `${prefix}-${String(counter.seq).padStart(4, '0')}`;
    });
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
      /* cache failure must never break the exchange flow */
    }
  }
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}
