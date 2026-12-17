import { BadRequestException, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  addMoney,
  divMoney,
  money,
  moneyToString,
  mulMoney,
  roundMoney,
  subMoney,
  type MoneyValue,
} from '../common/finance/money';
import { dhakaDateParts } from '../common/utils/dhaka-time';
import { normalizePhone } from '../common/utils/phone-utils';
import { resolveDivision } from '../delivery-areas/data/district-division';
import { buildOrderAttributionSnapshot } from './order-attribution-snapshot';
import { recognitionPatchFromTimeline } from './recognition-dates';
import { resolveWebAttribution } from './web-attribution';
import { resolveChannels } from './channels/channel-resolver';
import { transitionActorTypeFor } from './order-status-transition.writer';
import type { CreateOrderDto } from './dto/order.dto';
import type { CustomizationSnapshot } from '../customization/customization.types';
import type {
  EvaluateCartExactResult,
  EvaluateCartInput,
  EvaluateCartOptions,
  EvaluateTx,
} from '../discounts/discounts-evaluate-drizzle.repository';
import { syncCustomerAddressesFromOrderInTx } from '../customers/customers-drizzle.repository';
import {
  captureTrackingInTx,
  type TrackingCaptureInput,
} from '../tracking/tracking-capture-drizzle.repository';
import {
  findConfiguredGatewayInTx,
  requireConfiguredGatewayInTx,
  resolvePaymentAccountIdInTx,
} from '../payments/payment-account-drizzle';
import {
  hasExistingPhysicalReservationInTx,
  isInventoryManagementEnabledInTx,
  physicalAvailabilityByWarehouseInTx,
} from '../stock/stock-read-drizzle';
import {
  operateManagedInTx,
  reserveAllocatedInTx,
} from '../stock/stock-write-drizzle.repository';
import type { StockEngineDecision } from '../stock/stock-router.service';

/**
 * Packet26-D — orders.create OWNING closure, dual-path flag OFF
 * ('orders.create', granular key, requires discounts.evaluate +
 * tracking.capture). The whole create tx (packet25-D census legs
 * 1-29) runs in ONE withTenant money tx; OrdersService.create()
 * keeps ALL pre-tx logic (initial status, blocked checks,
 * findOrCreateCustomer / customerProfile / linkPhones autocommit
 * writes, canonical channel, tracking precompute packet26-B) and
 * ALL post-tx legs (security/marketing/events/journal/referral)
 * shared on both paths. Selection happens only at the
 * $transaction boundary; flag OFF = Prisma path byte-identical.
 *
 * Leaves joined on THIS tx, never split across pools:
 *  - discounts evaluateForCartDrizzle (packet25-A/26-A exact
 *    STRING amounts; entitlement gate stays in DiscountsService,
 *    bound by the service as a dep);
 *  - customer address syncCustomerAddressesFromOrderInTx
 *    (packet25-B, no key of its own);
 *  - tracking captureTrackingInTx (packet25-C) fed by the
 *    packet26-B precomputed eligibility/config/ctx bundle via
 *    service-bound capture-input builders (payload building is
 *    pure given the bundle; no outside-the-tx reads mid-tx);
 *  - gateway/account leaves (packet26-C payment-account-drizzle)
 *    and stock-read leaves (packet26-C stock-read-drizzle);
 *  - stock operateManagedInTx / reserveAllocatedInTx (packet23).
 * Customization resolution + StockRouter.resolve are pure and
 * bound by the service as deps (POS resolveStock precedent).
 *
 * Money (DEC-13/#32, packet25-D §5): DB Decimals ::text exact,
 * settings strings exact, district-map JSON numbers / DTO numbers
 * / customization amounts via String(n) with non-finite rejection
 * (exactness bounded by the JSON float already lost, pinned).
 * Arithmetic unrounded (bignumber; division divMoney 20-sig-digit
 * pin); roundMoney HALF_UP 2dp ONCE per persisted Decimal(10,2)
 * field (POS precedent — stored components can differ from the
 * stored total by 0.01, golden-pinned). Percent `discount` stores
 * the percent rounded once; monetary derives from the unrounded
 * percent. Coupon percentageCap monetary = min(base*pct/100, cap)
 * exact; stored percent keeps the Prisma formula
 * min(rawValue, cap/base*100) via divMoney (shape parity).
 * autoDiscountBreakdown JSON amounts are numbers of the rounded
 * exact values (consumers read numbers today, pinned).
 *
 * Pinned divergences / hardenings vs the Prisma tx:
 *  - coupon lock + every query/update carries tenant_id = $1
 *    (Prisma coupon lock gained the predicate 2026-12-17 too;
 *    the rest relied on RLS alone);
 *  - client-generated item UUIDs: item<->dto mapping exact,
 *    fixing the created.items.find duplicate-line ambiguity;
 *  - combo-component variant counters batch-prefetched (=ANY)
 *    instead of the per-component findFirst N+1;
 *  - catch-and-continue legs use SAVEPOINTs (packet25-D §3):
 *    allowStockShortfall reserve legs (JS-thrown shortfall keeps
 *    partial rows exactly as Prisma; a PG error rolls back to
 *    the savepoint instead of poisoning the ingest tx) and
 *    OrderPlaced capture (failure commits the order — the
 *    isolation the Prisma comment promises but a PG error inside
 *    its tx breaks). Instant Purchase gets NO savepoint: failure
 *    rolls back everything (today's contract);
 *  - best-effort reads (shipping_mode / zones / warehouse) fail
 *    loud instead of catch->null/[] (design §3.3 recommendation:
 *    a missing table/column is a deploy bug, not runtime data);
 *  - combo physical leg reads inventory_enabled IN-tx (Prisma
 *    read it outside the tx on a second pool);
 *  - physicalInventory first-row warehouse pick is ORDER BY id
 *    (Prisma findFirst order was unspecified);
 *  - 23505/23503 map to P2002/P2003-shaped errors (external
 *    ingest same-idempotencyKey race keeps today's caller-visible
 *    P2002; no replay dedupe invented — design §6);
 *  - DB-clock timestamps (now() AT TIME ZONE 'UTC').
 * Preserved quirks: no native idempotency dedupe (double-submit
 * = two orders), mint-after-validation counter (rollback
 * un-burns), always-eligible tracking gate (packet26-B), BR-24
 * external tracking skip, lead SUPERSEDE-then-CONVERTED order,
 * pre-tx autocommit customer writes survive a tx rollback.
 * Lock order preserved: discount rules -> coupon row ->
 * orderCounter -> order/items -> payment/coupon-usage/discount
 * apps -> stock rows -> customerProfile/address -> tracking.
 */

type Row = Record<string, unknown>;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };
type Kind = 'v' | 'd' | 'D' | 't' | 'T' | 'j' | 'e';
type Col = readonly [field: string, column: string, kind: Kind];

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;
const logger = new Logger('OrdersCreateDrizzleRepository');

function colsSql(alias: string, spec: readonly Col[], prefix = ''): string {
  return spec
    .map(([field, column, kind]) => {
      const col = `${alias}."${column}"`;
      const as = `"${prefix}${field}"`;
      if (kind === 'd' || kind === 'D' || kind === 'e')
        return `${col}::text AS ${as}`;
      if (kind === 't' || kind === 'T')
        return `(${col} AT TIME ZONE 'UTC') AS ${as}`;
      return `${col} AS ${as}`;
    })
    .join(', ');
}

function mapRow(row: Row, spec: readonly Col[], prefix = ''): Row {
  const out: Row = {};
  for (const [field, , kind] of spec) {
    const v = row[`${prefix}${field}`];
    if (kind === 'd') out[field] = new Prisma.Decimal(v as string);
    else if (kind === 'D')
      out[field] = v == null ? null : new Prisma.Decimal(v as string);
    else if (kind === 't')
      out[field] = v instanceof Date ? v : new Date(v as string);
    else if (kind === 'T')
      out[field] =
        v == null ? null : v instanceof Date ? v : new Date(v as string);
    else out[field] = v ?? null;
  }
  return out;
}

// Scalar specs mirror the Prisma models (orders-drizzle pattern).
const ORDER: Col[] = [
  ['tenantId', 'tenant_id', 'v'], ['id', 'id', 'v'],
  ['displayId', 'displayId', 'v'], ['kind', 'kind', 'e'],
  ['returnOfOrderId', 'returnOfOrderId', 'v'],
  ['exchangeOfOrderId', 'exchangeOfOrderId', 'v'],
  ['exchangeScope', 'exchangeScope', 'v'], ['returnedAt', 'returnedAt', 'T'],
  ['firstDeliveredAt', 'firstDeliveredAt', 'T'],
  ['revenueDate', 'revenueDate', 'T'],
  ['revenueDateSource', 'revenueDateSource', 'v'],
  ['stockRestored', 'stockRestored', 'v'], ['customerId', 'customerId', 'v'],
  ['statusId', 'statusId', 'v'], ['subtotal', 'subtotal', 'd'],
  ['shippingCharge', 'shippingCharge', 'd'], ['discount', 'discount', 'd'],
  ['discountType', 'discountType', 'v'], ['autoDiscount', 'autoDiscount', 'd'],
  ['autoDiscountBreakdown', 'autoDiscountBreakdown', 'j'],
  ['total', 'total', 'd'], ['shippingAddress', 'shippingAddress', 'j'],
  ['billingAddress', 'billingAddress', 'j'],
  ['customerNotes', 'customerNotes', 'v'], ['officeNotes', 'officeNotes', 'v'],
  ['courierService', 'courierService', 'e'],
  ['courierConsignmentId', 'courierConsignmentId', 'v'],
  ['courierTrackingCode', 'courierTrackingCode', 'v'],
  ['courierStatus', 'courierStatus', 'v'],
  ['assignedToId', 'assignedToId', 'v'], ['assignedAt', 'assignedAt', 'T'],
  ['timeline', 'timeline', 'j'], ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'], ['guestName', 'guestName', 'v'],
  ['guestPhone', 'guestPhone', 'v'], ['secondaryPhone', 'secondaryPhone', 'v'],
  ['customerEmail', 'customerEmail', 'v'],
  ['customerPhone', 'customerPhone', 'v'],
  ['customerFirstName', 'customerFirstName', 'v'],
  ['customerLastName', 'customerLastName', 'v'],
  ['customerCity', 'customerCity', 'v'],
  ['customerState', 'customerState', 'v'], ['customerZip', 'customerZip', 'v'],
  ['customerCountry', 'customerCountry', 'v'],
  ['paymentOptionType', 'paymentOptionType', 'e'], ['source', 'source', 'e'],
  ['salesChannel', 'salesChannel', 'e'],
  ['sourcePlatform', 'sourcePlatform', 'v'], ['sourceType', 'sourceType', 'v'],
  ['sourceEntity', 'sourceEntity', 'v'], ['channel', 'channel', 'e'],
  ['channelEntity', 'channelEntity', 'v'], ['sourceSlug', 'sourceSlug', 'v'],
  ['acquisitionType', 'acquisitionType', 'e'],
  ['channelMappedAt', 'channelMappedAt', 'T'],
  ['posSessionId', 'posSessionId', 'v'],
  ['idempotencyKey', 'idempotencyKey', 'v'],
  ['paymentStatus', 'paymentStatus', 'e'], ['paymentProof', 'paymentProof', 'j'],
  ['partialAmount', 'partialAmount', 'D'], ['viewToken', 'viewToken', 'v'],
  ['trackingSessionId', 'trackingSessionId', 'v'],
  ['selectedShippingOptionId', 'selectedShippingOptionId', 'v'],
  ['shippingChargeOverridden', 'shippingChargeOverridden', 'v'],
  ['shippingCost', 'shippingCost', 'D'],
  ['shippingCostSource', 'shippingCostSource', 'v'],
  ['trashedAt', 'trashedAt', 'T'],
  ['exchangedCreditAmount', 'exchangedCreditAmount', 'D'],
  ['settlementStatus', 'settlementStatus', 'v'],
  ['settlementDelta', 'settlementDelta', 'D'],
  ['settlementSettledAt', 'settlementSettledAt', 'T'],
  ['ipAddress', 'ipAddress', 'v'], ['userAgent', 'userAgent', 'v'],
  ['attribution', 'attribution', 'j'],
  ['salesChannelType', 'salesChannelType', 'e'],
  ['showroomId', 'showroomId', 'v'], ['marketingChannel', 'marketingChannel', 'e'],
  ['storeId', 'storeId', 'v'], ['externalOrderId', 'externalOrderId', 'v'],
  ['ingestFlags', 'ingestFlags', 'v'], ['storeMetadata', 'storeMetadata', 'j'],
];
const ORDER_ITEM: Col[] = [
  ['tenantId', 'tenant_id', 'v'], ['id', 'id', 'v'], ['orderId', 'orderId', 'v'],
  ['productId', 'productId', 'v'], ['variantId', 'variantId', 'v'],
  ['comboId', 'comboId', 'v'], ['comboSelection', 'comboSelection', 'j'],
  ['customization', 'customization', 'j'], ['addonAmount', 'addonAmount', 'D'],
  ['addonCostAmount', 'addonCostAmount', 'D'], ['quantity', 'quantity', 'v'],
  ['price', 'price', 'd'], ['costSnapshot', 'costSnapshot', 'D'],
  ['costType', 'costType', 'v'], ['isManual', 'isManual', 'v'],
  ['manualName', 'manualName', 'v'], ['skuSnapshot', 'skuSnapshot', 'v'],
  ['managedStockReserved', 'managedStockReserved', 'v'],
  ['managedStockDeducted', 'managedStockDeducted', 'v'],
  ['sourceWarehouseId', 'sourceWarehouseId', 'v'],
  ['sourceOrderItemId', 'sourceOrderItemId', 'v'],
  ['createdAt', 'createdAt', 't'],
];
const PAYMENT: Col[] = [
  ['tenantId', 'tenant_id', 'v'], ['id', 'id', 'v'], ['orderId', 'orderId', 'v'],
  ['gatewayCode', 'gatewayCode', 'v'], ['accountId', 'accountId', 'v'],
  ['amount', 'amount', 'd'], ['transactionId', 'transactionId', 'v'],
  ['providerPaymentId', 'providerPaymentId', 'v'],
  ['screenshot', 'screenshot', 'v'], ['account', 'account', 'v'],
  ['recordedBy', 'recordedBy', 'v'], ['submittedBy', 'submittedBy', 'v'],
  ['recordedAt', 'recordedAt', 't'], ['status', 'status', 'e'],
  ['verifiedBy', 'verifiedBy', 'v'], ['verifiedAt', 'verifiedAt', 'T'],
  ['verificationSource', 'verificationSource', 'v'], ['notes', 'notes', 'v'],
  ['feeAmount', 'feeAmount', 'D'], ['sourceOrderId', 'sourceOrderId', 'v'],
  ['appliedCreditAmount', 'appliedCreditAmount', 'D'],
  ['sourcePaymentId', 'sourcePaymentId', 'v'],
  ['journalEntryId', 'journalEntryId', 'v'],
  ['reversalJournalEntryId', 'reversalJournalEntryId', 'v'],
  ['createdAt', 'createdAt', 't'],
];
const ORDER_STATUS: Col[] = [
  ['tenantId', 'tenant_id', 'v'], ['id', 'id', 'v'], ['name', 'name', 'v'],
  ['color', 'color', 'v'], ['nextStatuses', 'nextStatuses', 'j'],
  ['isInitial', 'isInitial', 'v'], ['isFinal', 'isFinal', 'v'],
  ['sortOrder', 'sortOrder', 'v'], ['createdAt', 'createdAt', 't'],
];

const exactNum = (n: number): MoneyValue => {
  if (!Number.isFinite(n))
    throw new BadRequestException(`Non-finite amount: ${String(n)}`);
  return money(String(n));
};
const persist = (v: MoneyValue): string => moneyToString(roundMoney(v));
const maxMoney = (a: MoneyValue, b: MoneyValue): MoneyValue =>
  a.isGreaterThan(b) ? a : b;
const minMoney = (a: MoneyValue, b: MoneyValue): MoneyValue =>
  a.isLessThan(b) ? a : b;
const ZERO = money('0');

function codedError(code: string, message: string): Error {
  return new Prisma.PrismaClientKnownRequestError(message, {
    code,
    clientVersion: 'packet26d',
  });
}
function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505')
    throw codedError('P2002', 'Unique constraint failed (Orders.create)');
  if (code === '23503')
    throw codedError('P2003', 'Foreign key constraint failed (Orders.create)');
  throw err;
}
/** PG sqlstate errors abort the tx; JS exceptions do not. */
const isPgError = (err: unknown): boolean =>
  typeof (err as { code?: unknown })?.code === 'string' &&
  /^[0-9A-Z]{5}$/.test((err as { code: string }).code);

/**
 * Coupon percentage maths, exact (packet25-D §5). Stored percent
 * keeps the Prisma formula; monetary is exact and cap-clamped.
 * discountBase 0 + cap: Prisma float division yields Infinity,
 * stored percent = rawValue, monetary 0 — pinned, no div-by-zero.
 */
export function computeCouponPercentageExact(
  rawValue: MoneyValue,
  percentageCap: MoneyValue | null,
  discountBase: MoneyValue,
): { percent: MoneyValue; monetary: MoneyValue } {
  let percent: MoneyValue;
  if (percentageCap !== null) {
    percent = discountBase.isZero()
      ? rawValue
      : minMoney(
          rawValue,
          mulMoney(divMoney(percentageCap, discountBase), money('100')),
        );
  } else {
    percent = minMoney(money('100'), maxMoney(ZERO, rawValue));
  }
  let monetary = mulMoney(discountBase, divMoney(percent, money('100')));
  if (percentageCap !== null) monetary = minMoney(monetary, percentageCap);
  return { percent, monetary };
}

/** choosePhysicalWarehouse twin (pure; preferred warehouse first). */
export function choosePhysicalWarehouseExact(
  byWarehouse: Map<string, number>,
  preferredWarehouseId: string | null | undefined,
  quantity: number,
): string | null {
  const candidates = [...byWarehouse.keys()].sort((a, b) =>
    a === preferredWarehouseId ? -1 : b === preferredWarehouseId ? 1 : 0,
  );
  return candidates.find((w) => (byWarehouse.get(w) ?? 0) >= quantity) ?? null;
}

/** OrderCreateInternal fields the tx consumes (service-owned type). */
export interface OrdersCreateInternal {
  ingest?: 'external_store';
  storeId?: string;
  externalOrderId?: string;
  idempotencyKey?: string;
  allowStockShortfall?: boolean;
  skipPurchaseTracking?: boolean;
  storeMetadata?: Record<string, unknown>;
  allowProductlessItems?: boolean;
  externalShipping?: number | null;
  externalPaymentStatus?: string | null;
}

export interface OrdersCreateDeps {
  /**
   * DiscountsService.evaluateForCartDrizzle bound (entitlement
   * gate inside); undefined = discounts unwired, skip exactly as
   * the Prisma path skips when discountsService is absent.
   */
  evaluateDiscounts?: (
    tx: EvaluateTx,
    tenantId: string,
    dto: EvaluateCartInput,
    now: Date,
    opts: EvaluateCartOptions,
  ) => Promise<EvaluateCartExactResult>;
  assertCustomizationEnabled: () => void;
  resolveCustomization: (params: {
    definition: unknown;
    selection: unknown;
    quantity: number;
    productName: string;
  }) => {
    snapshot: CustomizationSnapshot | null;
    addonAmount: number;
    addonCostAmount: number;
  };
  /** StockRouterService.resolve (pure) bound by the service. */
  resolveStockDecision: (
    availabilityMode: string | null | undefined,
    opType: string,
    imEnabled: boolean,
    syncManagedStock?: boolean,
  ) => StockEngineDecision;
  /**
   * Instant-Purchase capture input from the precomputed bundle
   * (mode + eligibility gates inside); null = do not fire. A
   * captured config failure throws here — propagates, whole
   * order rolls back (today's contract).
   */
  buildPurchaseCapture: (
    orderWithItems: Row,
  ) => Promise<TrackingCaptureInput | null>;
  /** OrderPlaced capture input; null = do not fire. Throws are
   *  savepoint-isolated by this repository (order still commits). */
  buildOrderPlacedCapture: (
    orderWithItems: Row,
  ) => Promise<TrackingCaptureInput | null>;
}

export interface OrdersCreateContext {
  /** Pre-tx-mutated dto copy; item prices resolve inside the tx
   *  on copies, never leaking mutations back to the caller dto. */
  dto: CreateOrderDto;
  initialStatus: { id: string; name: string };
  bornTerminal: boolean;
  isStaffCreate: boolean;
  isCustomer: boolean;
  isExternalIngest: boolean;
  userId?: string;
  userEmail?: string | null;
  orderActor?: {
    email?: string | null;
    phoneNumber?: string | null;
    firstName?: string | null;
    lastName?: string | null;
  } | null;
  linkedCustomer: {
    phoneNumber?: string | null;
    firstName?: string | null;
    lastName?: string | null;
    email?: string | null;
  } | null;
  canonical: {
    channel: string | null;
    channelEntity: string | null;
    sourceSlug: string | null;
    acquisitionType: string | null;
  };
  resolvedOfficeNotes: string | null;
  preloadedPurchaseSettings: Record<string, string>;
  internal?: OrdersCreateInternal;
  clientIp?: string;
  userAgent?: string;
  allowStockShortfall: boolean;
  /** Shortfalls already noted pre-tx (ALWAYS_OUT_OF_STOCK sweep). */
  stockShortfalls: string[];
  /** dto item indexes already flagged shortfall pre-tx. */
  shortfallItemIndexes: number[];
  ingestFlags: string[];
  ingestNotes: string[];
  deps: OrdersCreateDeps;
}

interface CatalogProduct {
  id: string;
  basePrice: string;
  salePrice: string | null;
  isActive: boolean;
  availabilityMode: string;
  name: string;
  type: string;
  managedStockQuantity: number;
  reservedStock: number;
  customizations: unknown;
}
interface CatalogVariant {
  id: string;
  price: string | null;
  salePrice: string | null;
  isActive: boolean;
  productId: string;
  managedStockQuantity: number;
  reservedStock: number;
}
interface ComboComponent {
  productId: string;
  variantId: string | null;
  quantity: number;
  product: {
    type: string;
    availabilityMode: string;
    name: string;
    managedStockQuantity: number;
    reservedStock: number;
  } | null;
}
interface CatalogCombo {
  id: string;
  basePrice: string;
  salePrice: string | null;
  isActive: boolean;
  name: string;
  items: ComboComponent[];
}

export class OrdersCreateDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async createOrder(tenantId: string, ctx: OrdersCreateContext): Promise<Row> {
    try {
      return await this.database.withTenant(
        tenantId,
        (tx) => this.createInTx(tx, tenantId, ctx),
        { accessMode: 'read-write', operationClass: 'money' },
      );
    } catch (err) {
      rethrowMapped(err);
    }
  }

  private async createInTx(
    tx: Tx,
    tenantId: string,
    ctx: OrdersCreateContext,
  ): Promise<Row> {
    const { dto, deps } = ctx;
    const items = dto.items.map((i) => ({ ...i }));
    const stockShortfalls = [...ctx.stockShortfalls];
    const shortfallItems = new Set<number>(ctx.shortfallItemIndexes);
    const ingestFlags = [...ctx.ingestFlags];
    const ingestNotes = [...ctx.ingestNotes];
    const noteShortfall = (index: number | null, msg: string) => {
      stockShortfalls.push(msg);
      if (index !== null) shortfallItems.add(index);
    };
    const assertManagedAvailability = (opts: {
      name: string;
      availabilityMode?: string | null;
      managedStockQuantity: number | null;
      reservedStock: number | null;
      quantity: number;
    }) => {
      if (opts.availabilityMode !== 'MANAGED_STOCK') return;
      const available =
        (opts.managedStockQuantity ?? 0) - (opts.reservedStock ?? 0);
      if (available <= 0)
        throw new BadRequestException(
          `Product "${opts.name}" is out of stock and cannot be ordered`,
        );
      if (opts.quantity > available)
        throw new BadRequestException(
          `Only ${available} unit(s) of "${opts.name}" are in stock (requested ${opts.quantity})`,
        );
    };
    const guardAvailability = (
      index: number,
      opts: Parameters<typeof assertManagedAvailability>[0],
    ) => {
      if (!ctx.allowStockShortfall) {
        assertManagedAvailability(opts);
        return;
      }
      try {
        assertManagedAvailability(opts);
      } catch (err) {
        noteShortfall(index, err instanceof Error ? err.message : String(err));
      }
    };

    // Leg 1: transition-actor GUCs for the DB trigger.
    await tx.query(
      `SELECT set_config('app.transition_actor_user_id', $1, true),
              set_config('app.transition_actor_type', $2, true),
              set_config('app.transition_note', $3, true),
              set_config('app.transition_source', $4, true),
              set_config('app.transition_idempotency_key', $5, true)`,
      [
        ctx.userId ?? '',
        ctx.isCustomer ? 'customer' : transitionActorTypeFor(ctx.userId),
        ctx.isExternalIngest
          ? 'Order ingested from external store'
          : 'Order created',
        'orders.create',
        '',
      ],
    );

    // Leg 2: product / variant / missing-parent reads.
    const productIds = Array.from(
      new Set(items.filter((i) => i.productId).map((i) => i.productId!)),
    );
    const readProducts = async (ids: string[]): Promise<CatalogProduct[]> => {
      if (ids.length === 0) return [];
      const rows = await tx.query(
        `SELECT p.id, p."basePrice"::text AS "basePrice",
                p."salePrice"::text AS "salePrice", p."isActive",
                p."availabilityMode"::text AS "availabilityMode", p.name,
                p.type, p.stock AS "managedStockQuantity", p."reservedStock",
                p.customizations
         FROM "Product" p WHERE p.tenant_id = $1 AND p.id = ANY($2::text[])`,
        [tenantId, ids],
      );
      return rows as unknown as CatalogProduct[];
    };
    const productMap = new Map(
      (await readProducts(productIds)).map((p) => [p.id, p]),
    );
    const variantIds = Array.from(
      new Set(items.filter((i) => i.variantId).map((i) => i.variantId!)),
    );
    const variants: CatalogVariant[] =
      variantIds.length > 0
        ? ((await tx.query(
            `SELECT v.id, v.price::text AS price,
                    v."salePrice"::text AS "salePrice", v."isActive",
                    v."productId", v.stock AS "managedStockQuantity",
                    v."reservedStock"
             FROM "ProductVariant" v
             WHERE v.tenant_id = $1 AND v.id = ANY($2::text[])`,
            [tenantId, variantIds],
          )) as unknown as CatalogVariant[])
        : [];
    const variantMap = new Map(variants.map((v) => [v.id, v]));
    const missingParentIds = Array.from(
      new Set(
        variants
          .map((v) => v.productId)
          .filter((pid) => pid && !productMap.has(pid)),
      ),
    );
    for (const p of await readProducts(missingParentIds))
      productMap.set(p.id, p);

    // Leg 3: combos + components (parent-first + IN, no deep join).
    const comboIds = Array.from(
      new Set(items.filter((i) => i.comboId).map((i) => i.comboId!)),
    );
    const comboMap = new Map<string, CatalogCombo>();
    if (comboIds.length > 0) {
      const comboRows = await tx.query(
        `SELECT c.id, c."basePrice"::text AS "basePrice",
                c."salePrice"::text AS "salePrice", c."isActive", c.name
         FROM "Combo" c WHERE c.tenant_id = $1 AND c.id = ANY($2::text[])`,
        [tenantId, comboIds],
      );
      const componentRows = await tx.query(
        `SELECT ci."comboId", ci."productId", ci."variantId", ci.quantity,
                p.type AS "pType",
                p."availabilityMode"::text AS "pAvailabilityMode",
                p.name AS "pName", p.stock AS "pManagedStockQuantity",
                p."reservedStock" AS "pReservedStock"
         FROM "ComboItem" ci
         LEFT JOIN "Product" p
           ON p.id = ci."productId" AND p.tenant_id = $1
         WHERE ci.tenant_id = $1 AND ci."comboId" = ANY($2::text[])
         ORDER BY ci."createdAt" ASC, ci.id ASC`,
        [tenantId, comboIds],
      );
      for (const c of comboRows)
        comboMap.set(c.id as string, {
          ...(c as unknown as CatalogCombo),
          items: [],
        });
      for (const r of componentRows) {
        comboMap.get(r.comboId as string)?.items.push({
          productId: r.productId as string,
          variantId: (r.variantId as string | null) ?? null,
          quantity: r.quantity as number,
          product:
            r.pType == null
              ? null
              : {
                  type: r.pType as string,
                  availabilityMode: r.pAvailabilityMode as string,
                  name: r.pName as string,
                  managedStockQuantity: r.pManagedStockQuantity as number,
                  reservedStock: r.pReservedStock as number,
                },
        });
      }
    }
    // Leg 4: combo-component variant counters, batch-prefetched
    // (Prisma: per-component findFirst N+1; behaviour-identical).
    const compVariantIds = Array.from(
      new Set(
        items.flatMap((item) => {
          if (!item.comboId) return [];
          const combo = comboMap.get(item.comboId);
          if (!combo) return [];
          return combo.items
            .map(
              (sub) =>
                sub.variantId ||
                (item.comboSelection as Record<string, string> | null)?.[
                  sub.productId
                ] ||
                null,
            )
            .filter((v): v is string => !!v);
        }),
      ),
    );
    const compVariantMap = new Map<string, CatalogVariant>();
    if (compVariantIds.length > 0) {
      const rows = await tx.query(
        `SELECT v.id, v.stock AS "managedStockQuantity", v."reservedStock"
         FROM "ProductVariant" v
         WHERE v.tenant_id = $1 AND v.id = ANY($2::text[])`,
        [tenantId, compVariantIds],
      );
      for (const r of rows)
        compVariantMap.set(r.id as string, r as unknown as CatalogVariant);
    }

    // Leg 5: item validation + exact price resolution.
    const priceExact: MoneyValue[] = items.map((i) => exactNum(i.price ?? 0));
    const managedDemand = new Map<string, number>();
    const cumulativeManagedQty = (key: string, qty: number): number => {
      const total = (managedDemand.get(key) ?? 0) + qty;
      managedDemand.set(key, total);
      return total;
    };
    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      if (item.isManual) continue;
      if (item.comboId) {
        const combo = comboMap.get(item.comboId);
        if (!combo)
          throw new BadRequestException(`Combo ${item.comboId} not found`);
        if (!combo.isActive)
          throw new BadRequestException(
            `Combo "${combo.name}" is no longer active`,
          );
        priceExact[index] = money(combo.salePrice ?? combo.basePrice);
        for (const sub of combo.items) {
          if (
            sub.product?.type === 'variable' &&
            !sub.variantId &&
            (!item.comboSelection || !item.comboSelection[sub.productId])
          )
            throw new BadRequestException(
              `Product "${sub.productId}" in combo "${combo.name}" requires a variant selection.`,
            );
          const compVariantId =
            sub.variantId ||
            (item.comboSelection as Record<string, string> | null)?.[
              sub.productId
            ] ||
            null;
          const compQty = (sub.quantity ?? 1) * item.quantity;
          if (sub.product?.type === 'variable') {
            if (!compVariantId) continue;
            const compVariant = compVariantMap.get(compVariantId);
            guardAvailability(index, {
              name: sub.product.name ?? sub.productId,
              availabilityMode: sub.product.availabilityMode,
              managedStockQuantity: compVariant?.managedStockQuantity ?? 0,
              reservedStock: compVariant?.reservedStock ?? 0,
              quantity: cumulativeManagedQty(`v:${compVariantId}`, compQty),
            });
          } else {
            guardAvailability(index, {
              name: sub.product?.name ?? sub.productId,
              availabilityMode: sub.product?.availabilityMode,
              managedStockQuantity: sub.product?.managedStockQuantity ?? 0,
              reservedStock: sub.product?.reservedStock ?? 0,
              quantity: cumulativeManagedQty(`p:${sub.productId}`, compQty),
            });
          }
        }
      } else if (item.variantId) {
        const variant = variantMap.get(item.variantId);
        if (!variant)
          throw new BadRequestException(`Variant ${item.variantId} not found`);
        if (!variant.isActive)
          throw new BadRequestException(`Variant is no longer active`);
        if (item.productId && item.productId !== variant.productId)
          throw new BadRequestException(
            `Variant ${item.variantId} does not belong to product ${item.productId}`,
          );
        const parentProduct = productMap.get(variant.productId);
        if (!parentProduct)
          throw new BadRequestException(
            `Parent product for variant ${item.variantId} not found`,
          );
        if (!parentProduct.isActive)
          throw new BadRequestException(`Product is no longer active`);
        if (parentProduct.availabilityMode === 'ALWAYS_OUT_OF_STOCK') {
          if (ctx.allowStockShortfall)
            noteShortfall(
              index,
              `Product "${parentProduct.name}" is out of stock; order kept with shortfall flag.`,
            );
          else
            throw new BadRequestException(
              `Product "${parentProduct.name}" is out of stock and cannot be ordered`,
            );
        }
        guardAvailability(index, {
          name: parentProduct.name,
          availabilityMode: parentProduct.availabilityMode,
          managedStockQuantity: variant.managedStockQuantity ?? 0,
          reservedStock: variant.reservedStock ?? 0,
          quantity: cumulativeManagedQty(`v:${item.variantId}`, item.quantity),
        });
        priceExact[index] = money(
          variant.salePrice ??
            variant.price ??
            parentProduct.salePrice ??
            parentProduct.basePrice ??
            '0',
        );
      } else if (item.productId) {
        const product = productMap.get(item.productId);
        if (!product)
          throw new BadRequestException(`Product ${item.productId} not found`);
        if (!product.isActive)
          throw new BadRequestException(`Product is no longer active`);
        if (product.availabilityMode === 'ALWAYS_OUT_OF_STOCK') {
          if (ctx.allowStockShortfall)
            noteShortfall(
              index,
              `Product "${product.name}" is out of stock; order kept with shortfall flag.`,
            );
          else
            throw new BadRequestException(
              `Product "${product.name}" is out of stock and cannot be ordered`,
            );
        }
        guardAvailability(index, {
          name: product.name,
          availabilityMode: product.availabilityMode,
          managedStockQuantity: product.managedStockQuantity ?? 0,
          reservedStock: product.reservedStock ?? 0,
          quantity: cumulativeManagedQty(`p:${item.productId}`, item.quantity),
        });
        priceExact[index] = money(product.salePrice ?? product.basePrice);
      } else if (
        ctx.isExternalIngest &&
        ctx.internal?.allowProductlessItems &&
        !item.productId &&
        !item.variantId &&
        !item.comboId
      ) {
        priceExact[index] = exactNum(item.price ?? 0);
      } else {
        throw new BadRequestException(
          'Each item must have a productId, variantId, or comboId',
        );
      }
    }

    // Leg 6: customization resolution (pure dep; amounts float
    // today -> String(n) exact, pinned).
    const resolvedCustomizations = new Map<
      number,
      {
        snapshot: CustomizationSnapshot | null;
        addonAmount: MoneyValue;
        addonCostAmount: MoneyValue;
      }
    >();
    if (items.some((i) => i.customization)) {
      deps.assertCustomizationEnabled();
      for (let index = 0; index < items.length; index++) {
        const item = items[index];
        if (!item.customization) continue;
        if (item.comboId)
          throw new BadRequestException('Combos do not support customization');
        const ownerProduct = item.variantId
          ? productMap.get(variantMap.get(item.variantId)?.productId ?? '')
          : productMap.get(item.productId ?? '');
        const resolved = deps.resolveCustomization({
          definition: ownerProduct?.customizations ?? null,
          selection: item.customization,
          quantity: item.quantity,
          productName: ownerProduct?.name ?? item.productId ?? 'product',
        });
        if (resolved.snapshot)
          resolvedCustomizations.set(index, {
            snapshot: resolved.snapshot,
            addonAmount: exactNum(resolved.addonAmount),
            addonCostAmount: exactNum(resolved.addonCostAmount),
          });
      }
    }
    const addonOf = (index: number): MoneyValue =>
      resolvedCustomizations.get(index)?.addonAmount ?? ZERO;
    const computedSubtotal = items.reduce(
      (s, item, index) =>
        addMoney(s, addMoney(mulMoney(priceExact[index], money(String(item.quantity))), addonOf(index))),
      ZERO,
    );

    // Leg 7: shipping derivation (best-effort reads fail loud, §3.3).
    const settingRows = await tx.query(
      `SELECT s.key, s.value FROM "SystemSetting" s
       WHERE s.tenant_id = $1 AND s.key = ANY($2::text[])`,
      [
        tenantId,
        ['shipping_mode', 'delivery_charge', 'free_delivery_min', 'district_charges'],
      ],
    );
    const settings = new Map(
      settingRows.map((r) => [r.key as string, r.value as string]),
    );
    const shippingMode = settings.get('shipping_mode') || 'auto_district';
    let derivedShippingCharge = ZERO;
    if (shippingMode === 'options') {
      const hasOptions = await tx.query(
        `SELECT so.id FROM "ShippingOption" so
         WHERE so.tenant_id = $1 AND so."isActive" = true LIMIT 1`,
        [tenantId],
      );
      if (hasOptions.length > 0) {
        let optionId = dto.selectedShippingOptionId;
        if (!optionId) {
          const highest = await tx.query(
            `SELECT so.id FROM "ShippingOption" so
             WHERE so.tenant_id = $1 AND so."isActive" = true
             ORDER BY so.amount DESC LIMIT 1`,
            [tenantId],
          );
          optionId = highest[0]?.id as string | undefined;
        }
        if (!optionId)
          throw new BadRequestException('A shipping option is required');
        const optionRows = await tx.query(
          `SELECT so.id, so.amount::text AS amount, so."isActive"
           FROM "ShippingOption" so
           WHERE so.tenant_id = $1 AND so.id = $2 LIMIT 1`,
          [tenantId, optionId],
        );
        const shippingOption = optionRows[0];
        if (!shippingOption || !shippingOption.isActive)
          throw new BadRequestException(
            'Selected shipping option is not available',
          );
        derivedShippingCharge = money(shippingOption.amount as string);
      }
    } else {
      const defaultCharge = settings.get('delivery_charge')
        ? money(settings.get('delivery_charge')!)
        : ZERO;
      const activeZones = await tx.query(
        `SELECT z.type, z.amount::text AS amount, z.districts
         FROM "ShippingZoneGroup" z
         WHERE z.tenant_id = $1 AND z."isActive" = true`,
        [tenantId],
      );
      let districtMap: Record<string, number> = {};
      let districtMapInvalid = false;
      if (settings.get('district_charges')) {
        try {
          districtMap = JSON.parse(settings.get('district_charges')!);
        } catch {
          districtMapInvalid = true;
        }
      }
      let maxCharge = defaultCharge;
      for (const zone of activeZones)
        if (zone.type === 'custom_amount' && zone.amount != null)
          maxCharge = maxMoney(maxCharge, money(zone.amount as string));
      for (const v of Object.values(districtMap))
        maxCharge = maxMoney(maxCharge, exactNum(Number(v) || 0));
      const dtoDistrict =
        dto.district ||
        (typeof dto.shippingAddress === 'object' && dto.shippingAddress
          ? dto.shippingAddress.district
          : undefined);
      if (!dtoDistrict) {
        derivedShippingCharge = maxCharge;
      } else {
        derivedShippingCharge = defaultCharge;
        let zoneMatched = false;
        for (const zone of activeZones) {
          const zoneDistricts = zone.districts as string[];
          if (zoneDistricts.includes(dtoDistrict)) {
            zoneMatched = true;
            if (zone.type === 'no_delivery')
              throw new BadRequestException(
                'Delivery is not available for your area',
              );
            if (zone.type === 'custom_amount' && zone.amount != null)
              derivedShippingCharge = money(zone.amount as string);
            break;
          }
        }
        if (!zoneMatched) {
          if (districtMapInvalid)
            throw new BadRequestException(
              'Invalid district charges configuration',
            );
          derivedShippingCharge =
            districtMap[dtoDistrict] !== undefined
              ? exactNum(Number(districtMap[dtoDistrict]))
              : maxCharge;
        }
      }
      const freeDeliveryMin = settings.get('free_delivery_min')
        ? money(settings.get('free_delivery_min')!)
        : ZERO;
      if (
        freeDeliveryMin.isGreaterThan(0) &&
        computedSubtotal.isGreaterThanOrEqualTo(freeDeliveryMin)
      )
        derivedShippingCharge = ZERO;
    }
    let finalShippingCharge = derivedShippingCharge;
    let isShippingOverridden = false;
    if (
      dto.shippingCharge !== undefined &&
      !isNaN(Number(dto.shippingCharge)) &&
      ctx.isStaffCreate
    ) {
      finalShippingCharge = exactNum(Number(dto.shippingCharge));
      isShippingOverridden = subMoney(
        finalShippingCharge,
        derivedShippingCharge,
      )
        .abs()
        .isGreaterThan('0.01');
    }
    if (ctx.isExternalIngest && ctx.internal?.externalShipping != null) {
      const externalCharge = maxMoney(
        ZERO,
        exactNum(Number(ctx.internal.externalShipping) || 0),
      );
      isShippingOverridden = subMoney(externalCharge, derivedShippingCharge)
        .abs()
        .isGreaterThan('0.01');
      finalShippingCharge = externalCharge;
    }

    // Leg 8/9: subtotal + automatic discounts (exact leaf).
    const subtotal = computedSubtotal;
    let effectiveDiscount = ZERO;
    let effectiveDiscountType = 'flat';
    let effectiveDiscountMonetary = ZERO;
    let couponRow: Row | null = null;
    let autoDiscountMonetary = ZERO;
    let autoDiscountBreakdown: Row | null = null;
    let autoDiscountByDiscount: { discountId: string; amount: string }[] = [];
    const discountEvalItems = items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => !item.comboId)
      .map(({ item, index }) => ({
        productId: item.variantId
          ? (variantMap.get(item.variantId)?.productId ?? item.productId ?? '')
          : (item.productId ?? ''),
        variantId: item.variantId ?? undefined,
        quantity: item.quantity,
        unitPrice: priceExact[index].toString(),
        addonAmount: addonOf(index).toString(),
      }))
      .filter((i) => i.productId);
    if (discountEvalItems.length > 0 && deps.evaluateDiscounts) {
      const autoEval = await deps.evaluateDiscounts(
        tx,
        tenantId,
        { items: discountEvalItems, couponCode: dto.couponCode },
        new Date(),
        {
          couponCode: dto.couponCode,
          customerKey: { userId: dto.customerId, phone: dto.guestPhone },
        },
      );
      autoDiscountMonetary = money(autoEval.autoDiscount);
      if (autoDiscountMonetary.isGreaterThan(0)) {
        autoDiscountBreakdown = {
          lines: autoEval.lines.map((l) => ({
            ...l,
            amount: Number(l.amount),
          })),
          byDiscount: autoEval.byDiscount.map((b) => ({
            ...b,
            amount: Number(b.amount),
          })),
        };
        autoDiscountByDiscount = autoEval.byDiscount.map((b) => ({
          discountId: b.discountId,
          amount: b.amount,
        }));
      }
    }
    const discountBase = maxMoney(ZERO, subMoney(subtotal, autoDiscountMonetary));

    // Legs 10-12: coupon lock (tenant predicate) + cap + maths,
    // or staff manual discount.
    if (dto.couponCode) {
      const couponRows = await tx.query(
        `SELECT c.id, c."isActive", c.type, c.value::text AS value,
                c."minOrderValue"::text AS "minOrderValue",
                c."percentageCap"::text AS "percentageCap", c."maxUses",
                c."usedCount", c."maxUsesPerCustomer",
                (c."expiresAt" AT TIME ZONE 'UTC') AS "expiresAt",
                (c."startsAt" AT TIME ZONE 'UTC') AS "startsAt"
         FROM "Coupon" c
         WHERE c.tenant_id = $1 AND c.code = $2 FOR UPDATE`,
        [tenantId, dto.couponCode],
      );
      couponRow = couponRows[0] ?? null;
      if (!couponRow) throw new BadRequestException('Coupon not found');
      if (!couponRow.isActive)
        throw new BadRequestException('Coupon is no longer active');
      if (
        couponRow.maxUses &&
        (couponRow.usedCount as number) >= (couponRow.maxUses as number)
      )
        throw new BadRequestException('Coupon usage limit reached');
      if (
        couponRow.expiresAt &&
        new Date() > new Date(couponRow.expiresAt as string)
      )
        throw new BadRequestException('Coupon has expired');
      if (
        couponRow.startsAt &&
        new Date() < new Date(couponRow.startsAt as string)
      )
        throw new BadRequestException('Coupon is not yet active');
      if (
        couponRow.minOrderValue != null &&
        subtotal.isLessThan(money(couponRow.minOrderValue as string))
      )
        throw new BadRequestException(
          `Minimum order value of ${couponRow.minOrderValue} required for this coupon`,
        );
      const couponCustomerKey =
        dto.customerId ||
        (dto.guestPhone && normalizePhone(dto.guestPhone)
          ? `guest:${normalizePhone(dto.guestPhone)}`
          : null);
      if (couponCustomerKey && couponRow.maxUsesPerCustomer) {
        const countRows = await tx.query(
          `SELECT count(*)::text AS n FROM "CouponUsage" cu
           WHERE cu.tenant_id = $1 AND cu."couponId" = $2 AND cu."userId" = $3`,
          [tenantId, couponRow.id, couponCustomerKey],
        );
        if (
          Number(countRows[0].n) >= (couponRow.maxUsesPerCustomer as number)
        )
          throw new BadRequestException(
            'Per-customer usage limit reached for this coupon',
          );
      }
      const rawValue = money(couponRow.value as string);
      if (couponRow.type === 'percentage') {
        const { percent, monetary } = computeCouponPercentageExact(
          rawValue,
          couponRow.percentageCap != null
            ? money(couponRow.percentageCap as string)
            : null,
          discountBase,
        );
        effectiveDiscount = percent;
        effectiveDiscountType = 'percentage';
        effectiveDiscountMonetary = monetary;
      } else {
        effectiveDiscount = minMoney(rawValue, discountBase);
        effectiveDiscountType = 'flat';
        effectiveDiscountMonetary = effectiveDiscount;
      }
    } else if (
      dto.discount !== undefined &&
      Number(dto.discount) > 0 &&
      ctx.isStaffCreate
    ) {
      const discVal = exactNum(Number(dto.discount));
      const discType = dto.discountType === 'percentage' ? 'percentage' : 'flat';
      effectiveDiscountType = discType;
      if (discType === 'percentage') {
        effectiveDiscount = minMoney(money('100'), maxMoney(ZERO, discVal));
        effectiveDiscountMonetary = mulMoney(
          discountBase,
          divMoney(effectiveDiscount, money('100')),
        );
      } else {
        effectiveDiscount = minMoney(discountBase, maxMoney(ZERO, discVal));
        effectiveDiscountMonetary = effectiveDiscount;
      }
    }

    // Leg 13: final total + partial bounds (exact comparisons).
    const finalSubtotal = subtotal;
    const finalTotal = maxMoney(
      ZERO,
      subMoney(
        subMoney(addMoney(finalSubtotal, finalShippingCharge), autoDiscountMonetary),
        effectiveDiscountMonetary,
      ),
    );
    if (dto.paymentOptionType === 'PARTIAL_PAYMENT') {
      if (
        dto.partialAmount !== undefined &&
        (exactNum(dto.partialAmount).isLessThanOrEqualTo(0) ||
          exactNum(dto.partialAmount).isGreaterThan(finalTotal))
      )
        throw new BadRequestException(
          'Partial payment amount must be greater than 0 and not exceed the order total',
        );
    }

    // Leg 14: attribution snapshot inputs.
    const webAttribution = resolveWebAttribution(dto.attribution as never);
    const resolvedSourcePlatform =
      dto.sourcePlatform || webAttribution?.sourcePlatform || null;
    const resolvedSourceType =
      dto.sourceType || webAttribution?.sourceType || null;
    const shippingAddrObj =
      typeof dto.shippingAddress === 'object' && dto.shippingAddress
        ? (dto.shippingAddress as Record<string, unknown>)
        : {};
    const orderTimeEmail =
      dto.guestEmail || ctx.linkedCustomer?.email || ctx.orderActor?.email || null;
    const orderTimePhone =
      dto.guestPhone ||
      ctx.linkedCustomer?.phoneNumber ||
      ctx.orderActor?.phoneNumber ||
      null;
    const orderTimeFirstName =
      dto.guestName?.split(' ')[0] ||
      ctx.linkedCustomer?.firstName ||
      ctx.orderActor?.firstName ||
      null;
    const orderTimeLastName =
      dto.guestName?.split(' ').slice(1).join(' ') ||
      ctx.linkedCustomer?.lastName ||
      ctx.orderActor?.lastName ||
      null;
    const orderTimeCity =
      (shippingAddrObj.city as string) ||
      (shippingAddrObj.district as string) ||
      null;
    const orderTimeState =
      (shippingAddrObj.state as string) ||
      (shippingAddrObj.division as string) ||
      resolveDivision(dto.district) ||
      null;
    const orderTimeZip =
      (shippingAddrObj.zip as string) ||
      (shippingAddrObj.zipCode as string) ||
      (shippingAddrObj.postalCode as string) ||
      (shippingAddrObj.postcode as string) ||
      null;
    const orderTimeCountry = (shippingAddrObj.country as string) || 'BD';
    const sessionRows = dto.trackingSessionId
      ? await tx.query(
          `SELECT ms."utmSource", ms."utmMedium", ms."utmCampaign",
                  ms."utmContent", ms."utmTerm", ms.referrer,
                  ms."landingUrl", ms."clickId", ms.fbclid, ms.ip,
                  ms."userAgent",
                  (ms."startedAt" AT TIME ZONE 'UTC') AS "startedAt"
           FROM "MarketingSession" ms
           WHERE ms.tenant_id = $1 AND ms."sessionToken" = $2 LIMIT 1`,
          [tenantId, dto.trackingSessionId],
        )
      : [];
    const sessionFallback: (Row & { startedAt: Date }) | null = sessionRows[0]
      ? {
          ...sessionRows[0],
          startedAt: new Date(sessionRows[0].startedAt as string),
        }
      : null;
    const windowRows = await tx.query(
      `SELECT s.value FROM "SystemSetting" s
       WHERE s.tenant_id = $1 AND s.key = 'attribution_window_days' LIMIT 1`,
      [tenantId],
    );
    const attributionWindowDays = Number(windowRows[0]?.value) || null;
    const attributionSnapshot = buildOrderAttributionSnapshot({
      attribution: dto.attribution as Record<string, never> | null,
      device: (dto as { device?: never }).device ?? null,
      sessionToken: dto.trackingSessionId ?? null,
      ip: ctx.clientIp ?? null,
      userAgent: ctx.userAgent ?? null,
      session: sessionFallback as never,
      resolved: webAttribution,
      sessionStartedAt: sessionFallback?.startedAt ?? null,
      attributionWindowDays,
    });

    // Leg 15: canonical channel dual-write + showroom resolve
    // (fail loud instead of catch->null, §3.3).
    const resolvedSalesChannel = dto.salesChannel || 'WEBSITE';
    const resolvedChannels = resolveChannels({
      salesChannel: resolvedSalesChannel,
      source: null,
      sourcePlatform: resolvedSourcePlatform,
      sourceType: resolvedSourceType,
      sourceEntity: dto.sourceEntity || null,
      utmSource: (sessionFallback?.utmSource as string | null) ?? null,
    });
    let resolvedShowroomId: string | null = null;
    if (dto.showroomId) {
      const explicit = await tx.query(
        `SELECT w.id FROM "Warehouse" w
         WHERE w.tenant_id = $1 AND w.id = $2 AND w.type = 'showroom'
         LIMIT 1`,
        [tenantId, dto.showroomId],
      );
      resolvedShowroomId = (explicit[0]?.id as string | undefined) ?? null;
    }
    if (!resolvedShowroomId && resolvedChannels.showroomName) {
      const warehouse = await tx.query(
        `SELECT w.id FROM "Warehouse" w
         WHERE w.tenant_id = $1 AND w.type = 'showroom'
           AND lower(w.name) = lower($2) LIMIT 1`,
        [tenantId, resolvedChannels.showroomName],
      );
      resolvedShowroomId = (warehouse[0]?.id as string | undefined) ?? null;
    }

    if (ctx.allowStockShortfall && !ctx.bornTerminal && stockShortfalls.length > 0) {
      ingestFlags.push('STOCK_SHORTFALL');
      for (const msg of stockShortfalls)
        ingestNotes.push(`Stock shortfall (order kept): ${msg}`);
    }
    const validatedShortfallCount = stockShortfalls.length;

    // Leg 16: mint displayId LAST (counter upsert; rollback un-burns).
    const { year, month, day } = dhakaDateParts();
    const dateStr = `${String(year).slice(2)}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`;
    const counterRows = await tx.query(
      `INSERT INTO "OrderCounter" (tenant_id, date, family, seq)
       VALUES ($1, $2, 'ORD', 1)
       ON CONFLICT (tenant_id, date, family)
       DO UPDATE SET seq = "OrderCounter".seq + 1
       RETURNING seq`,
      [tenantId, dateStr],
    );
    const displayId = `ORD-${dateStr}-${String(counterRows[0].seq).padStart(4, '0')}`;

    const initialTimeline = [
      {
        status: ctx.initialStatus.name,
        timestamp: new Date().toISOString(),
        note: ctx.isExternalIngest
          ? `Order ingested from external store${ctx.internal?.externalOrderId ? ` (external id ${ctx.internal.externalOrderId})` : ''}`
          : 'Order created',
        performedBy: ctx.userEmail || 'Customer',
      },
      ...ingestNotes.map((note) => ({
        status: ctx.initialStatus.name,
        timestamp: new Date().toISOString(),
        note,
      })),
    ];
    const recognition = recognitionPatchFromTimeline(initialTimeline);
    const wallTime = (d: Date | null | undefined): string | null =>
      d ? d.toISOString().replace('Z', '') : null;
    const shippingCost =
      dto.shippingCost === undefined || dto.shippingCost === null
        ? null
        : exactNum(dto.shippingCost);
    const paymentStatus =
      dto.paymentOptionType === 'CASH_ON_DELIVERY'
        ? 'UNPAID'
        : ctx.isExternalIngest && ctx.internal?.externalPaymentStatus
          ? ctx.internal.externalPaymentStatus
          : dto.paymentOptionType === 'PARTIAL_PAYMENT' &&
              ctx.isStaffCreate &&
              dto.partialAmount &&
              exactNum(dto.partialAmount).isGreaterThan(0)
            ? exactNum(dto.partialAmount).isGreaterThanOrEqualTo(finalTotal)
              ? 'PAID'
              : 'PARTIAL_PAID'
            : 'PAYMENT_PENDING';

    // Leg 17: order + items insert (client UUIDs, exact mapping).
    const orderId = randomUUID();
    const inserted = await tx.query(
      `INSERT INTO "Order" AS o (
         tenant_id, id, "displayId", "customerId", "statusId", subtotal,
         "shippingCharge", "shippingChargeOverridden",
         "selectedShippingOptionId", discount, "discountType",
         "autoDiscount", "autoDiscountBreakdown", total, "viewToken",
         "shippingAddress", "customerNotes", "officeNotes", "billingAddress",
         source, "salesChannel", "sourcePlatform", "sourceType",
         "sourceEntity", channel, "channelEntity", "sourceSlug",
         "acquisitionType", "channelMappedAt", "idempotencyKey", "storeId",
         "externalOrderId", "ingestFlags", "storeMetadata",
         "salesChannelType", "showroomId", "marketingChannel",
         "trackingSessionId", "ipAddress", "userAgent", attribution,
         "guestName", "guestPhone", "secondaryPhone", "customerEmail",
         "customerPhone", "customerFirstName", "customerLastName",
         "customerCity", "customerState", "customerZip", "customerCountry",
         "paymentOptionType", "paymentStatus", "shippingCost",
         "shippingCostSource", "partialAmount", timeline,
         "firstDeliveredAt", "revenueDate", "revenueDateSource",
         "paymentProof", "createdAt", "updatedAt")
       VALUES ($1,$2,$3,$4,$5,$6::numeric,$7::numeric,$8,$9,$10::numeric,$11,
         $12::numeric,$13::jsonb,$14::numeric,$15,$16::jsonb,$17,$18,
         $19::jsonb,$20::"OrderSource",$21::"SalesChannel",$22,$23,$24,
         $25::"SalesChannelV2",$26,$27,$28::"AcquisitionType",${NOW_UTC},
         $29,$30,$31,$32::text[],$33::jsonb,$34::"SalesChannelType",$35,
         $36::"MarketingChannel",$37,$38,$39,$40::jsonb,$41,$42,$43,$44,$45,
         $46,$47,$48,$49,$50,$51,$52::"PaymentOptionType",
         $53::"PaymentStatus",$54::numeric,$55,$56::numeric,$57::jsonb,
         $58::timestamp,$59::timestamp,$60,'{}'::jsonb,${NOW_UTC},${NOW_UTC})
       RETURNING ${colsSql('o', ORDER)}`,
      [
        tenantId, orderId, displayId, dto.customerId ?? null,
        ctx.initialStatus.id, persist(finalSubtotal),
        persist(finalShippingCharge), isShippingOverridden,
        dto.selectedShippingOptionId || null, persist(effectiveDiscount),
        effectiveDiscountType, persist(autoDiscountMonetary),
        autoDiscountBreakdown === null
          ? null
          : JSON.stringify(autoDiscountBreakdown),
        persist(finalTotal), randomUUID(),
        JSON.stringify({
          ...(typeof dto.shippingAddress === 'object' && dto.shippingAddress
            ? dto.shippingAddress
            : {}),
          district: dto.district,
          thana: dto.thana,
          division: resolveDivision(dto.district) ?? undefined,
        }),
        dto.customerNotes ?? null, ctx.resolvedOfficeNotes,
        JSON.stringify(
          typeof dto.billingAddress === 'object' && dto.billingAddress
            ? dto.billingAddress
            : {},
        ),
        ctx.isStaffCreate ? 'MANUAL' : 'ECOMMERCE', resolvedSalesChannel,
        resolvedSourcePlatform, resolvedSourceType, dto.sourceEntity || null,
        ctx.canonical.channel, ctx.canonical.channelEntity,
        ctx.canonical.sourceSlug, ctx.canonical.acquisitionType,
        ctx.isExternalIngest ? (ctx.internal?.idempotencyKey ?? null) : null,
        ctx.isExternalIngest ? (ctx.internal?.storeId ?? null) : null,
        ctx.isExternalIngest ? (ctx.internal?.externalOrderId ?? null) : null,
        ctx.isExternalIngest ? ingestFlags : [],
        ctx.isExternalIngest && ctx.internal?.storeMetadata != null
          ? JSON.stringify(ctx.internal.storeMetadata)
          : null,
        resolvedChannels.salesChannelType, resolvedShowroomId,
        resolvedChannels.marketingChannel, dto.trackingSessionId ?? null,
        ctx.clientIp || null, ctx.userAgent || null,
        attributionSnapshot == null
          ? null
          : JSON.stringify(attributionSnapshot),
        dto.guestName ?? null, dto.guestPhone ?? null,
        dto.secondaryPhone ?? null, orderTimeEmail, orderTimePhone,
        orderTimeFirstName, orderTimeLastName, orderTimeCity, orderTimeState,
        orderTimeZip, orderTimeCountry, dto.paymentOptionType ?? null,
        paymentStatus,
        shippingCost === null ? null : persist(shippingCost),
        shippingCost === null ? null : (dto.shippingCostSource ?? 'manual'),
        dto.paymentOptionType === 'PARTIAL_PAYMENT' &&
        dto.partialAmount !== undefined
          ? persist(exactNum(dto.partialAmount))
          : null,
        JSON.stringify(initialTimeline),
        wallTime(recognition.firstDeliveredAt),
        wallTime(recognition.revenueDate),
        recognition.revenueDateSource ?? null,
      ],
    );
    const created = mapRow(inserted[0], ORDER);

    const itemIds = items.map(() => randomUUID());
    const createdItems: Row[] = [];
    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      const resolved = resolvedCustomizations.get(index);
      const manualCost = item.isManual
        ? item.cost !== undefined && item.cost !== null
          ? { costSnapshot: exactNum(Number(item.cost)), costType: 'actual' }
          : { costSnapshot: priceExact[index], costType: 'not_set' }
        : null;
      const rows = await tx.query(
        `INSERT INTO "OrderItem" AS oi (
           tenant_id, id, "orderId", "productId", "variantId", "comboId",
           "comboSelection", customization, "addonAmount",
           "addonCostAmount", quantity, price, "costSnapshot", "costType",
           "isManual", "manualName", "skuSnapshot", "createdAt")
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::numeric,
           $10::numeric,$11,$12::numeric,$13::numeric,$14,$15,$16,$17,
           ${NOW_UTC})
         RETURNING ${colsSql('oi', ORDER_ITEM)}`,
        [
          tenantId, itemIds[index], orderId,
          item.isManual ? null : (item.productId ?? null),
          item.isManual ? null : (item.variantId ?? null),
          item.isManual ? null : (item.comboId ?? null),
          item.isManual || !item.comboSelection
            ? null
            : JSON.stringify(item.comboSelection),
          item.isManual || !resolved?.snapshot
            ? null
            : JSON.stringify(resolved.snapshot),
          item.isManual || !resolved ? null : persist(resolved.addonAmount),
          item.isManual || !resolved
            ? null
            : persist(resolved.addonCostAmount),
          item.quantity, persist(priceExact[index]),
          manualCost === null ? null : persist(manualCost.costSnapshot),
          manualCost?.costType ?? null, item.isManual ?? false,
          item.isManual ? (item.manualName ?? '').trim() : null,
          item.isManual
            ? null
            : ((item as { skuSnapshot?: string }).skuSnapshot || null),
        ],
      );
      createdItems.push(mapRow(rows[0], ORDER_ITEM));
    }
    // Include shape: customer select + status full + items+product.
    const customerRows = created.customerId
      ? await tx.query(
          `SELECT cp.id, cp.name, cp.email, cp.phone
           FROM "CustomerProfile" cp
           WHERE cp.tenant_id = $1 AND cp.id = $2 LIMIT 1`,
          [tenantId, created.customerId],
        )
      : [];
    const statusRows = await tx.query(
      `SELECT ${colsSql('os', ORDER_STATUS)} FROM "OrderStatus" os
       WHERE os.tenant_id = $1 AND os.id = $2 LIMIT 1`,
      [tenantId, ctx.initialStatus.id],
    );
    const productSelectRows = await tx.query(
      `SELECT p.id, p.name, p.images FROM "Product" p
       WHERE p.tenant_id = $1 AND p.id = ANY($2::text[])`,
      [
        tenantId,
        Array.from(
          new Set(
            createdItems
              .map((i) => i.productId as string | null)
              .filter((v): v is string => !!v),
          ),
        ),
      ],
    );
    const productSelectMap = new Map(
      productSelectRows.map((r) => [
        r.id as string,
        { id: r.id, name: r.name, images: r.images ?? null },
      ]),
    );
    created.customer = customerRows[0]
      ? {
          id: customerRows[0].id,
          name: customerRows[0].name,
          email: customerRows[0].email ?? null,
          phone: customerRows[0].phone,
        }
      : null;
    created.status = statusRows[0] ? mapRow(statusRows[0], ORDER_STATUS) : null;
    created.items = createdItems.map((i) => ({
      ...i,
      product: i.productId
        ? (productSelectMap.get(i.productId as string) ?? null)
        : null,
    }));

    // Leg 18: checkoutLead SUPERSEDE (ctxId OR phone+window).
    if (created.trackingSessionId || created.guestPhone || created.customerId) {
      const phones: string[] = [];
      if (created.guestPhone) phones.push(created.guestPhone as string);
      if (created.customerId) {
        const profile = await tx.query(
          `SELECT cp.phone FROM "CustomerProfile" cp
           WHERE cp.tenant_id = $1 AND cp.id = $2 LIMIT 1`,
          [tenantId, created.customerId],
        );
        if (profile[0]?.phone) phones.push(profile[0].phone as string);
      }
      const uniquePhones = Array.from(new Set(phones));
      const leadWindowRows = await tx.query(
        `SELECT s.value FROM "SystemSetting" s
         WHERE s.tenant_id = $1
           AND s.key = 'checkout_lead_supersede_phone_window_days' LIMIT 1`,
        [tenantId],
      );
      const phoneWindowDays = Number(leadWindowRows[0]?.value || 7);
      const phoneCutoff = new Date(
        Date.now() - Math.max(0, phoneWindowDays) * 86400000,
      )
        .toISOString()
        .replace('Z', '');
      const ors: string[] = [];
      const params: unknown[] = [tenantId];
      if (created.trackingSessionId) {
        params.push(created.trackingSessionId);
        ors.push(`cl."ctxId" = $${params.length}`);
      }
      if (uniquePhones.length) {
        params.push(uniquePhones, phoneCutoff);
        ors.push(
          `(cl.phone = ANY($${params.length - 1}::text[]) AND cl."lastSeenAt" >= $${params.length}::timestamp)`,
        );
      }
      if (ors.length > 0)
        await tx.query(
          `UPDATE "CheckoutLead" cl
           SET status = 'SUPERSEDED', "updatedAt" = ${NOW_UTC}
           WHERE cl.tenant_id = $1 AND cl.status = 'PENDING'
             AND (${ors.join(' OR ')})`,
          params,
        );
    }

    // Leg 19: staff partial advance payment (gateway leaves).
    if (
      dto.paymentOptionType &&
      ctx.isStaffCreate &&
      dto.paymentOptionType === 'PARTIAL_PAYMENT' &&
      dto.partialAmount &&
      exactNum(dto.partialAmount).isGreaterThan(0)
    ) {
      const advanceGateway = dto.gatewayCode || 'cash';
      const gateway = dto.gatewayCode
        ? await requireConfiguredGatewayInTx(tx, tenantId, dto.gatewayCode)
        : await findConfiguredGatewayInTx(tx, tenantId, advanceGateway);
      const advanceAccountId = await resolvePaymentAccountIdInTx(
        tx,
        tenantId,
        { accountId: dto.accountId, gatewayAccountId: gateway?.accountId },
      );
      await tx.query(
        `INSERT INTO "Payment" (tenant_id, id, "orderId", "gatewayCode",
           amount, "accountId", status, "verifiedAt", "verifiedBy", notes,
           "recordedAt", "createdAt")
         VALUES ($1,$2,$3,$4,$5::numeric,$6,'PAID'::"PaymentStatus",
           ${NOW_UTC},$7,'Advance payment collected during order creation',
           ${NOW_UTC},${NOW_UTC})`,
        [
          tenantId, randomUUID(), orderId, advanceGateway,
          persist(exactNum(dto.partialAmount)), advanceAccountId,
          ctx.userId ?? null,
        ],
      );
    }

    // Leg 20: checkoutLead CONVERTED by phone (unbounded; order
    // preserved exactly — second write wins for phone-matched).
    const phoneToClose =
      dto.guestPhone ||
      (created.customer as Row | null)?.phone;
    if (phoneToClose)
      await tx.query(
        `UPDATE "CheckoutLead" cl
         SET status = 'CONVERTED', "convertedOrderId" = $3,
             "convertedAt" = ${NOW_UTC}, "updatedAt" = ${NOW_UTC}
         WHERE cl.tenant_id = $1 AND cl.phone = $2 AND cl.status = 'PENDING'`,
        [tenantId, phoneToClose, orderId],
      );

    // Leg 21: coupon usedCount + usage row.
    if (couponRow) {
      const updated = await tx.query(
        `UPDATE "Coupon" c
         SET "usedCount" = c."usedCount" + 1, "updatedAt" = ${NOW_UTC}
         WHERE c.tenant_id = $1 AND c.id = $2 RETURNING c.id`,
        [tenantId, couponRow.id],
      );
      if (updated.length !== 1)
        throw codedError('P2025', 'Record to update not found (Coupon)');
      await tx.query(
        `INSERT INTO "CouponUsage" (tenant_id, id, "couponId", "orderId",
           "userId", discount, "usedAt")
         VALUES ($1,$2,$3,$4,$5,$6::numeric,${NOW_UTC})`,
        [
          tenantId, randomUUID(), couponRow.id, orderId,
          dto.customerId ||
            (dto.guestPhone && normalizePhone(dto.guestPhone)
              ? `guest:${normalizePhone(dto.guestPhone)}`
              : null),
          persist(effectiveDiscountMonetary),
        ],
      );
    }

    // Leg 22: automatic-discount audit rows.
    for (const app of autoDiscountByDiscount)
      await tx.query(
        `INSERT INTO "DiscountApplication" (tenant_id, id, "discountId",
           "orderId", amount, "createdAt")
         VALUES ($1,$2,$3,$4,$5::numeric,${NOW_UTC})`,
        [tenantId, randomUUID(), app.discountId, orderId, app.amount],
      );

    // Leg 23: stock loop (savepoint-contained shortfall legs).
    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      if (item.isManual) continue;
      if (ctx.allowStockShortfall && shortfallItems.has(index)) continue;
      const createdItem = createdItems[index];
      if (item.comboId) {
        const comboRows = await tx.query(
          `SELECT ci.id, ci."productId", ci."variantId", ci.quantity,
                  p."availabilityMode"::text AS "availabilityMode",
                  p."manageStock", p."syncManagedStock", p."warehouseId",
                  p.name
           FROM "ComboItem" ci
           JOIN "Product" p ON p.id = ci."productId" AND p.tenant_id = $1
           WHERE ci.tenant_id = $1 AND ci."comboId" = $2
           ORDER BY ci."createdAt" ASC, ci.id ASC`,
          [tenantId, item.comboId],
        );
        for (const ci of comboRows) {
          const resolvedVariantId =
            (ci.variantId as string | null) ||
            (item.comboSelection as Record<string, string> | null)?.[
              ci.productId as string
            ] ||
            null;
          const unitQty = ci.quantity as number;
          const totalQty = unitQty * item.quantity;
          const snapshotId = randomUUID();
          await tx.query(
            `INSERT INTO "OrderItemComboComponent" (tenant_id, id,
               "orderItemId", "comboItemId", "productId", "variantId",
               "unitQuantity", "totalQuantity", "managedStockReserved",
               "managedStockDeducted", "createdAt", "updatedAt")
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,false,false,${NOW_UTC},${NOW_UTC})`,
            [
              tenantId, snapshotId, createdItem.id, ci.id, ci.productId,
              resolvedVariantId, unitQty, totalQty,
            ],
          );
          if (
            !ctx.bornTerminal &&
            ci.availabilityMode === 'MANAGED_STOCK' &&
            ci.manageStock
          ) {
            const reserved = await this.shortfallLeg(
              tx,
              ctx.allowStockShortfall,
              'orders_create_combo_reserve',
              async () => {
                await operateManagedInTx(tx, tenantId, 'reserve', {
                  productId: ci.productId as string,
                  variantId: resolvedVariantId ?? undefined,
                  quantity: totalQty,
                  reference: `Order create: ${displayId}`,
                  performedBy: 'system',
                });
              },
              (msg) => noteShortfall(index, msg),
            );
            if (!reserved) continue;
            await tx.query(
              `UPDATE "OrderItemComboComponent" occ
               SET "managedStockReserved" = true, "updatedAt" = ${NOW_UTC}
               WHERE occ.tenant_id = $1 AND occ.id = $2`,
              [tenantId, snapshotId],
            );
          }
          if (
            !ctx.bornTerminal &&
            ci.availabilityMode === 'INVENTORY_CONTROLLED'
          ) {
            const imEnabled = await isInventoryManagementEnabledInTx(
              tx,
              tenantId,
            );
            if (imEnabled) {
              const decision = deps.resolveStockDecision(
                ci.availabilityMode as string,
                'reserve',
                imEnabled,
                (ci.syncManagedStock as boolean | null) ?? undefined,
              );
              if (decision.pi === 'allocate') {
                const cycleId = await this.ensureActiveCycle(
                  tx,
                  tenantId,
                  orderId,
                );
                const availability =
                  await physicalAvailabilityByWarehouseInTx(
                    tx,
                    tenantId,
                    ci.productId as string,
                    resolvedVariantId,
                  );
                const chosenWh = choosePhysicalWarehouseExact(
                  availability.byWarehouse,
                  ci.warehouseId as string | null,
                  totalQty,
                );
                if (!chosenWh) {
                  if (ctx.allowStockShortfall) {
                    noteShortfall(
                      index,
                      `Insufficient physical stock for "${ci.name}" in combo. Available: ${availability.totalAvailable}, needed: ${totalQty}.`,
                    );
                    continue;
                  }
                  throw new BadRequestException(
                    `Insufficient physical stock for "${ci.name}" in combo. Available: ${availability.totalAvailable}, needed: ${totalQty}.`,
                  );
                }
                await reserveAllocatedInTx(tx, tenantId, {
                  orderId,
                  cycleId,
                  comboComponentId: snapshotId,
                  productId: ci.productId as string,
                  variantId: resolvedVariantId ?? undefined,
                  warehouseId: chosenWh,
                  quantity: totalQty,
                });
              }
            }
          }
        }
      } else if (!ctx.bornTerminal) {
        await this.shortfallLeg(
          tx,
          ctx.allowStockShortfall,
          'orders_create_item_reserve',
          async () => {
            await this.resolveReserveInTx(tx, tenantId, ctx, {
              productId: item.productId,
              variantId: item.variantId,
              quantity: item.quantity,
              reference: displayId,
              orderId,
              orderItemId: createdItem.id as string,
            });
          },
          (msg) => noteShortfall(index, msg),
        );
      }
    }

    // Leg 24: late-shortfall flag/timeline append.
    if (
      ctx.allowStockShortfall &&
      stockShortfalls.length > validatedShortfallCount
    ) {
      const lateFlags = ingestFlags.includes('STOCK_SHORTFALL')
        ? ingestFlags
        : [...ingestFlags, 'STOCK_SHORTFALL'];
      const extraNotes = stockShortfalls
        .slice(validatedShortfallCount)
        .map((note) => ({
          status: ctx.initialStatus.name,
          timestamp: new Date().toISOString(),
          note: `Stock shortfall (order kept): ${note}`,
        }));
      if (lateFlags.length !== ingestFlags.length || extraNotes.length > 0) {
        const currentTimeline = Array.isArray(created.timeline)
          ? [...(created.timeline as unknown[])]
          : [];
        const nextTimeline = [...currentTimeline, ...extraNotes];
        const lateRecognition = recognitionPatchFromTimeline(nextTimeline);
        await tx.query(
          `UPDATE "Order" o
           SET "ingestFlags" = $3::text[], timeline = $4::jsonb,
               "firstDeliveredAt" = COALESCE($5::timestamp, o."firstDeliveredAt"),
               "revenueDate" = COALESCE($6::timestamp, o."revenueDate"),
               "revenueDateSource" = COALESCE($7, o."revenueDateSource"),
               "updatedAt" = ${NOW_UTC}
           WHERE o.tenant_id = $1 AND o.id = $2`,
          [
            tenantId, orderId, lateFlags, JSON.stringify(nextTimeline),
            wallTime(lateRecognition.firstDeliveredAt),
            wallTime(lateRecognition.revenueDate),
            lateRecognition.revenueDateSource ?? null,
          ],
        );
      }
    }

    // Legs 25/26: customer telemetry (guarded max) + address sync.
    if (created.customerId) {
      await tx.query(
        `UPDATE "CustomerProfile" cp
         SET "lastOrderAt" = $3::timestamp, "lastOrderIp" = $4,
             "updatedAt" = ${NOW_UTC}
         WHERE cp.tenant_id = $1 AND cp.id = $2
           AND (cp."lastOrderAt" IS NULL OR cp."lastOrderAt" < $3::timestamp)`,
        [
          tenantId, created.customerId,
          (created.createdAt as Date).toISOString().replace('Z', ''),
          ctx.clientIp || null,
        ],
      );
      await syncCustomerAddressesFromOrderInTx(tx, tenantId, {
        customerProfileId: created.customerId as string,
        shippingAddress: created.shippingAddress,
        billingAddress: created.billingAddress,
        orderId,
      });
    }

    // Leg 27: orderWithItems re-read + SKU freeze.
    const itemDetailRows = await tx.query(
      `SELECT oi.id, p.id AS "pId", p.name AS "pName", p.sku AS "pSku",
              cat.name AS "catName", c.id AS "cId", c.name AS "cName",
              v.id AS "vId", v.sku AS "vSku"
       FROM "OrderItem" oi
       LEFT JOIN "Product" p ON p.id = oi."productId" AND p.tenant_id = $1
       LEFT JOIN "Category" cat
         ON cat.id = p."categoryId" AND cat.tenant_id = $1
       LEFT JOIN "Combo" c ON c.id = oi."comboId" AND c.tenant_id = $1
       LEFT JOIN "ProductVariant" v
         ON v.id = oi."variantId" AND v.tenant_id = $1
       WHERE oi.tenant_id = $1 AND oi."orderId" = $2`,
      [tenantId, orderId],
    );
    const detailMap = new Map(itemDetailRows.map((r) => [r.id as string, r]));
    // Prisma orderWithItems shape: order scalars + items +
    // payments only (no customer/status include) — tracking
    // payload fallbacks read exactly that shape.
    const { customer: _customer, status: _status, items: _items, ...orderScalars } =
      created;
    const orderWithItems: Row = {
      ...orderScalars,
      items: createdItems.map((i) => {
        const d = detailMap.get(i.id as string);
        return {
          ...i,
          product: d?.pId
            ? {
                id: d.pId,
                name: d.pName,
                sku: d.pSku ?? null,
                category: d.catName ? { name: d.catName } : null,
              }
            : null,
          combo: d?.cId ? { id: d.cId, name: d.cName } : null,
          variant: d?.vId ? { id: d.vId, sku: d.vSku } : null,
        };
      }),
      payments: (
        await tx.query(
          `SELECT ${colsSql('pay', PAYMENT)} FROM "Payment" pay
           WHERE pay.tenant_id = $1 AND pay."orderId" = $2
           ORDER BY pay."createdAt" ASC, pay.id ASC`,
          [tenantId, orderId],
        )
      ).map((r) => mapRow(r, PAYMENT)),
    };
    for (const item of orderWithItems.items as Row[]) {
      const sku =
        (item.skuSnapshot as string | null) ||
        (item.variant as Row | null)?.sku ||
        (item.product as Row | null)?.sku;
      if (sku && !item.skuSnapshot) {
        item.skuSnapshot = sku;
        await tx.query(
          `UPDATE "OrderItem" oi SET "skuSnapshot" = $3
           WHERE oi.tenant_id = $1 AND oi.id = $2 AND oi."skuSnapshot" IS NULL`,
          [tenantId, item.id, sku],
        );
      }
    }

    // Legs 28/29: tracking capture (instant propagates;
    // OrderPlaced savepoint-isolated).
    const skipExternalTracking =
      ctx.isExternalIngest && ctx.internal?.skipPurchaseTracking === true;
    if (skipExternalTracking) {
      logger.log(
        `Skipping purchase tracking capture for external-store order ${orderId} (BR-24)`,
      );
    } else {
      const purchase = await deps.buildPurchaseCapture(orderWithItems);
      if (purchase) await captureTrackingInTx(tx, tenantId, purchase);
    }
    const instantFired =
      (ctx.preloadedPurchaseSettings['tracking_meta_purchase_mode'] ||
        'validated') === 'instant' ||
      (ctx.preloadedPurchaseSettings['tracking_tiktok_purchase_mode'] ||
        'validated') === 'instant';
    if (!instantFired && !skipExternalTracking) {
      await tx.query(`SAVEPOINT orders_create_order_placed`);
      try {
        const placed = await deps.buildOrderPlacedCapture(orderWithItems);
        if (placed) await captureTrackingInTx(tx, tenantId, placed);
        await tx.query(`RELEASE SAVEPOINT orders_create_order_placed`);
      } catch (err) {
        try {
          await tx.query(`ROLLBACK TO SAVEPOINT orders_create_order_placed`);
          await tx.query(`RELEASE SAVEPOINT orders_create_order_placed`);
        } catch {
          /* savepoint absent — tx already aborted by caller error */
          throw err;
        }
        logger.error(
          `Failed to capture OrderPlaced snapshot for order ${orderId}:`,
          err instanceof Error ? err.stack : String(err),
        );
      }
    }

    return created;
  }

  /**
   * allowStockShortfall reserve leg (design §3.1): JS-thrown
   * shortfall keeps partial rows (RELEASE), PG error rolls back
   * to the savepoint so the ingest tx survives; either way the
   * shortfall is noted once. Without shortfall allowance the leg
   * runs bare and errors propagate.
   */
  private async shortfallLeg(
    tx: Tx,
    allowStockShortfall: boolean,
    savepoint: string,
    run: () => Promise<void>,
    note: (msg: string) => void,
  ): Promise<boolean> {
    if (!allowStockShortfall) {
      await run();
      return true;
    }
    await tx.query(`SAVEPOINT ${savepoint}`);
    try {
      await run();
      await tx.query(`RELEASE SAVEPOINT ${savepoint}`);
      return true;
    } catch (err) {
      if (isPgError(err)) {
        await tx.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        await tx.query(`RELEASE SAVEPOINT ${savepoint}`);
      } else {
        await tx.query(`RELEASE SAVEPOINT ${savepoint}`);
      }
      note(err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  private async ensureActiveCycle(
    tx: Tx,
    tenantId: string,
    orderId: string,
  ): Promise<string> {
    const existing = await tx.query(
      `SELECT osc.id FROM "OrderStockCycle" osc
       WHERE osc.tenant_id = $1 AND osc."orderId" = $2
         AND osc.status = 'ACTIVE' LIMIT 1`,
      [tenantId, orderId],
    );
    if (existing[0]) return existing[0].id as string;
    const cycleId = randomUUID();
    await tx.query(
      `INSERT INTO "OrderStockCycle" (tenant_id, id, "orderId", status,
         "createdAt", "updatedAt")
       VALUES ($1,$2,$3,'ACTIVE',${NOW_UTC},${NOW_UTC})`,
      [tenantId, cycleId, orderId],
    );
    return cycleId;
  }

  /** resolveAndApplyStock('reserve') SQL twin (create path only). */
  private async resolveReserveInTx(
    tx: Tx,
    tenantId: string,
    ctx: OrdersCreateContext,
    params: {
      productId?: string | null;
      variantId?: string | null;
      quantity: number;
      reference: string;
      orderId: string;
      orderItemId: string;
    },
  ): Promise<void> {
    if (!params.productId) return;
    const productRows = await tx.query(
      `SELECT p."availabilityMode"::text AS "availabilityMode",
              p."warehouseId", p."syncManagedStock"
       FROM "Product" p WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
      [tenantId, params.productId],
    );
    const product = productRows[0];
    const imEnabled = await isInventoryManagementEnabledInTx(tx, tenantId);
    const decision = ctx.deps.resolveStockDecision(
      product?.availabilityMode as string | undefined,
      'reserve',
      imEnabled,
      (product?.syncManagedStock as boolean | null) ?? undefined,
    );
    let wh = (product?.warehouseId as string | null) ?? undefined;
    if (!wh && decision.pi !== 'skip') {
      const firstStock = await tx.query(
        `SELECT pi."warehouseId" FROM "PhysicalInventory" pi
         WHERE pi.tenant_id = $1 AND pi."productId" = $2
           AND pi."variantId" IS NOT DISTINCT FROM $3
         ORDER BY pi.id ASC LIMIT 1`,
        [tenantId, params.productId, params.variantId || null],
      );
      if (firstStock[0]) wh = firstStock[0].warehouseId as string;
    }
    if (decision.ms !== 'skip') {
      const shouldApplyMs =
        !decision.msConditionalOnSync || product?.syncManagedStock;
      if (shouldApplyMs) {
        await operateManagedInTx(tx, tenantId, decision.ms as 'reserve', {
          productId: params.productId,
          variantId: params.variantId || undefined,
          quantity: params.quantity,
          reference: params.reference,
          performedBy: undefined,
        });
        if (decision.ms === 'reserve')
          await tx.query(
            `UPDATE "OrderItem" oi SET "managedStockReserved" = true
             WHERE oi.tenant_id = $1 AND oi.id = $2`,
            [tenantId, params.orderItemId],
          );
      }
    }
    if (decision.pi === 'allocate') {
      const cycleId = await this.ensureActiveCycle(tx, tenantId, params.orderId);
      const alreadyReserved = await hasExistingPhysicalReservationInTx(
        tx,
        tenantId,
        params.orderId,
        params.orderItemId,
        undefined,
        cycleId,
      );
      if (!alreadyReserved) {
        const availability = await physicalAvailabilityByWarehouseInTx(
          tx,
          tenantId,
          params.productId,
          params.variantId,
        );
        if (availability.rowCount === 0)
          throw new BadRequestException(
            `Insufficient physical stock. No physical inventory record found.`,
          );
        const chosen = choosePhysicalWarehouseExact(
          availability.byWarehouse,
          wh,
          params.quantity,
        );
        if (!chosen)
          throw new BadRequestException(
            `Insufficient physical stock. Available: ${availability.totalAvailable}, needed: ${params.quantity}.`,
          );
        await reserveAllocatedInTx(tx, tenantId, {
          orderId: params.orderId,
          cycleId,
          orderItemId: params.orderItemId,
          productId: params.productId,
          variantId: params.variantId ?? undefined,
          warehouseId: chosen,
          quantity: params.quantity,
        });
      }
    }
  }
}

/**
 * Packet26-D selection ('orders.create', flag OFF; registry
 * requires discounts.evaluate + tracking.capture so the closure
 * cannot enable before its leaves). Default off / unwired flags
 * = Prisma; enabled but no DatabaseService wired throws, never
 * silent fallback.
 */
export function selectOrdersCreate(
  flags: ClosureFlagsService | undefined,
  repository: OrdersCreateDrizzleRepository | undefined,
): { repository: OrdersCreateDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled('orders.create', tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "orders.create" is enabled but DatabaseService is not wired ' +
        'into OrdersModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}
