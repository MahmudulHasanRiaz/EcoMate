import { randomUUID } from 'node:crypto';
import { KnownRequestError } from '../database/shared-types';
import { Decimal } from '../database/shared-types';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import type { TenantTx } from '../database/database.types';
import { normalizePhone } from '../common/utils/phone-utils';
import {
  addMoney,
  divMoney,
  money,
  mulMoney,
  roundMoney,
  subMoney,
  type MoneyValue,
} from '../common/finance/money';
import { extractScanIdentifier } from '../scanner/scanner-resolver';
import { phoneSpellings } from './order-search';

/**
 * Drizzle read path for orders (packet10, dual-path flag-off,
 * products pattern). Covers the SAFE pure-read slice only —
 * money-adjacent reads, never money/stock mutation:
 * - findAll: offset list + count + status groupBy, every
 *   filter (trash/kind/exchangeScope/search/status/payment/
 *   courier/store/channel/showroom/marketing/assignee/date)
 *   and the list include (customer select, status full,
 *   items + product select, payments full, shipment full,
 *   showroom/assignee/exchangeOf/returnOf selects, editLock
 *   full + user select, latest dispatch, _count returns/
 *   exchanges). Meta shaping stays in the service.
 * - findMyOrders / findMyOrderById: customer-scoped list and
 *   detail (status/items+product/payments(+verifier)/
 *   shipment/dispatchLogs/dispatches).
 * - bulkOrders: id-set read with items+product+variant
 *   (+attribute values full chain), payments, dispatches.
 * - getRemainingFulfillmentOrder: order + items + dispatches
 *   behind the remaining-fulfillment derivation (the maths
 *   stays in the service, shared by both paths).
 * - staffProfiles: the getStaff profile read (central org
 *   membership resolution stays in the service).
 * - findByPhone / findByDisplayId / findByViewToken: the
 *   public tracking selects (PUBLIC_DISPLAY_SELECT /
 *   PUBLIC_TOKEN_SELECT shapes; DTO redaction stays in the
 *   service on both paths).
 * - Staff-performance reads: employees page + count,
 *   profiles by central id, staff events / assigned orders
 *   in range, handled-order details, drilldown event/
 *   assigned id sets + drilldown orders, and the drilldown's
 *   employee->profile resolution. Aggregation/cohort maths
 *   stays in OrderStaffPerformanceService, shared.
 *
 * Packet14 expansion (same closure, flag still OFF): findOne
 * deep detail (id + displayId fallback, customer/status/
 * shipment/showroom/assignee, items+product(+category)/combo/
 * variant(+product active variants + attribute chains),
 * payments+verifier, dispatchLogs/dispatches, returnOf/
 * returnOrders+status, received returns, editLock+user,
 * exchangeOf+status+items+product/variant selects; Decimal
 * exact ::text -> Prisma.Decimal) + legacy timeline-actor and
 * payment-recorder user lookups. Phone-block states stay on
 * BlockedEntriesService (other module) on both paths.
 *
 * EXCLUSIONS — deliberately NOT converted, stay on Prisma:
 * - Every write and every read inside a write closure:
 *   create/updateOrder/addNote/updateStatus/partial-return/
 *   payment proof+verify/addItem/removeItem/bulk status/
 *   dispatch/assign, rotateViewToken, cancelByCustomer,
 *   trash/restore/backfill, transitions and their side
 *   effects, stock verification/application, display-id
 *   minting, referral/commission/journal/COD-alert hooks,
 *   tracking-event builders, edit-lock claim/heartbeat
 *   (exactly-once/lease), order-others (tracking payload
 *   projection), staff-event recording + backfill and the
 *   employee resolution inside it. No stock or money write,
 *   no exactly-once claim is touched by this batch.
 * - getDefaultOfficeNote: read inside the create closure.
 *
 * Why parameterized pure SQL on tx.query instead of the
 * Drizzle query builder: Boss's SQL-first principle
 * (DECISIONS.md, PLAN-v3 §1.5) — $1-placeholder SQL is the
 * shared truth a future Rust/SQLx service reuses verbatim,
 * and it gives exact control over the shape traps here:
 * tenant_id -> tenantId, TIMESTAMP(3) without time zone
 * (`AT TIME ZONE 'UTC'` reproduces Prisma's wall-time-as-UTC
 * reading on any host TZ), enum labels pinned ::text, the
 * Decimal columns, JSONB passthrough (pg parses to the same
 * JS values Prisma returns; SQL NULL and JSON 'null' both
 * read back as JS null, as on the Prisma path), String[]
 * ingestFlags passthrough, and parent-first bounded child
 * queries (= ANY($ids), never a relational deep join /
 * deep-OFFSET JSON trap, never N+1).
 *
 * Column specs below are generated from prisma/schema.prisma
 * scalar fields in model order (tenantId first, as Prisma
 * returns it) and checked in; a schema change to a covered
 * model must update its spec in the same change or the
 * golden diff fails. Kinds: v verbatim, d/D Decimal
 * (non-null/nullable), t/T DateTime, j Json, e enum.
 *
 * DECIMAL / MONEY — read-only, prep-only, golden proof owed
 * (products/coupons precedent): every Decimal column
 * (Order subtotal/shippingCharge/discount/autoDiscount/
 * total/partialAmount/shippingCost/exchangedCreditAmount/
 * settlementDelta, OrderItem price/addonAmount/
 * addonCostAmount/costSnapshot, Payment amount/feeAmount/
 * appliedCreditAmount, Dispatch courierAmount, variant
 * price/salePrice/standardCost, Employee salary) is pinned
 * ::text in SQL and mapped through `new Prisma.Decimal(v)`
 * — the identical class Prisma itself returns, with
 * identical JSON, built from the exact decimal string,
 * never a float. Nullable Decimals map SQL NULL -> null,
 * never Decimal(0). No arithmetic happens here; the
 * service-side Number(total) derivations are unchanged on
 * both paths. Unit tests prove mapping/JSON equivalence
 * locally; the golden/equivalence proof (DEC-22) must pass
 * before 'orders.reads' is enabled anywhere. Flag-off is
 * the containment until then; flipping it off is the
 * rollback.
 *
 * Filter semantics mirror the Prisma where-builder, with
 * deliberate literal-match deviations (media/products
 * precedent): search contains is ILIKE with %, _ and \
 * escaped (ESCAPE '\') so a term can never widen the match
 * — Prisma's contains leaves %/_ as LIKE wildcards.
 * Phone search keeps the exact-spellings / digits-core
 * rules of order-search.ts (shared helpers, not a copy).
 * findByDisplayId equals-insensitive is an escaped exact
 * ILIKE. Enum filter values bind with an explicit enum
 * cast, so an invalid value is a Postgres error where
 * Prisma raised a validation error (error shape differs;
 * valid values behave identically). Sort column/direction
 * resolve through a fixed whitelist (Order scalar fields,
 * asc/desc); anything else throws instead of reaching SQL
 * (Prisma likewise rejected unknown sort keys). Deliberate
 * stabilisations inside previously-unspecified Prisma
 * order: list rows get an id tiebreaker, items/payments by
 * (createdAt, id), dispatches/dispatchLogs latest-first by
 * (createdAt, id) desc, attribute values by (attributeId,
 * sortOrder, id). Specified orderings keep their exact
 * Prisma keys.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the
 * tx-local app.tenant_id GUC (RLS FORCE + tenant_isolation
 * policy) AND every query/subquery/join carries an explicit
 * tenant_id = $1 predicate, so a cross-tenant customer/
 * status/item/payment/dispatch can never surface through
 * an include (a corrupt cross-tenant FK target reads as
 * null/empty, as it does under Prisma + RLS). The tenantId
 * argument must come from requireTenantId() (validated
 * request context), never from request input. Note the
 * Prisma path has NO tenant filter in the query itself —
 * it relies on RLS alone; the explicit predicates here only
 * narrow to the same rows. Public lookups (phone/displayId/
 * viewToken) run under the same tenant context the Prisma
 * path's RLS relied on; no tenant is ever taken from the
 * lookup input.
 *
 * Failure contract: errors surface to the caller. There is
 * no silent fallback to Prisma on a Drizzle error —
 * flipping the 'orders.reads' closure flag off is the
 * rollback. Selection lives in OrdersService /
 * OrderStaffPerformanceService via ClosureFlagsService;
 * this repository is flag-agnostic.
 */

export type ColKind = 'v' | 'd' | 'D' | 't' | 'T' | 'j' | 'e';
export type ColSpec = readonly [field: string, column: string, kind: ColKind];

export function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}

/**
 * Escape LIKE/ILIKE metacharacters so search text matches
 * literally (skill: mode 'insensitive' = ILIKE + escaped
 * % _ \).
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Exact decimal string -> Prisma.Decimal (see money note in
 * the header). Anything else (number included) is a contract
 * breach and throws rather than routing money through a float.
 */
export function toPrismaDecimal(value: unknown): Decimal {
  if (Decimal.isDecimal(value)) return value;
  if (typeof value !== 'string') {
    throw new Error(
      `Expected DECIMAL wire value as string, got ${typeof value}; ` +
        'refusing to map money through a non-string value',
    );
  }
  return new Decimal(value);
}

/** Nullable Decimal column: SQL NULL -> null, never Decimal(0). */
export function toNullablePrismaDecimal(value: unknown): Decimal | null {
  return value === null || value === undefined ? null : toPrismaDecimal(value);
}

/** SELECT column list for alias, in spec (Prisma model) order. */
export function colsSql(alias: string, spec: readonly ColSpec[], prefix = ''): string {
  return spec
    .map(([field, column, kind]) => {
      const col = `${alias}."${column}"`;
      const as = `"${prefix}${field}"`;
      if (kind === 'd' || kind === 'D' || kind === 'e') {
        return `${col}::text AS ${as}`;
      }
      if (kind === 't' || kind === 'T') {
        return `(${col} AT TIME ZONE 'UTC') AS ${as}`;
      }
      return `${col} AS ${as}`;
    })
    .join(', ');
}

/** Map one raw tx.query row to the exact Prisma scalar shape. */
export function mapSpecRow(
  row: Record<string, unknown>,
  spec: readonly ColSpec[],
  prefix = '',
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [field, , kind] of spec) {
    const value = row[`${prefix}${field}`];
    if (kind === 'd') out[field] = toPrismaDecimal(value);
    else if (kind === 'D') out[field] = toNullablePrismaDecimal(value);
    else if (kind === 't') out[field] = toDate(value);
    else if (kind === 'T') {
      out[field] = value === null || value === undefined ? null : toDate(value);
    } else if (kind === 'j') out[field] = value ?? null;
    else out[field] = value ?? null;
  }
  return out;
}

/** Joined row or null when the LEFT JOIN found no tenant row. */
function mapJoined(
  row: Record<string, unknown>,
  spec: readonly ColSpec[],
  prefix: string,
): Record<string, unknown> | null {
  if (row[`${prefix}id`] === null || row[`${prefix}id`] === undefined) {
    return null;
  }
  return mapSpecRow(row, spec, prefix);
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

export const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;
export function wallTime(d: Date): string {
  return d.toISOString().replace('Z', '');
}
export function codedError(code: string, message: string): Error {
  return new KnownRequestError(message, {
    code,
    clientVersion: 'packet19e',
  });
}
export function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505')
    throw codedError('P2002', 'Unique constraint failed (Orders)');
  if (code === '23503')
    throw codedError('P2003', 'Foreign key constraint failed (Orders)');
  throw err;
}

/**
 * Packet19-E write selection ('orders.writes', flag OFF;
 * registry entry + DRIZZLE_CLOSURE_ORDERS_WRITES companions
 * proposed for the integration packet, cast goes away then).
 * Default off / unwired flags = Prisma; enabled but no
 * DatabaseService wired throws (never silent fallback).
 */
export function selectOrdersWrites(
  flags: ClosureFlagsService | undefined,
  repository: OrdersDrizzleRepository | undefined,
): { repository: OrdersDrizzleRepository; tenantId: string } {
  
  const tenantId = getTenantContext()?.tenantId;
  
  if (!repository) {
    throw new Error(
      'Closure "orders.writes" is enabled but DatabaseService is not wired ' +
        'into OrdersModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

/**
 * Packet24-A REFUSAL — 'orders.create' owning closure NOT
 * converted (assessed, unsafe to split, no flag proposed for
 * registry until prerequisites land). LANDED packet26-D:
 * orders-create-drizzle.repository.ts (whole-tx, flag OFF,
 * registry requires discounts.evaluate + tracking.capture);
 * the census below is the historical record it was built from.
 * create() is 2,231 lines
 * (orders.service.ts:2108-4338); its exactly-once tx is
 * 1,608 lines (:2679-4286) with 33 direct tx.* sites over 17
 * models (order+items nested create, payment, coupon+
 * couponUsage, discountApplication, checkoutLead x2,
 * orderItemComboComponent, orderStockCycle, customerProfile,
 * marketingSession, shipping/warehouse/settings reads) PLUS
 * in-tx legs owned by OTHER modules that have no SQL InTx
 * leaf, so the whole tx cannot run in one withTenant tx
 * without either splitting exactly-once across pools or
 * duplicating foreign-module logic inside orders:
 *  1. DiscountsService.evaluateForCart(dto, tx) (:3261) —
 *     SQL InTx leaf LANDED packet25-A ('discounts.evaluate',
 *     evaluateForCartDrizzle/evaluateForCartInTx, tenant-
 *     predicated lock, rules read in-tx); packet26-A made it
 *     exact-money (bignumber, STRING amounts fixed 2dp,
 *     rounding-once HALF_UP per line, lines/byDiscount/total
 *     reconciling; standalone pinned divergence 50% of 4.27
 *     -> 2.14 vs Prisma float 2.13). orders.create must
 *     require that closure and call the leaf on its TenantTx.
 *  2. CustomerAddressService.syncFromOrder(tx) (:4192) —
 *     SQL InTx leaf LANDED packet25-B
 *     (syncCustomerAddressesFromOrderInTx, no key of its own;
 *     owning closure flag governs; POS sale twin deduped onto
 *     it packet25 integration).
 *  3. TrackingCaptureService.capture(payload, tx) via
 *     firePurchaseInstant/fireOrderPlacedEvent (:4248/:4266)
 *     — capture ledger SQL InTx leaf LANDED packet25-C
 *     ('tracking.capture', captureTrackingInTx); wrapper
 *     eligibility/config/ctx reads LANDED packet26-B as
 *     precompute-before-tx + pass-in (order-tracking-
 *     precompute.ts, packet25-D §4C): create() precomputes the
 *     bundle, firePurchaseInstant/fireOrderPlacedEvent consume
 *     it with no outside-the-tx Prisma reads, always-eligible
 *     quirk (uncommitted order invisible to the gate) pinned
 *     verbatim, config failure rethrown at the in-tx point.
 * Stock legs ARE unblocked by packet23 leaf
 * (operateManagedInTx, reserveAllocatedInTx in
 * stock-write-drizzle.repository.ts) + packet26-C stock-read
 * leaves (isInventoryManagementEnabledInTx,
 * hasExistingPhysicalReservationInTx,
 * physicalAvailabilityByWarehouseInTx in
 * stock/stock-read-drizzle.ts) + packet26-C gateway leaves
 * (find/requireConfiguredGatewayInTx,
 * resolvePaymentAccountIdInTx + asset reads in
 * payments/payment-account-drizzle.ts) — legs 19/23 SQL gaps
 * closed, no keys, no live callers, flag OFF. Catch-and-continue shortfall legs
 * (allowStockShortfall, :4025/:4123) need SAVEPOINT-per-leg
 * on the Drizzle path (packet23 staff-event precedent).
 * Pre-tx autocommit writes (findOrCreateCustomer,
 * customerProfile.create, linkPhones) and post-tx legs
 * (journal/referral/COD-alert/marketing/analytics) sit
 * outside the tx today and would stay shared. Coupon lock
 * SQL (:3292) has NO tenant predicate (unique is
 * (tenantId,code)) — Drizzle path must add tenant_id=$1,
 * a pinned hardening divergence. Packet25 integration
 * REFUSED again (honest census, PACKET-25-REPORT.md): leaf A
 * amounts are float round2 numbers (50% of 4.27 -> 2.13, exact
 * HALF_UP 2.14), so exact-money (DEC-13) orders.create cannot
 * consume it — design §4/§8 refuse-on-number-amounts; leaf C
 * wrapper precompute landed packet26-B (above). Gateway-
 * helper + stock-read SQL gaps (design legs 19/23) LANDED
 * packet26-C (leaves above).
 * Prerequisites landed packet26-A/B/C (exact discount amounts,
 * tracking precompute, gateway/stock-read leaves); packet26-D
 * converted the whole tx under key 'orders.create' with
 * embedded-PG golden (packet26d-orders-create.golden.spec.ts):
 * zero-diff vs Prisma shape, tenant isolation, parallel creates
 * (counter uniqueness, stock race, coupon cap race), rollback
 * (no burned displayId, no partial stock/coupon/tracking).
 */

/**
 * Packet23-B harder-write selection (granular keys, flag OFF;
 * registry/env companions land in coordinator integration,
 * cast until then): 'orders.update' (non-item/customer/
 * payment updateOrder slice + manual add/remove item) and
 * 'orders.status-transition' (non-stock status targets +
 * submitPaymentProof). Never the coarse 'orders.writes'
 * cohort. Enabled-but-unwired throws, never silent Prisma.
 */
export function selectOrdersHarder(
  flags: ClosureFlagsService | undefined,
  repository: OrdersDrizzleRepository | undefined,
  key: 'orders.update' | 'orders.status-transition',
): { repository: OrdersDrizzleRepository; tenantId: string } {
  
  const tenantId = getTenantContext()?.tenantId;
  
  if (!repository) {
    throw new Error(
      `Closure "${key}" is enabled but DatabaseService is not wired ` +
        'into OrdersModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

type Tx = Pick<TenantTx, 'query'>;
type Row = Record<string, unknown>;

/** Bind helper: params[0] is always the tenant id ($1). */
class Params {
  readonly values: unknown[];
  constructor(tenantId: string) {
    this.values = [tenantId];
  }
  bind(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }
}
const ORDER_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['displayId', 'displayId', 'v'],
  ['kind', 'kind', 'e'],
  ['returnOfOrderId', 'returnOfOrderId', 'v'],
  ['exchangeOfOrderId', 'exchangeOfOrderId', 'v'],
  ['exchangeScope', 'exchangeScope', 'v'],
  ['returnedAt', 'returnedAt', 'T'],
  ['firstDeliveredAt', 'firstDeliveredAt', 'T'],
  ['revenueDate', 'revenueDate', 'T'],
  ['revenueDateSource', 'revenueDateSource', 'v'],
  ['stockRestored', 'stockRestored', 'v'],
  ['customerId', 'customerId', 'v'],
  ['statusId', 'statusId', 'v'],
  ['subtotal', 'subtotal', 'd'],
  ['shippingCharge', 'shippingCharge', 'd'],
  ['discount', 'discount', 'd'],
  ['discountType', 'discountType', 'v'],
  ['autoDiscount', 'autoDiscount', 'd'],
  ['autoDiscountBreakdown', 'autoDiscountBreakdown', 'j'],
  ['total', 'total', 'd'],
  ['shippingAddress', 'shippingAddress', 'j'],
  ['billingAddress', 'billingAddress', 'j'],
  ['customerNotes', 'customerNotes', 'v'],
  ['officeNotes', 'officeNotes', 'v'],
  ['courierService', 'courierService', 'e'],
  ['courierConsignmentId', 'courierConsignmentId', 'v'],
  ['courierTrackingCode', 'courierTrackingCode', 'v'],
  ['courierStatus', 'courierStatus', 'v'],
  ['assignedToId', 'assignedToId', 'v'],
  ['assignedAt', 'assignedAt', 'T'],
  ['timeline', 'timeline', 'j'],
  ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'],
  ['guestName', 'guestName', 'v'],
  ['guestPhone', 'guestPhone', 'v'],
  ['secondaryPhone', 'secondaryPhone', 'v'],
  ['customerEmail', 'customerEmail', 'v'],
  ['customerPhone', 'customerPhone', 'v'],
  ['customerFirstName', 'customerFirstName', 'v'],
  ['customerLastName', 'customerLastName', 'v'],
  ['customerCity', 'customerCity', 'v'],
  ['customerState', 'customerState', 'v'],
  ['customerZip', 'customerZip', 'v'],
  ['customerCountry', 'customerCountry', 'v'],
  ['paymentOptionType', 'paymentOptionType', 'e'],
  ['source', 'source', 'e'],
  ['salesChannel', 'salesChannel', 'e'],
  ['sourcePlatform', 'sourcePlatform', 'v'],
  ['sourceType', 'sourceType', 'v'],
  ['sourceEntity', 'sourceEntity', 'v'],
  ['channel', 'channel', 'e'],
  ['channelEntity', 'channelEntity', 'v'],
  ['sourceSlug', 'sourceSlug', 'v'],
  ['acquisitionType', 'acquisitionType', 'e'],
  ['channelMappedAt', 'channelMappedAt', 'T'],
  ['posSessionId', 'posSessionId', 'v'],
  ['idempotencyKey', 'idempotencyKey', 'v'],
  ['paymentStatus', 'paymentStatus', 'e'],
  ['paymentProof', 'paymentProof', 'j'],
  ['partialAmount', 'partialAmount', 'D'],
  ['viewToken', 'viewToken', 'v'],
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
  ['ipAddress', 'ipAddress', 'v'],
  ['userAgent', 'userAgent', 'v'],
  ['attribution', 'attribution', 'j'],
  ['salesChannelType', 'salesChannelType', 'e'],
  ['showroomId', 'showroomId', 'v'],
  ['marketingChannel', 'marketingChannel', 'e'],
  ['storeId', 'storeId', 'v'],
  ['externalOrderId', 'externalOrderId', 'v'],
  ['ingestFlags', 'ingestFlags', 'v'],
  ['storeMetadata', 'storeMetadata', 'j'],
];

const ORDER_ITEM_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['orderId', 'orderId', 'v'],
  ['productId', 'productId', 'v'],
  ['variantId', 'variantId', 'v'],
  ['comboId', 'comboId', 'v'],
  ['comboSelection', 'comboSelection', 'j'],
  ['customization', 'customization', 'j'],
  ['addonAmount', 'addonAmount', 'D'],
  ['addonCostAmount', 'addonCostAmount', 'D'],
  ['quantity', 'quantity', 'v'],
  ['price', 'price', 'd'],
  ['costSnapshot', 'costSnapshot', 'D'],
  ['costType', 'costType', 'v'],
  ['isManual', 'isManual', 'v'],
  ['manualName', 'manualName', 'v'],
  ['skuSnapshot', 'skuSnapshot', 'v'],
  ['managedStockReserved', 'managedStockReserved', 'v'],
  ['managedStockDeducted', 'managedStockDeducted', 'v'],
  ['sourceWarehouseId', 'sourceWarehouseId', 'v'],
  ['sourceOrderItemId', 'sourceOrderItemId', 'v'],
  ['createdAt', 'createdAt', 't'],
];

const PAYMENT_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['orderId', 'orderId', 'v'],
  ['gatewayCode', 'gatewayCode', 'v'],
  ['accountId', 'accountId', 'v'],
  ['amount', 'amount', 'd'],
  ['transactionId', 'transactionId', 'v'],
  ['providerPaymentId', 'providerPaymentId', 'v'],
  ['screenshot', 'screenshot', 'v'],
  ['account', 'account', 'v'],
  ['recordedBy', 'recordedBy', 'v'],
  ['submittedBy', 'submittedBy', 'v'],
  ['recordedAt', 'recordedAt', 't'],
  ['status', 'status', 'e'],
  ['verifiedBy', 'verifiedBy', 'v'],
  ['verifiedAt', 'verifiedAt', 'T'],
  ['verificationSource', 'verificationSource', 'v'],
  ['notes', 'notes', 'v'],
  ['feeAmount', 'feeAmount', 'D'],
  ['sourceOrderId', 'sourceOrderId', 'v'],
  ['appliedCreditAmount', 'appliedCreditAmount', 'D'],
  ['sourcePaymentId', 'sourcePaymentId', 'v'],
  ['journalEntryId', 'journalEntryId', 'v'],
  ['reversalJournalEntryId', 'reversalJournalEntryId', 'v'],
  ['createdAt', 'createdAt', 't'],
];

const SHIPMENT_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['orderId', 'orderId', 'v'],
  ['trackingNo', 'trackingNo', 'v'],
  ['courier', 'courier', 'v'],
  ['status', 'status', 'v'],
  ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'],
];

const DISPATCH_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['orderId', 'orderId', 'v'],
  ['courier', 'courier', 'e'],
  ['courierInvoiceRef', 'courierInvoiceRef', 'v'],
  ['consignmentId', 'consignmentId', 'v'],
  ['trackingCode', 'trackingCode', 'v'],
  ['trackingUrl', 'trackingUrl', 'v'],
  ['status', 'status', 'e'],
  ['courierStatus', 'courierStatus', 'v'],
  ['courierStatusAt', 'courierStatusAt', 'T'],
  ['courierAmount', 'courierAmount', 'D'],
  ['courierCancelRef', 'courierCancelRef', 'v'],
  ['courierCancelAt', 'courierCancelAt', 'T'],
  ['courierCancelResponse', 'courierCancelResponse', 'j'],
  ['courierCancelMode', 'courierCancelMode', 'e'],
  ['panelCancelConfirmedAt', 'panelCancelConfirmedAt', 'T'],
  ['panelCancelConfirmedBy', 'panelCancelConfirmedBy', 'v'],
  ['credentialSetId', 'credentialSetId', 'v'],
  ['courierStoreShopId', 'courierStoreShopId', 'v'],
  ['lastSyncedAt', 'lastSyncedAt', 'T'],
  ['handedOverAt', 'handedOverAt', 'T'],
  ['pickedUpAt', 'pickedUpAt', 'T'],
  ['deliveredAt', 'deliveredAt', 'T'],
  ['productMapping', 'productMapping', 'j'],
  ['notes', 'notes', 'v'],
  ['flaggedAt', 'flaggedAt', 'T'],
  ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'],
];

const DISPATCH_LOG_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['orderId', 'orderId', 'v'],
  ['courier', 'courier', 'v'],
  ['status', 'status', 'v'],
  ['message', 'message', 'v'],
  ['requestPayload', 'requestPayload', 'j'],
  ['responsePayload', 'responsePayload', 'j'],
  ['consignmentId', 'consignmentId', 'v'],
  ['trackingCode', 'trackingCode', 'v'],
  ['createdAt', 'createdAt', 't'],
];

const ORDER_STATUS_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['name', 'name', 'v'],
  ['color', 'color', 'v'],
  ['nextStatuses', 'nextStatuses', 'j'],
  ['isInitial', 'isInitial', 'v'],
  ['isFinal', 'isFinal', 'v'],
  ['sortOrder', 'sortOrder', 'v'],
  ['createdAt', 'createdAt', 't'],
];

const EDIT_LOCK_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['orderId', 'orderId', 'v'],
  ['userId', 'userId', 'v'],
  ['acquiredAt', 'acquiredAt', 't'],
  ['heartbeatAt', 'heartbeatAt', 't'],
  ['expiresAt', 'expiresAt', 't'],
];

const VARIANT_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['productId', 'productId', 'v'],
  ['sku', 'sku', 'v'],
  ['sortOrder', 'sortOrder', 'v'],
  ['price', 'price', 'D'],
  ['salePrice', 'salePrice', 'D'],
  ['managedStockQuantity', 'stock', 'v'],
  ['standardCost', 'standardCost', 'D'],
  ['image', 'image', 'v'],
  ['images', 'images', 'j'],
  ['isActive', 'isActive', 'v'],
  ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'],
  ['reservedStock', 'reservedStock', 'v'],
  ['warehouseId', 'warehouseId', 'v'],
  ['binLocationId', 'binLocationId', 'v'],
];

const EMPLOYEE_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['betterAuthUserId', 'betterAuthUserId', 'v'],
  ['employeeId', 'employeeId', 'v'],
  ['departmentId', 'departmentId', 'v'],
  ['designationId', 'designationId', 'v'],
  ['accessPresetId', 'accessPresetId', 'v'],
  ['reportingToId', 'reportingToId', 'v'],
  ['employmentType', 'employmentType', 'e'],
  ['status', 'status', 'e'],
  ['joiningDate', 'joiningDate', 't'],
  ['exitDate', 'exitDate', 'T'],
  ['salary', 'salary', 'D'],
  ['bankAccountNo', 'bankAccountNo', 'v'],
  ['bankName', 'bankName', 'v'],
  ['profilePictureUrl', 'profilePictureUrl', 'v'],
  ['notes', 'notes', 'v'],
  ['dateOfBirth', 'dateOfBirth', 'T'],
  ['gender', 'gender', 'e'],
  ['nationality', 'nationality', 'v'],
  ['nidNumber', 'nidNumber', 'v'],
  ['presentAddress', 'presentAddress', 'v'],
  ['permanentAddress', 'permanentAddress', 'v'],
  ['emergencyContactName', 'emergencyContactName', 'v'],
  ['emergencyContactPhone', 'emergencyContactPhone', 'v'],
  ['emergencyContactRelation', 'emergencyContactRelation', 'v'],
  ['confirmationDate', 'confirmationDate', 'T'],
  ['exitReason', 'exitReason', 'v'],
  ['attendanceMethod', 'attendanceMethod', 'e'],
  ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'],
];

/** Map one raw order row to the exact Prisma Order shape. */
export function mapOrderRow(row: Row): Row {
  return mapSpecRow(row, ORDER_SPEC);
}

/** Customer select of the list/bulk includes. */
const CUSTOMER_SELECT_SPEC: ColSpec[] = [
  ['id', 'id', 'v'],
  ['name', 'name', 'v'],
  ['email', 'email', 'v'],
  ['phone', 'phone', 'v'],
];

/** Showroom (Warehouse) select of the list include. */
const SHOWROOM_SELECT_SPEC: ColSpec[] = [
  ['id', 'id', 'v'],
  ['name', 'name', 'v'],
];

/** Assignee / edit-lock user / payment verifier select. */
const USER_SELECT_SPEC: ColSpec[] = [
  ['id', 'id', 'v'],
  ['firstName', 'firstName', 'v'],
  ['lastName', 'lastName', 'v'],
];

/** Edit-lock user select (no id, exactly as Prisma). */
const LOCK_USER_SELECT_SPEC: ColSpec[] = [
  ['firstName', 'firstName', 'v'],
  ['lastName', 'lastName', 'v'],
];

/** Exchange/return-of select of the list include. */
const LINKED_ORDER_SELECT_SPEC: ColSpec[] = [
  ['id', 'id', 'v'],
  ['displayId', 'displayId', 'v'],
];

type ProductSelectKind = 'list' | 'my' | 'bulk';

const PRODUCT_SELECT_SPECS: Record<ProductSelectKind, ColSpec[]> = {
  list: [
    ['id', 'id', 'v'],
    ['name', 'name', 'v'],
    ['images', 'images', 'j'],
  ],
  my: [
    ['id', 'id', 'v'],
    ['name', 'name', 'v'],
    ['images', 'images', 'j'],
    ['slug', 'slug', 'v'],
  ],
  bulk: [
    ['id', 'id', 'v'],
    ['name', 'name', 'v'],
    ['images', 'images', 'j'],
    ['sku', 'sku', 'v'],
  ],
};

/** List filter plan, normalised by OrdersService identically
 * for both paths before selection. */
export interface OrderListPlan {
  trashed: 'live' | 'all' | 'only';
  kind?: string;
  exchangeScope?: string;
  search?: string;
  statusId?: string;
  paymentStatus?: string;
  courier?: string;
  storeId?: string;
  storeNative?: boolean;
  salesChannelType?: string;
  showroomId?: string;
  marketingChannel?: string;
  salesChannel?: string;
  salesChannelNot?: string;
  sourcePlatform?: string;
  assignedToId?: string;
  assignedUnassigned?: boolean;
  dateFrom?: Date;
  dateTo?: Date;
}

/** findOne item product select (+ category name). */
const DETAIL_PRODUCT_SPEC: ColSpec[] = [
  ['id', 'id', 'v'],
  ['name', 'name', 'v'],
  ['sku', 'sku', 'v'],
  ['images', 'images', 'j'],
  ['slug', 'slug', 'v'],
  ['customizations', 'customizations', 'j'],
];
const COMBO_SELECT_SPEC: ColSpec[] = [
  ['id', 'id', 'v'],
  ['name', 'name', 'v'],
];
/** exchangeOfOrder select (Decimal exact). */
const EXCHANGE_ORDER_SPEC: ColSpec[] = [
  ['id', 'id', 'v'],
  ['displayId', 'displayId', 'v'],
  ['kind', 'kind', 'e'],
  ['subtotal', 'subtotal', 'd'],
  ['shippingCharge', 'shippingCharge', 'd'],
  ['discount', 'discount', 'd'],
  ['discountType', 'discountType', 'v'],
  ['total', 'total', 'd'],
];
const STATUS_SELECT_SPEC: ColSpec[] = [
  ['id', 'id', 'v'],
  ['name', 'name', 'v'],
  ['color', 'color', 'v'],
];
const EXCHANGE_ITEM_SPEC: ColSpec[] = [
  ['productId', 'productId', 'v'],
  ['variantId', 'variantId', 'v'],
  ['quantity', 'quantity', 'v'],
  ['price', 'price', 'd'],
];
const EXCHANGE_PRODUCT_SPEC: ColSpec[] = [
  ['id', 'id', 'v'],
  ['name', 'name', 'v'],
  ['sku', 'sku', 'v'],
  ['images', 'images', 'j'],
];
const EXCHANGE_VARIANT_SPEC: ColSpec[] = [
  ['id', 'id', 'v'],
  ['sku', 'sku', 'v'],
  ['image', 'image', 'v'],
  ['images', 'images', 'j'],
];
const RECEIVED_RETURN_STATUSES = ['RECEIVED', 'RESTOCKED', 'CLOSED'];

export class OrdersDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private read<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, READ_OPTIONS);
  }

  /**
   * Items for a bounded order id set, grouped by orderId.
   * productKind null = items only (remaining-fulfillment);
   * withVariant adds the bulk variant + attribute-values
   * full chain. One bounded query per level.
   */
  private async itemsTx(
    tx: Tx,
    tenantId: string,
    orderIds: string[],
    productKind: ProductSelectKind | null,
    withVariant = false,
  ): Promise<Map<string, Row[]>> {
    const byOrder = new Map<string, Row[]>();
    if (orderIds.length === 0) return byOrder;
    const productSpec = productKind ? PRODUCT_SELECT_SPECS[productKind] : null;
    const rows = await tx.query(
      `SELECT ${colsSql('i', ORDER_ITEM_SPEC)}` +
        (productSpec ? `, ${colsSql('p', productSpec, 'prod__')}` : '') +
        ' FROM "OrderItem" i' +
        (productSpec
          ? ' LEFT JOIN "Product" p' +
            ' ON p.tenant_id = $1 AND p.id = i."productId"'
          : '') +
        ' WHERE i.tenant_id = $1 AND i."orderId" = ANY($2::text[])' +
        ' ORDER BY i."orderId" ASC, i."createdAt" ASC, i.id ASC',
      [tenantId, orderIds],
    );
    const variants = withVariant
      ? await this.variantsTx(
          tx,
          tenantId,
          rows
            .map((r) => r.variantId as string | null)
            .filter((v): v is string => !!v),
        )
      : null;
    for (const row of rows) {
      const item = mapSpecRow(row, ORDER_ITEM_SPEC);
      if (productSpec) {
        item.product = mapJoined(row, productSpec, 'prod__');
      }
      if (variants) {
        item.variant = row.variantId
          ? (variants.get(row.variantId as string) ?? null)
          : null;
      }
      const list = byOrder.get(item.orderId as string) ?? [];
      list.push(item);
      byOrder.set(item.orderId as string, list);
    }
    return byOrder;
  }

  /** Variants (+ attribute values full) by id, bulk include. */
  private async variantsTx(
    tx: Tx,
    tenantId: string,
    variantIds: string[],
  ): Promise<Map<string, Row>> {
    const byId = new Map<string, Row>();
    const unique = [...new Set(variantIds)];
    if (unique.length === 0) return byId;
    const rows = await tx.query(
      `SELECT ${colsSql('v', VARIANT_SPEC)} FROM "ProductVariant" v` +
        ' WHERE v.tenant_id = $1 AND v.id = ANY($2::text[])',
      [tenantId, unique],
    );
    const avRows = await tx.query(
      'SELECT pvav.tenant_id AS "tenantId", pvav.id,' +
        ' pvav."variantId", pvav."attributeValueId",' +
        ' av.tenant_id AS "av__tenantId", av.id AS "av__id",' +
        ' av.value AS "av__value", av."hexCode" AS "av__hexCode",' +
        ' av.image AS "av__image",' +
        ' av."attributeId" AS "av__attributeId",' +
        ' av."sortOrder" AS "av__sortOrder",' +
        ' a.tenant_id AS "a__tenantId", a.id AS "a__id",' +
        ' a.name AS "a__name", a."swatchFit" AS "a__swatchFit",' +
        ` (a."createdAt" AT TIME ZONE 'UTC') AS "a__createdAt"` +
        ' FROM "ProductVariantAttributeValue" pvav' +
        ' LEFT JOIN "AttributeValue" av' +
        ' ON av.tenant_id = $1 AND av.id = pvav."attributeValueId"' +
        ' LEFT JOIN "Attribute" a' +
        ' ON a.tenant_id = $1 AND a.id = av."attributeId"' +
        ' WHERE pvav.tenant_id = $1' +
        ' AND pvav."variantId" = ANY($2::text[])' +
        ' ORDER BY pvav."variantId" ASC, av."attributeId" ASC,' +
        ' av."sortOrder" ASC, pvav.id ASC',
      [tenantId, unique],
    );
    const avByVariant = new Map<string, Row[]>();
    for (const row of avRows) {
      const hasAv = row.av__id !== null && row.av__id !== undefined;
      const hasAttr = row.a__id !== null && row.a__id !== undefined;
      const entry: Row = {
        tenantId: row.tenantId,
        id: row.id,
        variantId: row.variantId,
        attributeValueId: row.attributeValueId,
        attributeValue: hasAv
          ? {
              tenantId: row.av__tenantId,
              id: row.av__id,
              value: row.av__value,
              hexCode: row.av__hexCode ?? null,
              image: row.av__image ?? null,
              attributeId: row.av__attributeId,
              sortOrder: row.av__sortOrder,
              attribute: hasAttr
                ? {
                    tenantId: row.a__tenantId,
                    id: row.a__id,
                    name: row.a__name,
                    swatchFit: row.a__swatchFit ?? null,
                    createdAt: toDate(row.a__createdAt),
                  }
                : null,
            }
          : null,
      };
      const list = avByVariant.get(row.variantId as string) ?? [];
      list.push(entry);
      avByVariant.set(row.variantId as string, list);
    }
    for (const row of rows) {
      const variant = mapSpecRow(row, VARIANT_SPEC);
      variant.attributeValues = avByVariant.get(row.id as string) ?? [];
      byId.set(row.id as string, variant);
    }
    return byId;
  }

  /** Payments for a bounded order id set, grouped by orderId. */
  private async paymentsTx(
    tx: Tx,
    tenantId: string,
    orderIds: string[],
    withVerifier = false,
  ): Promise<Map<string, Row[]>> {
    const byOrder = new Map<string, Row[]>();
    if (orderIds.length === 0) return byOrder;
    const rows = await tx.query(
      `SELECT ${colsSql('pay', PAYMENT_SPEC)}` +
        (withVerifier ? `, ${colsSql('u', USER_SELECT_SPEC, 'ver__')}` : '') +
        ' FROM "Payment" pay' +
        (withVerifier
          ? ' LEFT JOIN "User" u' +
            ' ON u.tenant_id = $1 AND u.id = pay."verifiedBy"'
          : '') +
        ' WHERE pay.tenant_id = $1 AND pay."orderId" = ANY($2::text[])' +
        ' ORDER BY pay."orderId" ASC, pay."createdAt" ASC, pay.id ASC',
      [tenantId, orderIds],
    );
    for (const row of rows) {
      const payment = mapSpecRow(row, PAYMENT_SPEC);
      if (withVerifier) {
        payment.verifier = mapJoined(row, USER_SELECT_SPEC, 'ver__');
      }
      const list = byOrder.get(payment.orderId as string) ?? [];
      list.push(payment);
      byOrder.set(payment.orderId as string, list);
    }
    return byOrder;
  }

  /** Dispatches grouped by orderId, latest first. */
  private async dispatchesTx(
    tx: Tx,
    tenantId: string,
    orderIds: string[],
    latestOnly = false,
  ): Promise<Map<string, Row[]>> {
    const byOrder = new Map<string, Row[]>();
    if (orderIds.length === 0) return byOrder;
    const rows = await tx.query(
      `SELECT ${colsSql('d', DISPATCH_SPEC)} FROM "Dispatch" d` +
        ' WHERE d.tenant_id = $1 AND d."orderId" = ANY($2::text[])' +
        ' ORDER BY d."orderId" ASC, d."createdAt" DESC, d.id DESC',
      [tenantId, orderIds],
    );
    for (const row of rows) {
      const dispatch = mapSpecRow(row, DISPATCH_SPEC);
      const list = byOrder.get(dispatch.orderId as string) ?? [];
      if (!latestOnly || list.length === 0) list.push(dispatch);
      byOrder.set(dispatch.orderId as string, list);
    }
    return byOrder;
  }

  /** Dispatch logs grouped by orderId, latest first. */
  private async dispatchLogsTx(
    tx: Tx,
    tenantId: string,
    orderIds: string[],
  ): Promise<Map<string, Row[]>> {
    const byOrder = new Map<string, Row[]>();
    if (orderIds.length === 0) return byOrder;
    const rows = await tx.query(
      `SELECT ${colsSql('l', DISPATCH_LOG_SPEC)}` +
        ' FROM "CourierDispatchLog" l' +
        ' WHERE l.tenant_id = $1 AND l."orderId" = ANY($2::text[])' +
        ' ORDER BY l."orderId" ASC, l."createdAt" DESC, l.id DESC',
      [tenantId, orderIds],
    );
    for (const row of rows) {
      const log = mapSpecRow(row, DISPATCH_LOG_SPEC);
      const list = byOrder.get(log.orderId as string) ?? [];
      list.push(log);
      byOrder.set(log.orderId as string, list);
    }
    return byOrder;
  }

  /** Shipment (one-to-one) by orderId. */
  private async shipmentsTx(
    tx: Tx,
    tenantId: string,
    orderIds: string[],
  ): Promise<Map<string, Row>> {
    const byOrder = new Map<string, Row>();
    if (orderIds.length === 0) return byOrder;
    const rows = await tx.query(
      `SELECT ${colsSql('s', SHIPMENT_SPEC)} FROM "Shipment" s` +
        ' WHERE s.tenant_id = $1 AND s."orderId" = ANY($2::text[])',
      [tenantId, orderIds],
    );
    for (const row of rows) {
      byOrder.set(row.orderId as string, mapSpecRow(row, SHIPMENT_SPEC));
    }
    return byOrder;
  }

  /**
   * Search OR-set mirroring order-search.ts buildOrderSearchFilter:
   * displayId / return-of displayId / courier ids / customer +
   * guest name / item variant-or-product SKU substring
   * (insensitive), plus exact phone spellings for a complete
   * number or digits-core substring while typing.
   */
  private searchWhere(search: string, params: Params): string | null {
    const raw = search.trim();
    if (!raw) return null;
    const q = extractScanIdentifier(raw);
    const needle = params.bind(`%${escapeLikePattern(q)}%`);
    const like = (col: string) => `${col} ILIKE ${needle} ESCAPE '\\'`;
    const or = [
      like('o."displayId"'),
      'EXISTS (SELECT 1 FROM "Order" ro WHERE ro.tenant_id = $1' +
        ` AND ro.id = o."returnOfOrderId" AND ${like('ro."displayId"')})`,
      like('o."courierConsignmentId"'),
      like('o."courierTrackingCode"'),
      'EXISTS (SELECT 1 FROM "CustomerProfile" c' +
        ' WHERE c.tenant_id = $1 AND c.id = o."customerId"' +
        ` AND ${like('c.name')})`,
      like('o."guestName"'),
      'EXISTS (SELECT 1 FROM "OrderItem" i' +
        ' LEFT JOIN "ProductVariant" v' +
        ' ON v.tenant_id = $1 AND v.id = i."variantId"' +
        ' LEFT JOIN "Product" p' +
        ' ON p.tenant_id = $1 AND p.id = i."productId"' +
        ' WHERE i.tenant_id = $1 AND i."orderId" = o.id' +
        ` AND (${like('v.sku')} OR ${like('p.sku')}))`,
    ];
    const e164 = normalizePhone(q);
    if (e164) {
      const spellings = params.bind(phoneSpellings(e164));
      or.push(
        'EXISTS (SELECT 1 FROM "CustomerProfile" c' +
          ' WHERE c.tenant_id = $1 AND c.id = o."customerId"' +
          ` AND c.phone = ANY(${spellings}::text[]))`,
        `o."guestPhone" = ANY(${spellings}::text[])`,
      );
    } else if (/^[+\d][\d\s()+-]*$/.test(q)) {
      const digits = q.replace(/\D/g, '');
      const core = digits.startsWith('0') ? digits.slice(1) : digits;
      if (core.length >= 3) {
        const coreNeedle = params.bind(`%${escapeLikePattern(core)}%`);
        or.push(
          'EXISTS (SELECT 1 FROM "CustomerProfile" c' +
            ' WHERE c.tenant_id = $1 AND c.id = o."customerId"' +
            ` AND c.phone LIKE ${coreNeedle} ESCAPE '\\')`,
          `o."guestPhone" LIKE ${coreNeedle} ESCAPE '\\'`,
        );
      }
    }
    return `(${or.join(' OR ')})`;
  }

  /** Shared list WHERE (params[0] is the tenant id, $1). */
  private listWhere(
    plan: OrderListPlan,
    params: Params,
    includeStatus: boolean,
  ): string {
    const where = ['o.tenant_id = $1'];
    if (plan.trashed === 'only') where.push('o."trashedAt" IS NOT NULL');
    else if (plan.trashed === 'live') where.push('o."trashedAt" IS NULL');
    if (plan.kind) {
      where.push(`o.kind = ${params.bind(plan.kind)}::"OrderKind"`);
    } else {
      where.push(`o.kind <> 'RETURN'::"OrderKind"`);
    }
    if (plan.exchangeScope) {
      where.push(`o."exchangeScope" = ${params.bind(plan.exchangeScope)}`);
    }
    if (plan.search) {
      const search = this.searchWhere(plan.search, params);
      if (search) where.push(search);
    }
    if (includeStatus && plan.statusId) {
      where.push(`o."statusId" = ${params.bind(plan.statusId)}`);
    }
    if (plan.paymentStatus) {
      where.push(
        `o."paymentStatus" = ${params.bind(plan.paymentStatus)}::"PaymentStatus"`,
      );
    }
    if (plan.courier) {
      where.push(
        `o."courierService" = ${params.bind(plan.courier)}::"CourierService"`,
      );
    }
    if (plan.storeNative) where.push('o."storeId" IS NULL');
    else if (plan.storeId) {
      where.push(`o."storeId" = ${params.bind(plan.storeId)}`);
    }
    if (plan.salesChannelType) {
      where.push(
        `o."salesChannelType" = ${params.bind(plan.salesChannelType)}::"SalesChannelType"`,
      );
    }
    if (plan.showroomId) {
      where.push(`o."showroomId" = ${params.bind(plan.showroomId)}`);
    }
    if (plan.marketingChannel) {
      where.push(
        `o."marketingChannel" = ${params.bind(plan.marketingChannel)}::"MarketingChannel"`,
      );
    }
    if (plan.salesChannel) {
      where.push(
        `o."salesChannel" = ${params.bind(plan.salesChannel)}::"SalesChannel"`,
      );
    }
    if (plan.salesChannelNot) {
      // Prisma { not: 'WEBSITE' } also excludes NULL rows.
      where.push(
        `o."salesChannel" <> ${params.bind(plan.salesChannelNot)}::"SalesChannel"`,
      );
    }
    if (plan.sourcePlatform) {
      where.push(`o."sourcePlatform" = ${params.bind(plan.sourcePlatform)}`);
    }
    if (plan.assignedUnassigned) where.push('o."assignedToId" IS NULL');
    else if (plan.assignedToId) {
      where.push(`o."assignedToId" = ${params.bind(plan.assignedToId)}`);
    }
    if (plan.dateFrom) {
      where.push(
        `o."createdAt" >= (${params.bind(plan.dateFrom.toISOString())}::timestamptz AT TIME ZONE 'UTC')`,
      );
    }
    if (plan.dateTo) {
      where.push(
        `o."createdAt" <= (${params.bind(plan.dateTo.toISOString())}::timestamptz AT TIME ZONE 'UTC')`,
      );
    }
    return where.join(' AND ');
  }

  /**
   * Offset list + count + status counts in one read-only
   * tenant transaction. sort/order arrive from the query;
   * the Order-spec whitelist is the only identifier source.
   * Meta shaping stays in the service, shared by both paths.
   */
  async findAll(
    tenantId: string,
    plan: OrderListPlan,
    page: number,
    perPage: number,
    sort?: string,
    order?: string,
  ): Promise<{
    data: Row[];
    total: number;
    statusCounts: Record<string, number>;
  }> {
    const sortField = sort || 'createdAt';
    const sortSpec = ORDER_SPEC.find(([field]) => field === sortField);
    if (!sortSpec) {
      throw new Error(`Unknown order sort field: ${sortField}`);
    }
    const dirRaw = order || 'desc';
    if (dirRaw !== 'asc' && dirRaw !== 'desc') {
      throw new Error(`Unknown order sort direction: ${dirRaw}`);
    }
    const dir = dirRaw.toUpperCase();
    const nulls = dir === 'ASC' ? 'NULLS LAST' : 'NULLS FIRST';
    return this.read(tenantId, async (tx) => {
      const params = new Params(tenantId);
      const whereSql = this.listWhere(plan, params, true);
      const rows = await tx.query(
        `SELECT ${colsSql('o', ORDER_SPEC)}, ` +
          `${colsSql('c', CUSTOMER_SELECT_SPEC, 'cust__')}, ` +
          `${colsSql('st', ORDER_STATUS_SPEC, 'status__')}, ` +
          `${colsSql('w', SHOWROOM_SELECT_SPEC, 'show__')}, ` +
          `${colsSql('u', USER_SELECT_SPEC, 'assignee__')}, ` +
          `${colsSql('ex', LINKED_ORDER_SELECT_SPEC, 'exch__')}, ` +
          `${colsSql('rt', LINKED_ORDER_SELECT_SPEC, 'ret__')}, ` +
          `${colsSql('el', EDIT_LOCK_SPEC, 'lock__')}, ` +
          `${colsSql('lu', LOCK_USER_SELECT_SPEC, 'lockuser__')}, ` +
          '(SELECT count(*)::text FROM "Return" r' +
          ' WHERE r.tenant_id = $1 AND r."orderId" = o.id' +
          ` AND r.status <> 'CLOSED'::"ReturnStatus") AS "returnsCount", ` +
          '(SELECT count(*)::text FROM "Order" xo' +
          ' WHERE xo.tenant_id = $1 AND xo."exchangeOfOrderId" = o.id' +
          ' AND xo."trashedAt" IS NULL) AS "exchangesCount"' +
          ' FROM "Order" o' +
          ' LEFT JOIN "CustomerProfile" c' +
          ' ON c.tenant_id = $1 AND c.id = o."customerId"' +
          ' LEFT JOIN "OrderStatus" st' +
          ' ON st.tenant_id = $1 AND st.id = o."statusId"' +
          ' LEFT JOIN "Warehouse" w' +
          ' ON w.tenant_id = $1 AND w.id = o."showroomId"' +
          ' LEFT JOIN "User" u' +
          ' ON u.tenant_id = $1 AND u.id = o."assignedToId"' +
          ' LEFT JOIN "Order" ex' +
          ' ON ex.tenant_id = $1 AND ex.id = o."exchangeOfOrderId"' +
          ' LEFT JOIN "Order" rt' +
          ' ON rt.tenant_id = $1 AND rt.id = o."returnOfOrderId"' +
          ' LEFT JOIN "OrderEditLock" el' +
          ' ON el.tenant_id = $1 AND el."orderId" = o.id' +
          ' LEFT JOIN "User" lu' +
          ' ON lu.tenant_id = $1 AND lu.id = el."userId"' +
          ` WHERE ${whereSql}` +
          ` ORDER BY o."${sortSpec[1]}" ${dir} ${nulls}, o.id ASC` +
          ` LIMIT ${params.bind(perPage)}` +
          ` OFFSET ${params.bind((page - 1) * perPage)}`,
        params.values,
      );
      const countParams = new Params(tenantId);
      const countWhere = this.listWhere(plan, countParams, true);
      const countRows = await tx.query(
        `SELECT count(*)::text AS total FROM "Order" o WHERE ${countWhere}`,
        countParams.values,
      );
      const statsParams = new Params(tenantId);
      const statsWhere = this.listWhere(plan, statsParams, false);
      const statsRows = await tx.query(
        'SELECT o."statusId", count(*)::text AS total FROM "Order" o' +
          ` WHERE ${statsWhere} GROUP BY o."statusId"`,
        statsParams.values,
      );
      const orderIds = rows.map((r) => r.id as string);
      const [items, payments, shipments, dispatches] = [
        await this.itemsTx(tx, tenantId, orderIds, 'list'),
        await this.paymentsTx(tx, tenantId, orderIds),
        await this.shipmentsTx(tx, tenantId, orderIds),
        await this.dispatchesTx(tx, tenantId, orderIds, true),
      ];
      const data = rows.map((row) => {
        const lock = mapJoined(row, EDIT_LOCK_SPEC, 'lock__');
        if (lock) {
          lock.user =
            row.lockuser__firstName === null && row.lockuser__lastName === null
              ? null
              : {
                  firstName: row.lockuser__firstName ?? null,
                  lastName: row.lockuser__lastName ?? null,
                };
        }
        return {
          ...mapOrderRow(row),
          customer: mapJoined(row, CUSTOMER_SELECT_SPEC, 'cust__'),
          status: mapJoined(row, ORDER_STATUS_SPEC, 'status__'),
          items: items.get(row.id as string) ?? [],
          payments: payments.get(row.id as string) ?? [],
          shipment: shipments.get(row.id as string) ?? null,
          showroom: mapJoined(row, SHOWROOM_SELECT_SPEC, 'show__'),
          assignee: mapJoined(row, USER_SELECT_SPEC, 'assignee__'),
          exchangeOfOrder: mapJoined(row, LINKED_ORDER_SELECT_SPEC, 'exch__'),
          returnOfOrder: mapJoined(row, LINKED_ORDER_SELECT_SPEC, 'ret__'),
          editLock: lock,
          dispatches: dispatches.get(row.id as string) ?? [],
          _count: {
            returns: Number(row.returnsCount ?? 0),
            exchanges: Number(row.exchangesCount ?? 0),
          },
        };
      });
      const statusCounts: Record<string, number> = {};
      for (const row of statsRows) {
        statusCounts[row.statusId as string] = Number(row.total ?? 0);
      }
      return {
        data,
        total: Number(countRows[0]?.total ?? 0),
        statusCounts,
      };
    });
  }

  /** Customer-scoped list + count (findMyOrders). */
  async findMyOrders(
    tenantId: string,
    customerProfileId: string,
    page: number,
    perPage: number,
    statusName?: string,
  ): Promise<{ data: Row[]; total: number }> {
    return this.read(tenantId, async (tx) => {
      const params = new Params(tenantId);
      const where = [
        'o.tenant_id = $1',
        `o."customerId" = ${params.bind(customerProfileId)}`,
        'o."trashedAt" IS NULL',
        `o.kind = 'SALE'::"OrderKind"`,
      ];
      if (statusName) {
        where.push(
          'EXISTS (SELECT 1 FROM "OrderStatus" st' +
            ' WHERE st.tenant_id = $1 AND st.id = o."statusId"' +
            ` AND st.name ILIKE ${params.bind(escapeLikePattern(statusName))} ESCAPE '\\')`,
        );
      }
      const whereSql = where.join(' AND ');
      const rows = await tx.query(
        `SELECT ${colsSql('o', ORDER_SPEC)}, ` +
          `${colsSql('st', ORDER_STATUS_SPEC, 'status__')}` +
          ' FROM "Order" o' +
          ' LEFT JOIN "OrderStatus" st' +
          ' ON st.tenant_id = $1 AND st.id = o."statusId"' +
          ` WHERE ${whereSql}` +
          ' ORDER BY o."createdAt" DESC NULLS FIRST, o.id DESC' +
          ` LIMIT ${params.bind(perPage)}` +
          ` OFFSET ${params.bind((page - 1) * perPage)}`,
        params.values,
      );
      const countRows = await tx.query(
        `SELECT count(*)::text AS total FROM "Order" o WHERE ${whereSql}`,
        params.values.slice(0, params.values.length - 2),
      );
      const orderIds = rows.map((r) => r.id as string);
      const items = await this.itemsTx(tx, tenantId, orderIds, 'my');
      const payments = await this.paymentsTx(tx, tenantId, orderIds);
      const dispatches = await this.dispatchesTx(tx, tenantId, orderIds, true);
      return {
        data: rows.map((row) => ({
          ...mapOrderRow(row),
          status: mapJoined(row, ORDER_STATUS_SPEC, 'status__'),
          items: items.get(row.id as string) ?? [],
          payments: payments.get(row.id as string) ?? [],
          dispatches: dispatches.get(row.id as string) ?? [],
        })),
        total: Number(countRows[0]?.total ?? 0),
      };
    });
  }

  /** Customer-scoped detail, or null (service throws 404). */
  async findMyOrderById(
    tenantId: string,
    customerProfileId: string,
    id: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${colsSql('o', ORDER_SPEC)}, ` +
          `${colsSql('st', ORDER_STATUS_SPEC, 'status__')}` +
          ' FROM "Order" o' +
          ' LEFT JOIN "OrderStatus" st' +
          ' ON st.tenant_id = $1 AND st.id = o."statusId"' +
          ' WHERE o.tenant_id = $1 AND o.id = $2' +
          ` AND o."customerId" = $3 AND o.kind = 'SALE'::"OrderKind"` +
          ' LIMIT 1',
        [tenantId, id, customerProfileId],
      );
      if (rows.length === 0) return null;
      const row = rows[0];
      const orderIds = [id];
      const items = await this.itemsTx(tx, tenantId, orderIds, 'my');
      const payments = await this.paymentsTx(tx, tenantId, orderIds, true);
      const shipments = await this.shipmentsTx(tx, tenantId, orderIds);
      const dispatchLogs = await this.dispatchLogsTx(tx, tenantId, orderIds);
      const dispatches = await this.dispatchesTx(tx, tenantId, orderIds);
      return {
        ...mapOrderRow(row),
        status: mapJoined(row, ORDER_STATUS_SPEC, 'status__'),
        shipment: shipments.get(id) ?? null,
        items: items.get(id) ?? [],
        payments: payments.get(id) ?? [],
        dispatchLogs: dispatchLogs.get(id) ?? [],
        dispatches: dispatches.get(id) ?? [],
      };
    });
  }

  /** Id-set read (bulkOrders), newest first. */
  async bulkOrders(tenantId: string, ids: string[]): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${colsSql('o', ORDER_SPEC)}, ` +
          `${colsSql('c', CUSTOMER_SELECT_SPEC, 'cust__')}, ` +
          `${colsSql('st', ORDER_STATUS_SPEC, 'status__')}` +
          ' FROM "Order" o' +
          ' LEFT JOIN "CustomerProfile" c' +
          ' ON c.tenant_id = $1 AND c.id = o."customerId"' +
          ' LEFT JOIN "OrderStatus" st' +
          ' ON st.tenant_id = $1 AND st.id = o."statusId"' +
          ' WHERE o.tenant_id = $1 AND o.id = ANY($2::text[])' +
          ' ORDER BY o."createdAt" DESC NULLS FIRST, o.id DESC',
        [tenantId, ids],
      );
      const orderIds = rows.map((r) => r.id as string);
      const items = await this.itemsTx(tx, tenantId, orderIds, 'bulk', true);
      const payments = await this.paymentsTx(tx, tenantId, orderIds);
      const dispatches = await this.dispatchesTx(tx, tenantId, orderIds);
      return rows.map((row) => ({
        ...mapOrderRow(row),
        customer: mapJoined(row, CUSTOMER_SELECT_SPEC, 'cust__'),
        status: mapJoined(row, ORDER_STATUS_SPEC, 'status__'),
        items: items.get(row.id as string) ?? [],
        payments: payments.get(row.id as string) ?? [],
        dispatches: dispatches.get(row.id as string) ?? [],
      }));
    });
  }

  /** Order + items + dispatches (remaining fulfillment). */
  async remainingFulfillmentOrder(
    tenantId: string,
    orderId: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${colsSql('o', ORDER_SPEC)} FROM "Order" o` +
          ' WHERE o.tenant_id = $1 AND o.id = $2 LIMIT 1',
        [tenantId, orderId],
      );
      if (rows.length === 0) return null;
      const items = await this.itemsTx(tx, tenantId, [orderId], null);
      const dispatches = await this.dispatchesTx(tx, tenantId, [orderId]);
      return {
        ...mapOrderRow(rows[0]),
        items: items.get(orderId) ?? [],
        dispatches: dispatches.get(orderId) ?? [],
      };
    });
  }

  /** Active staff profiles (getStaff read; roles resolved
   * from central membership in the service). */
  async staffProfiles(tenantId: string): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT u.id, u."firstName", u."lastName", u."betterAuthUserId"' +
          ' FROM "User" u' +
          ` WHERE u.tenant_id = $1 AND u.status = 'active'::"UserStatus"` +
          ' ORDER BY u."firstName" ASC NULLS LAST, u.id ASC',
        [tenantId],
      );
      return rows.map((row) => ({
        id: row.id,
        firstName: row.firstName,
        lastName: row.lastName,
        betterAuthUserId: row.betterAuthUserId ?? null,
      }));
    });
  }

  /**
   * Public tracking select rows (display or token shape).
   * Only the fields PUBLIC_DISPLAY_SELECT / PUBLIC_TOKEN_SELECT
   * fetch; DTO redaction stays in the service.
   */
  private async publicOrdersTx(
    tx: Tx,
    tenantId: string,
    whereSql: string,
    params: unknown[],
    tokenShape: boolean,
    limit?: number,
  ): Promise<Row[]> {
    const rows = await tx.query(
      'SELECT o.id, o."displayId",' +
        ` (o."createdAt" AT TIME ZONE 'UTC') AS "createdAt",` +
        ' o.total::text AS total, o.timeline,' +
        ' o."shippingAddress", o."courierService"::text AS "courierService",' +
        ' o."courierTrackingCode", o."courierConsignmentId",' +
        ' st.name AS "status__name", st.color AS "status__color"' +
        (tokenShape ? ', c.name AS "cust__name"' : '') +
        ' FROM "Order" o' +
        ' LEFT JOIN "OrderStatus" st' +
        ' ON st.tenant_id = $1 AND st.id = o."statusId"' +
        (tokenShape
          ? ' LEFT JOIN "CustomerProfile" c' +
            ' ON c.tenant_id = $1 AND c.id = o."customerId"'
          : '') +
        ` WHERE ${whereSql}` +
        ' ORDER BY o."createdAt" DESC NULLS FIRST, o.id DESC' +
        (limit !== undefined ? ` LIMIT $${params.length + 1}` : ''),
      limit !== undefined ? [...params, limit] : params,
    );
    const orderIds = rows.map((r) => r.id as string);
    const itemsByOrder = new Map<string, Row[]>();
    const dispatchByOrder = new Map<string, Row[]>();
    if (orderIds.length > 0) {
      const itemRows = await tx.query(
        'SELECT i.id, i."orderId", i.quantity, i.price::text AS price,' +
          ' i."isManual", i."manualName"' +
          (tokenShape ? ', i."comboId", i."productId"' : '') +
          ', p.name AS "prod__name", p.slug AS "prod__slug",' +
          ' p.images AS "prod__images"' +
          (tokenShape
            ? ', cat.name AS "cat__name",' +
              ' co.id AS "combo__id", co.name AS "combo__name"'
            : '') +
          ' FROM "OrderItem" i' +
          ' LEFT JOIN "Product" p' +
          ' ON p.tenant_id = $1 AND p.id = i."productId"' +
          (tokenShape
            ? ' LEFT JOIN "Category" cat' +
              ' ON cat.tenant_id = $1 AND cat.id = p."categoryId"' +
              ' LEFT JOIN "Combo" co' +
              ' ON co.tenant_id = $1 AND co.id = i."comboId"'
            : '') +
          ' WHERE i.tenant_id = $1 AND i."orderId" = ANY($2::text[])' +
          ' ORDER BY i."orderId" ASC, i."createdAt" ASC, i.id ASC',
        [tenantId, orderIds],
      );
      for (const row of itemRows) {
        const hasProduct =
          row.prod__name !== null && row.prod__name !== undefined;
        const item: Row = {
          id: row.id,
          quantity: row.quantity,
          price: toPrismaDecimal(row.price),
          isManual: row.isManual,
          manualName: row.manualName ?? null,
          product: hasProduct
            ? {
                name: row.prod__name,
                slug: row.prod__slug,
                images: row.prod__images ?? null,
                ...(tokenShape
                  ? {
                      category:
                        row.cat__name === null || row.cat__name === undefined
                          ? null
                          : { name: row.cat__name },
                    }
                  : {}),
              }
            : null,
        };
        if (tokenShape) {
          // Prisma select key order: comboId/productId precede
          // isManual in PUBLIC_TOKEN_SELECT; rebuild exactly.
          const ordered: Row = {
            id: item.id,
            quantity: item.quantity,
            price: item.price,
            comboId: row.comboId ?? null,
            productId: row.productId ?? null,
            isManual: item.isManual,
            manualName: item.manualName,
            product: item.product,
            combo:
              row.combo__id === null || row.combo__id === undefined
                ? null
                : { id: row.combo__id, name: row.combo__name },
          };
          const list = itemsByOrder.get(row.orderId as string) ?? [];
          list.push(ordered);
          itemsByOrder.set(row.orderId as string, list);
        } else {
          const list = itemsByOrder.get(row.orderId as string) ?? [];
          list.push(item);
          itemsByOrder.set(row.orderId as string, list);
        }
      }
      const dispatchRows = await tx.query(
        'SELECT d."orderId", d."trackingUrl" FROM "Dispatch" d' +
          ' WHERE d.tenant_id = $1 AND d."orderId" = ANY($2::text[])' +
          ' ORDER BY d."orderId" ASC, d."createdAt" DESC, d.id DESC',
        [tenantId, orderIds],
      );
      for (const row of dispatchRows) {
        const list = dispatchByOrder.get(row.orderId as string) ?? [];
        if (list.length === 0)
          list.push({ trackingUrl: row.trackingUrl ?? null });
        dispatchByOrder.set(row.orderId as string, list);
      }
    }
    return rows.map((row) => {
      const base: Row = {
        id: row.id,
        displayId: row.displayId,
        createdAt: toDate(row.createdAt),
        total: toPrismaDecimal(row.total),
        timeline: row.timeline ?? null,
        shippingAddress: row.shippingAddress ?? null,
        courierService: row.courierService ?? null,
        courierTrackingCode: row.courierTrackingCode ?? null,
        courierConsignmentId: row.courierConsignmentId ?? null,
        dispatches: dispatchByOrder.get(row.id as string) ?? [],
        status:
          row.status__name === null || row.status__name === undefined
            ? null
            : { name: row.status__name, color: row.status__color },
      };
      if (tokenShape) {
        base.customer =
          row.cust__name === null || row.cust__name === undefined
            ? null
            : { name: row.cust__name };
      }
      base.items = itemsByOrder.get(row.id as string) ?? [];
      return base;
    });
  }

  /** Public phone lookup: 10 most recent SALE orders. */
  async findByPhone(tenantId: string, normalized: string): Promise<Row[]> {
    return this.read(tenantId, (tx) =>
      this.publicOrdersTx(
        tx,
        tenantId,
        'o.tenant_id = $1 AND o."trashedAt" IS NULL' +
          ` AND o.kind = 'SALE'::"OrderKind"` +
          ' AND (o."guestPhone" = $2 OR EXISTS (' +
          'SELECT 1 FROM "CustomerProfile" c' +
          ' WHERE c.tenant_id = $1 AND c.id = o."customerId"' +
          ' AND c.phone = $2))',
        [tenantId, normalized],
        false,
        10,
      ),
    );
  }

  /** Public displayId lookup (insensitive exact), or null. */
  async findByDisplayId(
    tenantId: string,
    displayId: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await this.publicOrdersTx(
        tx,
        tenantId,
        'o.tenant_id = $1 AND o."trashedAt" IS NULL' +
          ` AND o.kind = 'SALE'::"OrderKind"` +
          ` AND o."displayId" ILIKE $2 ESCAPE '\\'`,
        [tenantId, escapeLikePattern(displayId)],
        false,
        1,
      );
      return rows[0] ?? null;
    });
  }

  /** Guest view-token lookup, or null. Token never widened. */
  async findByViewToken(
    tenantId: string,
    viewToken: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await this.publicOrdersTx(
        tx,
        tenantId,
        'o.tenant_id = $1 AND o."trashedAt" IS NULL' +
          ' AND o."viewToken" = $2',
        [tenantId, viewToken],
        true,
        1,
      );
      return rows[0] ?? null;
    });
  }

  /** Active employees page + count (staff performance). */
  async staffEmployeesPage(
    tenantId: string,
    employeeId: string | undefined,
    departmentId: string | undefined,
    page: number,
    perPage: number,
  ): Promise<{ employees: Row[]; total: number }> {
    return this.read(tenantId, async (tx) => {
      const params = new Params(tenantId);
      const where = [
        'e.tenant_id = $1',
        `e.status = 'active'::"EmployeeStatus"`,
      ];
      if (employeeId) where.push(`e.id = ${params.bind(employeeId)}`);
      if (departmentId) {
        where.push(`e."departmentId" = ${params.bind(departmentId)}`);
      }
      const whereSql = where.join(' AND ');
      const rows = await tx.query(
        `SELECT ${colsSql('e', EMPLOYEE_SPEC)}, ` +
          'dep.id AS "dep__id", dep.name AS "dep__name", ' +
          'des.id AS "des__id", des.name AS "des__name"' +
          ' FROM "Employee" e' +
          ' LEFT JOIN "Department" dep' +
          ' ON dep.tenant_id = $1 AND dep.id = e."departmentId"' +
          ' LEFT JOIN "Designation" des' +
          ' ON des.tenant_id = $1 AND des.id = e."designationId"' +
          ` WHERE ${whereSql}` +
          ' ORDER BY e."createdAt" ASC NULLS LAST, e.id ASC' +
          ` LIMIT ${params.bind(perPage)}` +
          ` OFFSET ${params.bind((page - 1) * perPage)}`,
        params.values,
      );
      const countRows = await tx.query(
        `SELECT count(*)::text AS total FROM "Employee" e WHERE ${whereSql}`,
        params.values.slice(0, params.values.length - 2),
      );
      return {
        employees: rows.map((row) => ({
          ...mapSpecRow(row, EMPLOYEE_SPEC),
          department:
            row.dep__id === null || row.dep__id === undefined
              ? null
              : { id: row.dep__id, name: row.dep__name },
          designation:
            row.des__id === null || row.des__id === undefined
              ? null
              : { id: row.des__id, name: row.des__name },
        })),
        total: Number(countRows[0]?.total ?? 0),
      };
    });
  }

  /** Profiles by central (better-auth) id, staff display. */
  async profilesByCentralIds(
    tenantId: string,
    centralIds: string[],
  ): Promise<Row[]> {
    if (centralIds.length === 0) {
      // Prisma `in: []` matches nothing; keep the same result
      // without a query (empty ANY would too, this is explicit).
      return [];
    }
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT u.id, u."betterAuthUserId", u."firstName",' +
          ' u."lastName", u.email FROM "User" u' +
          ' WHERE u.tenant_id = $1' +
          ' AND u."betterAuthUserId" = ANY($2::text[])',
        [tenantId, centralIds],
      );
      return rows.map((row) => ({
        id: row.id,
        betterAuthUserId: row.betterAuthUserId ?? null,
        firstName: row.firstName,
        lastName: row.lastName,
        email: row.email,
      }));
    });
  }

  /** Staff events in range for employees / profile ids. */
  async staffEventsInRange(
    tenantId: string,
    employeeIds: string[],
    userIds: string[],
    startDate: Date,
    endDate: Date,
  ): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT ev."orderId", ev."employeeId", ev."userId",' +
          ' ev.action, ev."toStatus",' +
          ` (ev."createdAt" AT TIME ZONE 'UTC') AS "createdAt"` +
          ' FROM "OrderStaffEvent" ev' +
          ' WHERE ev.tenant_id = $1' +
          ' AND (ev."employeeId" = ANY($2::text[])' +
          ' OR ev."userId" = ANY($3::text[]))' +
          ` AND ev."createdAt" >= ($4::timestamptz AT TIME ZONE 'UTC')` +
          ` AND ev."createdAt" < ($5::timestamptz AT TIME ZONE 'UTC')`,
        [
          tenantId,
          employeeIds,
          userIds,
          startDate.toISOString(),
          endDate.toISOString(),
        ],
      );
      return rows.map((row) => ({
        orderId: row.orderId,
        employeeId: row.employeeId ?? null,
        userId: row.userId,
        action: row.action,
        toStatus: row.toStatus ?? null,
        createdAt: toDate(row.createdAt),
      }));
    });
  }

  /** Orders assigned to profile ids, created in range. */
  async assignedOrdersInRange(
    tenantId: string,
    userIds: string[],
    startDate: Date,
    endDate: Date,
  ): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT o.id, o."assignedToId",' +
          ` (o."createdAt" AT TIME ZONE 'UTC') AS "createdAt"` +
          ' FROM "Order" o' +
          ' WHERE o.tenant_id = $1' +
          ' AND o."assignedToId" = ANY($2::text[])' +
          ` AND o."createdAt" >= ($3::timestamptz AT TIME ZONE 'UTC')` +
          ` AND o."createdAt" < ($4::timestamptz AT TIME ZONE 'UTC')` +
          ' AND o."trashedAt" IS NULL',
        [tenantId, userIds, startDate.toISOString(), endDate.toISOString()],
      );
      return rows.map((row) => ({
        id: row.id,
        assignedToId: row.assignedToId ?? null,
        createdAt: toDate(row.createdAt),
      }));
    });
  }

  /** Handled-order details (total/status/timeline). */
  async staffOrderDetails(
    tenantId: string,
    orderIds: string[],
  ): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT o.id, o.total::text AS total, o.timeline,' +
          ' st.name AS "status__name"' +
          ' FROM "Order" o' +
          ' LEFT JOIN "OrderStatus" st' +
          ' ON st.tenant_id = $1 AND st.id = o."statusId"' +
          ' WHERE o.tenant_id = $1 AND o.id = ANY($2::text[])',
        [tenantId, orderIds],
      );
      return rows.map((row) => ({
        id: row.id,
        total: toPrismaDecimal(row.total),
        status:
          row.status__name === null || row.status__name === undefined
            ? null
            : { name: row.status__name },
        timeline: row.timeline ?? null,
      }));
    });
  }

  /** Employee -> UserProfile id (drilldown resolution). */
  async resolveUserIdByEmployeeId(
    tenantId: string,
    employeeId: string,
  ): Promise<string | null> {
    return this.read(tenantId, async (tx) => {
      const empRows = await tx.query(
        'SELECT e."betterAuthUserId" FROM "Employee" e' +
          ' WHERE e.tenant_id = $1 AND e.id = $2 LIMIT 1',
        [tenantId, employeeId],
      );
      const centralId = empRows[0]?.betterAuthUserId as
        string | null | undefined;
      if (!centralId) return null;
      const profileRows = await tx.query(
        'SELECT u.id FROM "User" u' +
          ' WHERE u.tenant_id = $1 AND u."betterAuthUserId" = $2 LIMIT 1',
        [tenantId, centralId],
      );
      return (profileRows[0]?.id as string | undefined) ?? null;
    });
  }

  /** Drilldown handled order ids from staff events. */
  async drilldownEventOrderIds(
    tenantId: string,
    employeeId: string,
    userId: string | null,
    startDate: Date,
    endDate: Date,
  ): Promise<string[]> {
    return this.read(tenantId, async (tx) => {
      const params = new Params(tenantId);
      const actor = [`ev."employeeId" = ${params.bind(employeeId)}`];
      if (userId) actor.push(`ev."userId" = ${params.bind(userId)}`);
      const rows = await tx.query(
        'SELECT ev."orderId" FROM "OrderStaffEvent" ev' +
          ` WHERE ev.tenant_id = $1 AND (${actor.join(' OR ')})` +
          ` AND ev."createdAt" >= (${params.bind(startDate.toISOString())}::timestamptz AT TIME ZONE 'UTC')` +
          ` AND ev."createdAt" < (${params.bind(endDate.toISOString())}::timestamptz AT TIME ZONE 'UTC')`,
        params.values,
      );
      return rows.map((row) => row.orderId as string);
    });
  }

  /** Drilldown handled order ids from assignment. */
  async drilldownAssignedOrderIds(
    tenantId: string,
    userId: string,
    startDate: Date,
    endDate: Date,
  ): Promise<string[]> {
    const rows = await this.assignedOrdersInRange(
      tenantId,
      [userId],
      startDate,
      endDate,
    );
    return rows.map((row) => row.id as string);
  }

  /** Drilldown orders with latest staff event, newest first. */
  async drilldownOrders(tenantId: string, orderIds: string[]): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT o.id, o."displayId", o.total::text AS total,' +
          ` (o."createdAt" AT TIME ZONE 'UTC') AS "createdAt",` +
          ' o."guestName", o."guestPhone", o.timeline,' +
          ' st.id AS "status__id", st.name AS "status__name",' +
          ' st.color AS "status__color",' +
          ' c.name AS "cust__name", c.phone AS "cust__phone"' +
          ' FROM "Order" o' +
          ' LEFT JOIN "OrderStatus" st' +
          ' ON st.tenant_id = $1 AND st.id = o."statusId"' +
          ' LEFT JOIN "CustomerProfile" c' +
          ' ON c.tenant_id = $1 AND c.id = o."customerId"' +
          ' WHERE o.tenant_id = $1 AND o.id = ANY($2::text[])' +
          ' AND o."trashedAt" IS NULL' +
          ' ORDER BY o."createdAt" DESC NULLS FIRST, o.id DESC',
        [tenantId, orderIds],
      );
      const eventRows =
        rows.length === 0
          ? []
          : await tx.query(
              'SELECT ev."orderId", ev.action, ev."fromStatus",' +
                ' ev."toStatus",' +
                ` (ev."createdAt" AT TIME ZONE 'UTC') AS "createdAt"` +
                ' FROM "OrderStaffEvent" ev' +
                ' WHERE ev.tenant_id = $1' +
                ' AND ev."orderId" = ANY($2::text[])' +
                ' ORDER BY ev."orderId" ASC, ev."createdAt" DESC,' +
                ' ev.id DESC',
              [tenantId, rows.map((r) => r.id as string)],
            );
      const latestByOrder = new Map<string, Row[]>();
      for (const row of eventRows) {
        const list = latestByOrder.get(row.orderId as string) ?? [];
        if (list.length === 0) {
          list.push({
            action: row.action,
            fromStatus: row.fromStatus ?? null,
            toStatus: row.toStatus ?? null,
            createdAt: toDate(row.createdAt),
          });
        }
        latestByOrder.set(row.orderId as string, list);
      }
      return rows.map((row) => ({
        id: row.id,
        displayId: row.displayId,
        total: toPrismaDecimal(row.total),
        createdAt: toDate(row.createdAt),
        guestName: row.guestName ?? null,
        guestPhone: row.guestPhone ?? null,
        timeline: row.timeline ?? null,
        status:
          row.status__id === null || row.status__id === undefined
            ? null
            : {
                id: row.status__id,
                name: row.status__name,
                color: row.status__color,
              },
        customer:
          row.cust__name === null || row.cust__name === undefined
            ? null
            : { name: row.cust__name, phone: row.cust__phone },
        staffEvents: latestByOrder.get(row.id as string) ?? [],
      }));
    });
  }

  /**
   * Packet14 findOne deep detail, or null (service 404s for
   * missing/trashed/unauthorised identically). UUID lookup then
   * exact displayId fallback, same shape both. Parent-first
   * bounded queries per level, every join/subquery tenant_id=$1.
   * Unspecified Prisma orders stabilised: items/payments
   * (createdAt,id), returnOrders/returns (createdAt,id), active
   * variants (sortOrder,id), attribute values as variantsTx.
   */
  async findOneDetail(tenantId: string, id: string): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const headSql =
        `SELECT ${colsSql('o', ORDER_SPEC)}, ` +
        `${colsSql('c', CUSTOMER_SELECT_SPEC, 'cust__')}, ` +
        `${colsSql('st', ORDER_STATUS_SPEC, 'status__')}, ` +
        `${colsSql('w', SHOWROOM_SELECT_SPEC, 'show__')}, ` +
        `${colsSql('u', USER_SELECT_SPEC, 'assignee__')}, ` +
        `${colsSql('el', EDIT_LOCK_SPEC, 'lock__')}, ` +
        `${colsSql('lu', LOCK_USER_SELECT_SPEC, 'lockuser__')}` +
        ' FROM "Order" o' +
        ' LEFT JOIN "CustomerProfile" c ON c.tenant_id = $1 AND c.id = o."customerId"' +
        ' LEFT JOIN "OrderStatus" st ON st.tenant_id = $1 AND st.id = o."statusId"' +
        ' LEFT JOIN "Warehouse" w ON w.tenant_id = $1 AND w.id = o."showroomId"' +
        ' LEFT JOIN "User" u ON u.tenant_id = $1 AND u.id = o."assignedToId"' +
        ' LEFT JOIN "OrderEditLock" el ON el.tenant_id = $1 AND el."orderId" = o.id' +
        ' LEFT JOIN "User" lu ON lu.tenant_id = $1 AND lu.id = el."userId"';
      let rows = await tx.query(
        `${headSql} WHERE o.tenant_id = $1 AND o.id = $2 LIMIT 1`,
        [tenantId, id],
      );
      if (rows.length === 0) {
        rows = await tx.query(
          `${headSql} WHERE o.tenant_id = $1 AND o."displayId" = $2 LIMIT 1`,
          [tenantId, id],
        );
      }
      if (rows.length === 0) return null;
      const row = rows[0];
      const orderId = row.id as string;

      // Items + product(+category) + combo; variant attached below.
      const itemRows = await tx.query(
        `SELECT ${colsSql('i', ORDER_ITEM_SPEC)}, ` +
          `${colsSql('p', DETAIL_PRODUCT_SPEC, 'prod__')}, ` +
          'cat.name AS "cat__name", ' +
          `${colsSql('cb', COMBO_SELECT_SPEC, 'combo__')}` +
          ' FROM "OrderItem" i' +
          ' LEFT JOIN "Product" p ON p.tenant_id = $1 AND p.id = i."productId"' +
          ' LEFT JOIN "Category" cat ON cat.tenant_id = $1 AND cat.id = p."categoryId"' +
          ' LEFT JOIN "Combo" cb ON cb.tenant_id = $1 AND cb.id = i."comboId"' +
          ' WHERE i.tenant_id = $1 AND i."orderId" = $2' +
          ' ORDER BY i."createdAt" ASC, i.id ASC',
        [tenantId, orderId],
      );
      const variantIds = itemRows
        .map((r) => r.variantId as string | null)
        .filter((v): v is string => !!v);
      const variants = await this.variantsTx(tx, tenantId, variantIds);
      // variant.product { id, variants: active select + attr chain }
      const variantProductIds = [
        ...new Set([...variants.values()].map((v) => v.productId as string)),
      ];
      const activeByProduct = new Map<string, Row[]>();
      if (variantProductIds.length > 0) {
        const activeRows = await tx.query(
          'SELECT id, "productId", image, images FROM "ProductVariant" ' +
            'WHERE tenant_id = $1 AND "productId" = ANY($2::text[]) ' +
            'AND "isActive" = true ORDER BY "sortOrder" ASC, id ASC',
          [tenantId, variantProductIds],
        );
        const activeIds = activeRows.map((r) => r.id as string);
        const avByVariant = new Map<string, Row[]>();
        if (activeIds.length > 0) {
          const avRows = await tx.query(
            'SELECT pvav."variantId", av.value AS "av__value", ' +
              'av."hexCode" AS "av__hexCode", a.name AS "a__name", ' +
              'av.id AS "av__id", a.id AS "a__id" ' +
              'FROM "ProductVariantAttributeValue" pvav' +
              ' LEFT JOIN "AttributeValue" av' +
              ' ON av.tenant_id = $1 AND av.id = pvav."attributeValueId"' +
              ' LEFT JOIN "Attribute" a' +
              ' ON a.tenant_id = $1 AND a.id = av."attributeId"' +
              ' WHERE pvav.tenant_id = $1 AND pvav."variantId" = ANY($2::text[])' +
              ' ORDER BY pvav."variantId" ASC, av."attributeId" ASC,' +
              ' av."sortOrder" ASC, pvav.id ASC',
            [tenantId, activeIds],
          );
          for (const r of avRows) {
            const entry: Row = {
              attributeValue:
                r.av__id === null || r.av__id === undefined
                  ? null
                  : {
                      value: r.av__value,
                      hexCode: r.av__hexCode ?? null,
                      attribute:
                        r.a__id === null || r.a__id === undefined
                          ? null
                          : { name: r.a__name },
                    },
            };
            const list = avByVariant.get(r.variantId as string) ?? [];
            list.push(entry);
            avByVariant.set(r.variantId as string, list);
          }
        }
        for (const r of activeRows) {
          const entry: Row = {
            id: r.id,
            image: r.image ?? null,
            images: r.images ?? null,
            attributeValues: avByVariant.get(r.id as string) ?? [],
          };
          const list = activeByProduct.get(r.productId as string) ?? [];
          list.push(entry);
          activeByProduct.set(r.productId as string, list);
        }
      }
      for (const variant of variants.values()) {
        // Prisma include order: scalars, product, attributeValues.
        const { attributeValues, ...scalars } = variant;
        const rebuilt: Row = {
          ...scalars,
          product: {
            id: variant.productId,
            variants: activeByProduct.get(variant.productId as string) ?? [],
          },
          attributeValues,
        };
        variants.set(variant.id as string, rebuilt);
      }
      const items = itemRows.map((r) => {
        const item = mapSpecRow(r, ORDER_ITEM_SPEC);
        const product = mapJoined(r, DETAIL_PRODUCT_SPEC, 'prod__');
        if (product) {
          product.category =
            r.cat__name === null || r.cat__name === undefined
              ? null
              : { name: r.cat__name };
        }
        item.product = product;
        item.combo = mapJoined(r, COMBO_SELECT_SPEC, 'combo__');
        item.variant = r.variantId
          ? (variants.get(r.variantId as string) ?? null)
          : null;
        return item;
      });

      const payments = await this.paymentsTx(tx, tenantId, [orderId], true);
      const dispatchLogs = await this.dispatchLogsTx(tx, tenantId, [orderId]);
      const dispatches = await this.dispatchesTx(tx, tenantId, [orderId]);
      const shipments = await this.shipmentsTx(tx, tenantId, [orderId]);

      // returnOfOrder / returnOrders: full order + status full.
      const linkedSql =
        `SELECT ${colsSql('o', ORDER_SPEC)}, ` +
        `${colsSql('st', ORDER_STATUS_SPEC, 'status__')}` +
        ' FROM "Order" o' +
        ' LEFT JOIN "OrderStatus" st ON st.tenant_id = $1 AND st.id = o."statusId"';
      const mapLinked = (r: Row): Row => ({
        ...mapOrderRow(r),
        status: mapJoined(r, ORDER_STATUS_SPEC, 'status__'),
      });
      let returnOfOrder: Row | null = null;
      if (row.returnOfOrderId) {
        const linked = await tx.query(
          `${linkedSql} WHERE o.tenant_id = $1 AND o.id = $2 LIMIT 1`,
          [tenantId, row.returnOfOrderId],
        );
        returnOfOrder = linked.length ? mapLinked(linked[0]) : null;
      }
      const returnOrderRows = await tx.query(
        `${linkedSql} WHERE o.tenant_id = $1 AND o."returnOfOrderId" = $2` +
          ' ORDER BY o."createdAt" ASC, o.id ASC',
        [tenantId, orderId],
      );

      const returnRows = await tx.query(
        'SELECT id, status::text AS status, ' +
          `("receivedAt" AT TIME ZONE 'UTC') AS "receivedAt", items ` +
          'FROM "Return" WHERE tenant_id = $1 AND "orderId" = $2 ' +
          'AND status = ANY($3::"ReturnStatus"[]) ' +
          'ORDER BY "createdAt" ASC, id ASC',
        [tenantId, orderId, RECEIVED_RETURN_STATUSES],
      );
      const returns = returnRows.map((r) => ({
        id: r.id,
        status: r.status,
        receivedAt:
          r.receivedAt === null || r.receivedAt === undefined
            ? null
            : toDate(r.receivedAt),
        items: r.items ?? null,
      }));

      // exchangeOfOrder select + status select + items selects.
      let exchangeOfOrder: Row | null = null;
      if (row.exchangeOfOrderId) {
        const exRows = await tx.query(
          `SELECT ${colsSql('o', EXCHANGE_ORDER_SPEC)}, ` +
            `${colsSql('st', STATUS_SELECT_SPEC, 'status__')}` +
            ' FROM "Order" o' +
            ' LEFT JOIN "OrderStatus" st ON st.tenant_id = $1 AND st.id = o."statusId"' +
            ' WHERE o.tenant_id = $1 AND o.id = $2 LIMIT 1',
          [tenantId, row.exchangeOfOrderId],
        );
        if (exRows.length > 0) {
          const exItemRows = await tx.query(
            `SELECT ${colsSql('i', EXCHANGE_ITEM_SPEC)}, ` +
              `${colsSql('p', EXCHANGE_PRODUCT_SPEC, 'prod__')}, ` +
              `${colsSql('v', EXCHANGE_VARIANT_SPEC, 'var__')}` +
              ' FROM "OrderItem" i' +
              ' LEFT JOIN "Product" p ON p.tenant_id = $1 AND p.id = i."productId"' +
              ' LEFT JOIN "ProductVariant" v ON v.tenant_id = $1 AND v.id = i."variantId"' +
              ' WHERE i.tenant_id = $1 AND i."orderId" = $2' +
              ' ORDER BY i."createdAt" ASC, i.id ASC',
            [tenantId, row.exchangeOfOrderId],
          );
          exchangeOfOrder = {
            ...mapSpecRow(exRows[0], EXCHANGE_ORDER_SPEC),
            status: mapJoined(exRows[0], STATUS_SELECT_SPEC, 'status__'),
            items: exItemRows.map((r) => ({
              ...mapSpecRow(r, EXCHANGE_ITEM_SPEC),
              product: mapJoined(r, EXCHANGE_PRODUCT_SPEC, 'prod__'),
              variant: mapJoined(r, EXCHANGE_VARIANT_SPEC, 'var__'),
            })),
          };
        }
      }

      const lock = mapJoined(row, EDIT_LOCK_SPEC, 'lock__');
      if (lock) {
        lock.user =
          row.lockuser__firstName === null && row.lockuser__lastName === null
            ? null
            : {
                firstName: row.lockuser__firstName ?? null,
                lastName: row.lockuser__lastName ?? null,
              };
      }
      return {
        ...mapOrderRow(row),
        customer: mapJoined(row, CUSTOMER_SELECT_SPEC, 'cust__'),
        status: mapJoined(row, ORDER_STATUS_SPEC, 'status__'),
        shipment: shipments.get(orderId) ?? null,
        showroom: mapJoined(row, SHOWROOM_SELECT_SPEC, 'show__'),
        assignee: mapJoined(row, USER_SELECT_SPEC, 'assignee__'),
        items,
        payments: payments.get(orderId) ?? [],
        dispatchLogs: dispatchLogs.get(orderId) ?? [],
        dispatches: dispatches.get(orderId) ?? [],
        returnOfOrder,
        returnOrders: returnOrderRows.map(mapLinked),
        returns,
        editLock: lock,
        exchangeOfOrder,
      };
    });
  }

  /** Legacy timeline actors: id -> email select. */
  async userEmailsByIds(tenantId: string, ids: string[]) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT id, email FROM "User" WHERE tenant_id = $1 AND id = ANY($2::text[])',
        [tenantId, ids],
      );
      return rows.map((r) => ({
        id: r.id as string,
        email: r.email as string,
      }));
    });
  }

  /** Payment recorders: id + name select. */
  async userNamesByIds(tenantId: string, ids: string[]) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT id, "firstName", "lastName" FROM "User" ' +
          'WHERE tenant_id = $1 AND id = ANY($2::text[])',
        [tenantId, ids],
      );
      return rows.map((r) => ({
        id: r.id as string,
        firstName: r.firstName as string,
        lastName: r.lastName as string,
      }));
    });
  }

  // ── Packet19-E writes ('orders.writes', flag OFF) ──────────

  private write<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, WRITE_OPTIONS);
  }

  /** addNote: timeline append + status/customer include shape. */
  async addOrderNote(
    tenantId: string,
    orderId: string,
    entry: Record<string, unknown>,
  ): Promise<Row | null> {
    return this.write(tenantId, async (tx) => {
      const found = await tx.query(
        'SELECT o.timeline, o."trashedAt", o."statusId", o."customerId" ' +
          'FROM "Order" AS o WHERE o.tenant_id = $1 AND o.id = $2',
        [tenantId, orderId],
      );
      if (found.length === 0 || found[0].trashedAt) return null;
      const timeline = [
        ...(Array.isArray(found[0].timeline) ? found[0].timeline : []),
        entry,
      ];
      const rows = await tx.query(
        `UPDATE "Order" AS o SET timeline = $3::jsonb, ` +
          `"updatedAt" = ${NOW_UTC} ` +
          `WHERE o.tenant_id = $1 AND o.id = $2 ` +
          `RETURNING ${colsSql('o', ORDER_SPEC)}`,
        [tenantId, orderId, JSON.stringify(timeline)],
      );
      if (rows.length === 0)
        throw codedError('P2025', 'Record to update not found (Order)');
      const statusRows = await tx.query(
        `SELECT ${colsSql('s', ORDER_STATUS_SPEC)} ` +
          'FROM "OrderStatus" AS s WHERE s.tenant_id = $1 AND s.id = $2',
        [tenantId, found[0].statusId],
      );
      let customer: Row | null = null;
      if (found[0].customerId) {
        const cust = await tx.query(
          'SELECT c.id, c.name FROM "CustomerProfile" AS c ' +
            'WHERE c.tenant_id = $1 AND c.id = $2',
          [tenantId, found[0].customerId],
        );
        customer =
          cust.length > 0
            ? { id: cust[0].id as string, name: cust[0].name as string }
            : null;
      }
      return {
        ...mapOrderRow(rows[0]),
        status:
          statusRows.length > 0
            ? mapSpecRow(statusRows[0], ORDER_STATUS_SPEC)
            : null,
        customer,
      };
    });
  }

  /** bulkAssign: non-trashed id set + one updateMany. */
  async bulkAssignOrders(
    tenantId: string,
    ids: string[],
    assignedToId: string | null,
    assignedAt: Date | null,
  ): Promise<{ foundIds: string[]; count: number }> {
    return this.write(tenantId, async (tx) => {
      const found = await tx.query(
        'SELECT o.id FROM "Order" AS o WHERE o.tenant_id = $1 ' +
          'AND o.id = ANY($2::text[]) AND o."trashedAt" IS NULL',
        [tenantId, ids],
      );
      const foundIds = found.map((r) => r.id as string);
      if (foundIds.length === 0) return { foundIds, count: 0 };
      try {
        const rows = await tx.query(
          `UPDATE "Order" AS o SET "assignedToId" = $3, ` +
            `"assignedAt" = $4::timestamp, "updatedAt" = ${NOW_UTC} ` +
            `WHERE o.tenant_id = $1 AND o.id = ANY($2::text[]) ` +
            `RETURNING o.id`,
          [
            tenantId,
            foundIds,
            assignedToId,
            assignedAt ? wallTime(assignedAt) : null,
          ],
        );
        return { foundIds, count: rows.length };
      } catch (err) {
        rethrowMapped(err);
      }
    });
  }

  /** rotateViewToken: null = missing/trashed (service 404s). */
  async rotateViewToken(
    tenantId: string,
    orderId: string,
    viewToken: string,
  ): Promise<Row | null> {
    return this.write(tenantId, async (tx) => {
      const found = await tx.query(
        'SELECT o."trashedAt" FROM "Order" AS o ' +
          'WHERE o.tenant_id = $1 AND o.id = $2',
        [tenantId, orderId],
      );
      if (found.length === 0 || found[0].trashedAt) return null;
      try {
        const rows = await tx.query(
          `UPDATE "Order" AS o SET "viewToken" = $3, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE o.tenant_id = $1 AND o.id = $2 ` +
            `RETURNING o.id, o."viewToken", o."displayId"`,
          [tenantId, orderId, viewToken],
        );
        if (rows.length === 0)
          throw codedError('P2025', 'Record to update not found (Order)');
        return {
          id: rows[0].id as string,
          viewToken: rows[0].viewToken as string,
          displayId: rows[0].displayId as string,
        };
      } catch (err) {
        rethrowMapped(err);
      }
    });
  }

  /** One bounded backfillViewTokens batch (id-ordered). */
  async backfillViewTokensBatch(
    tenantId: string,
    cursor: string | null,
    batch: number,
  ): Promise<{ ids: string[]; updated: number }> {
    return this.write(tenantId, async (tx) => {
      const found = await tx.query(
        'SELECT o.id FROM "Order" AS o WHERE o.tenant_id = $1 ' +
          'AND o."viewToken" IS NULL ' +
          'AND ($2::text IS NULL OR o.id > $2) ' +
          'ORDER BY o.id ASC LIMIT $3',
        [tenantId, cursor, batch],
      );
      const ids = found.map((r) => r.id as string);
      let updated = 0;
      for (const id of ids) {
        try {
          const rows = await tx.query(
            `UPDATE "Order" AS o SET "viewToken" = $3, ` +
              `"updatedAt" = ${NOW_UTC} ` +
              `WHERE o.tenant_id = $1 AND o.id = $2 RETURNING o.id`,
            [tenantId, id, randomUUID()],
          );
          if (rows.length === 0)
            throw codedError('P2025', 'Record to update not found (Order)');
        } catch (err) {
          rethrowMapped(err);
        }
        updated += 1;
      }
      return { ids, updated };
    });
  }

  /**
   * Trash write ONLY (goods-already-left branch: no stock
   * release). Recognition patch fields whitelisted.
   */
  async trashOrderWrite(
    tenantId: string,
    orderId: string,
    trashedAt: Date,
    timeline: unknown[],
    patch: {
      firstDeliveredAt?: Date | null;
      revenueDate?: Date | null;
      revenueDateSource?: string | null;
    },
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      const sets = [
        `"trashedAt" = $3::timestamp`,
        `timeline = $4::jsonb`,
        `"updatedAt" = ${NOW_UTC}`,
      ];
      const params: unknown[] = [
        tenantId,
        orderId,
        wallTime(trashedAt),
        JSON.stringify(timeline),
      ];
      const bind = (value: unknown) => {
        params.push(value);
        return `$${params.length}`;
      };
      if ('firstDeliveredAt' in patch)
        sets.push(
          `"firstDeliveredAt" = ${bind(
            patch.firstDeliveredAt ? wallTime(patch.firstDeliveredAt) : null,
          )}::timestamp`,
        );
      if ('revenueDate' in patch)
        sets.push(
          `"revenueDate" = ${bind(
            patch.revenueDate ? wallTime(patch.revenueDate) : null,
          )}::timestamp`,
        );
      if ('revenueDateSource' in patch)
        sets.push(
          `"revenueDateSource" = ${bind(patch.revenueDateSource ?? null)}`,
        );
      const rows = await tx.query(
        `UPDATE "Order" AS o SET ${sets.join(', ')} ` +
          `WHERE o.tenant_id = $1 AND o.id = $2 RETURNING o.id`,
        params,
      );
      if (rows.length === 0)
        throw codedError('P2025', 'Record to update not found (Order)');
    });
  }

  /** Restore write ONLY (no-re-reserve branch). */
  async restoreOrderWrite(
    tenantId: string,
    orderId: string,
    timeline: unknown[],
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      const rows = await tx.query(
        `UPDATE "Order" AS o SET "trashedAt" = NULL, ` +
          `timeline = $3::jsonb, "updatedAt" = ${NOW_UTC} ` +
          `WHERE o.tenant_id = $1 AND o.id = $2 RETURNING o.id`,
        [tenantId, orderId, JSON.stringify(timeline)],
      );
      if (rows.length === 0)
        throw codedError('P2025', 'Record to update not found (Order)');
    });
  }

  /** Order-status config list (sortOrder ASC, id tiebreaker). */
  async listOrderStatuses(tenantId: string): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${colsSql('s', ORDER_STATUS_SPEC)} ` +
          'FROM "OrderStatus" AS s WHERE s.tenant_id = $1 ' +
          'ORDER BY s."sortOrder" ASC, s.id ASC',
        [tenantId],
      );
      return rows.map((r) => mapSpecRow(r, ORDER_STATUS_SPEC));
    });
  }

  /** Order-status config update (not a status transition). */
  async updateOrderStatusConfig(
    tenantId: string,
    id: string,
    data: {
      name?: string;
      color?: string;
      nextStatuses?: string[];
      isInitial?: boolean;
      isFinal?: boolean;
      sortOrder?: number;
    },
  ): Promise<
    { kind: 'ok'; row: Row } | { kind: 'missing' } | { kind: 'invalid-next' }
  > {
    return this.write(tenantId, async (tx) => {
      const found = await tx.query(
        'SELECT s.id FROM "OrderStatus" AS s ' +
          'WHERE s.tenant_id = $1 AND s.id = $2',
        [tenantId, id],
      );
      if (found.length === 0) return { kind: 'missing' as const };
      if (data.nextStatuses) {
        const counted = await tx.query(
          'SELECT count(*)::text AS n FROM "OrderStatus" AS s ' +
            'WHERE s.tenant_id = $1 AND s.id = ANY($2::text[])',
          [tenantId, data.nextStatuses],
        );
        if (Number(counted[0].n) !== data.nextStatuses.length)
          return { kind: 'invalid-next' as const };
      }
      const sets: string[] = [];
      const params: unknown[] = [tenantId, id];
      const bind = (value: unknown) => {
        params.push(value);
        return `$${params.length}`;
      };
      if (data.name !== undefined) sets.push(`name = ${bind(data.name)}`);
      if (data.color !== undefined) sets.push(`color = ${bind(data.color)}`);
      if (data.nextStatuses !== undefined)
        sets.push(
          `"nextStatuses" = ${bind(JSON.stringify(data.nextStatuses))}::jsonb`,
        );
      if (data.isInitial !== undefined)
        sets.push(`"isInitial" = ${bind(data.isInitial)}`);
      if (data.isFinal !== undefined)
        sets.push(`"isFinal" = ${bind(data.isFinal)}`);
      if (data.sortOrder !== undefined)
        sets.push(`"sortOrder" = ${bind(data.sortOrder)}`);
      try {
        const rows =
          sets.length === 0
            ? await tx.query(
                `SELECT ${colsSql('s', ORDER_STATUS_SPEC)} ` +
                  'FROM "OrderStatus" AS s ' +
                  'WHERE s.tenant_id = $1 AND s.id = $2',
                params,
              )
            : await tx.query(
                `UPDATE "OrderStatus" AS s SET ${sets.join(', ')} ` +
                  `WHERE s.tenant_id = $1 AND s.id = $2 ` +
                  `RETURNING ${colsSql('s', ORDER_STATUS_SPEC)}`,
                params,
              );
        if (rows.length === 0)
          throw codedError('P2025', 'Record to update not found (OrderStatus)');
        return {
          kind: 'ok' as const,
          row: mapSpecRow(rows[0], ORDER_STATUS_SPEC),
        };
      } catch (err) {
        rethrowMapped(err);
      }
    });
  }

  // Edit-lock primitives (service logic/order preserved).

  async editLockOrderExists(
    tenantId: string,
    orderId: string,
  ): Promise<boolean> {
    return this.write(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT o.id FROM "Order" AS o WHERE o.tenant_id = $1 AND o.id = $2',
        [tenantId, orderId],
      );
      return rows.length > 0;
    });
  }

  async findEditLock(tenantId: string, orderId: string): Promise<Row | null> {
    return this.write(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${colsSql('l', EDIT_LOCK_SPEC)} ` +
          'FROM "OrderEditLock" AS l ' +
          'WHERE l.tenant_id = $1 AND l."orderId" = $2',
        [tenantId, orderId],
      );
      return rows.length > 0 ? mapSpecRow(rows[0], EDIT_LOCK_SPEC) : null;
    });
  }

  async upsertEditLock(
    tenantId: string,
    orderId: string,
    userId: string,
    now: Date,
    expiresAt: Date,
  ): Promise<Row> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          `INSERT INTO "OrderEditLock" AS l ` +
            `(tenant_id, id, "orderId", "userId", "acquiredAt", ` +
            `"heartbeatAt", "expiresAt") ` +
            `VALUES ($1, $2, $3, $4, $5::timestamp, $5::timestamp, ` +
            `$6::timestamp) ` +
            `ON CONFLICT ("orderId") DO UPDATE SET ` +
            `"userId" = EXCLUDED."userId", ` +
            `"heartbeatAt" = $5::timestamp, ` +
            `"expiresAt" = EXCLUDED."expiresAt" ` +
            `WHERE l.tenant_id = $1 ` +
            `RETURNING ${colsSql('l', EDIT_LOCK_SPEC)}`,
          [
            tenantId,
            randomUUID(),
            orderId,
            userId,
            wallTime(now),
            wallTime(expiresAt),
          ],
        );
        if (rows.length === 0)
          throw codedError('P2002', 'Unique constraint failed (OrderEditLock)');
        return mapSpecRow(rows[0], EDIT_LOCK_SPEC);
      } catch (err) {
        rethrowMapped(err);
      }
    });
  }

  async createEditLock(
    tenantId: string,
    orderId: string,
    userId: string,
    expiresAt: Date,
  ): Promise<Row> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          `INSERT INTO "OrderEditLock" AS l ` +
            `(tenant_id, id, "orderId", "userId", "acquiredAt", ` +
            `"heartbeatAt", "expiresAt") ` +
            `VALUES ($1, $2, $3, $4, ${NOW_UTC}, ${NOW_UTC}, ` +
            `$5::timestamp) ` +
            `RETURNING ${colsSql('l', EDIT_LOCK_SPEC)}`,
          [tenantId, randomUUID(), orderId, userId, wallTime(expiresAt)],
        );
        return mapSpecRow(rows[0], EDIT_LOCK_SPEC);
      } catch (err) {
        rethrowMapped(err);
      }
    });
  }

  async editLockDisplayName(
    tenantId: string,
    userId: string,
  ): Promise<string | null> {
    return this.write(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT u."firstName", u."lastName" FROM "User" AS u ' +
          'WHERE u.tenant_id = $1 AND u.id = $2',
        [tenantId, userId],
      );
      if (rows.length === 0) return null;
      const first = rows[0].firstName as string | null;
      const last = rows[0].lastName as string | null;
      return first || last ? `${first ?? ''} ${last ?? ''}`.trim() : null;
    });
  }

  /** Audit timeline append (best-effort at the service). */
  async appendEditLockAudit(
    tenantId: string,
    orderId: string,
    entry: Record<string, unknown>,
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      const found = await tx.query(
        'SELECT o.timeline FROM "Order" AS o ' +
          'WHERE o.tenant_id = $1 AND o.id = $2',
        [tenantId, orderId],
      );
      if (found.length === 0) return;
      const timeline = [
        ...(Array.isArray(found[0].timeline) ? found[0].timeline : []),
        entry,
      ];
      const rows = await tx.query(
        `UPDATE "Order" AS o SET timeline = $3::jsonb, ` +
          `"updatedAt" = ${NOW_UTC} ` +
          `WHERE o.tenant_id = $1 AND o.id = $2 RETURNING o.id`,
        [tenantId, orderId, JSON.stringify(timeline)],
      );
      if (rows.length === 0)
        throw codedError('P2025', 'Record to update not found (Order)');
    });
  }

  async heartbeatEditLock(
    tenantId: string,
    orderId: string,
    now: Date,
    expiresAt: Date,
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      const rows = await tx.query(
        `UPDATE "OrderEditLock" AS l SET "heartbeatAt" = $3::timestamp, ` +
          `"expiresAt" = $4::timestamp ` +
          `WHERE l.tenant_id = $1 AND l."orderId" = $2 RETURNING l.id`,
        [tenantId, orderId, wallTime(now), wallTime(expiresAt)],
      );
      if (rows.length === 0)
        throw codedError('P2025', 'Record to update not found (OrderEditLock)');
    });
  }

  async deleteEditLock(tenantId: string, orderId: string): Promise<void> {
    return this.write(tenantId, async (tx) => {
      const rows = await tx.query(
        'DELETE FROM "OrderEditLock" AS l ' +
          'WHERE l.tenant_id = $1 AND l."orderId" = $2 RETURNING l.id',
        [tenantId, orderId],
      );
      if (rows.length === 0)
        throw codedError('P2025', 'Record to delete not found (OrderEditLock)');
    });
  }

  // Staff-event ledger (no caller tx only; service gates).

  /** resolveEmployeeByUserId resolution chain, one tx. */
  async resolveEmployeeIdForActor(
    tenantId: string,
    userId: string,
  ): Promise<string | null> {
    return this.write(tenantId, async (tx) => {
      const direct = await tx.query(
        'SELECT e.id FROM "Employee" AS e ' +
          'WHERE e.tenant_id = $1 AND e.id = $2',
        [tenantId, userId],
      );
      if (direct.length > 0) return direct[0].id as string;
      const profile = await tx.query(
        'SELECT u."betterAuthUserId" FROM "User" AS u ' +
          'WHERE u.tenant_id = $1 AND u.id = $2',
        [tenantId, userId],
      );
      const baId = (profile[0]?.betterAuthUserId as string | null) ?? userId;
      const emp = await tx.query(
        'SELECT e.id FROM "Employee" AS e ' +
          'WHERE e.tenant_id = $1 AND e."betterAuthUserId" = $2',
        [tenantId, baId],
      );
      if (emp.length > 0) return emp[0].id as string;
      const byEmail = await tx.query(
        'SELECT u."betterAuthUserId" FROM "User" AS u ' +
          'WHERE u.tenant_id = $1 AND u.email = $2',
        [tenantId, userId],
      );
      if (!byEmail[0]?.betterAuthUserId) return null;
      const empByEmail = await tx.query(
        'SELECT e.id FROM "Employee" AS e ' +
          'WHERE e.tenant_id = $1 AND e."betterAuthUserId" = $2',
        [tenantId, byEmail[0].betterAuthUserId],
      );
      return empByEmail.length > 0 ? (empByEmail[0].id as string) : null;
    });
  }

  async createStaffEvent(
    tenantId: string,
    data: {
      orderId: string;
      userId: string;
      employeeId: string | null;
      action: string;
      fromStatus: string | null;
      toStatus: string | null;
      note: string | null;
      metadata: unknown;
      createdAt: Date;
    },
  ): Promise<Row> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          `INSERT INTO "OrderStaffEvent" AS e ` +
            `(tenant_id, id, "orderId", "employeeId", "userId", action, ` +
            `"fromStatus", "toStatus", note, metadata, "createdAt") ` +
            `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, ` +
            `$11::timestamp) ` +
            `RETURNING e.tenant_id AS "tenantId", e.id, e."orderId", ` +
            `e."employeeId", e."userId", e.action, e."fromStatus", ` +
            `e."toStatus", e.note, e.metadata, ` +
            `(e."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
          [
            tenantId,
            randomUUID(),
            data.orderId,
            data.employeeId,
            data.userId,
            data.action,
            data.fromStatus,
            data.toStatus,
            data.note,
            JSON.stringify(data.metadata ?? {}),
            wallTime(data.createdAt),
          ],
        );
        const r = rows[0];
        return { ...r, createdAt: toDate(r.createdAt) };
      } catch (err) {
        rethrowMapped(err);
      }
    });
  }

  async createStaffEvents(
    tenantId: string,
    rowsIn: Array<{
      orderId: string;
      userId: string;
      employeeId: string | null;
      action: string;
      fromStatus: string | null;
      toStatus: string | null;
      note: string | null;
      metadata: unknown;
      createdAt: Date;
    }>,
  ): Promise<number> {
    if (rowsIn.length === 0) return 0;
    return this.write(tenantId, async (tx) => {
      let count = 0;
      for (const data of rowsIn) {
        try {
          await tx.query(
            `INSERT INTO "OrderStaffEvent" AS e ` +
              `(tenant_id, id, "orderId", "employeeId", "userId", action, ` +
              `"fromStatus", "toStatus", note, metadata, "createdAt") ` +
              `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, ` +
              `$11::timestamp) RETURNING e.id`,
            [
              tenantId,
              randomUUID(),
              data.orderId,
              data.employeeId,
              data.userId,
              data.action,
              data.fromStatus,
              data.toStatus,
              data.note,
              JSON.stringify(data.metadata ?? {}),
              wallTime(data.createdAt),
            ],
          );
        } catch (err) {
          rethrowMapped(err);
        }
        count += 1;
      }
      return count;
    });
  }

  /** backfillFromTimeline page + existing + actor resolution. */
  async staffBackfillPage(
    tenantId: string,
    pageSize: number,
  ): Promise<{
    orders: Array<{
      id: string;
      timeline: unknown;
      assignedToId: string | null;
      createdAt: Date;
    }>;
    existing: Array<{
      orderId: string;
      userId: string;
      action: string;
      toStatus: string | null;
    }>;
    employeesByActor: Map<string, string>;
  }> {
    return this.write(tenantId, async (tx) => {
      const orderRows = await tx.query(
        'SELECT o.id, o.timeline, o."assignedToId", ' +
          `(o."createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
          'FROM "Order" AS o WHERE o.tenant_id = $1 ' +
          // Prisma Json { not: '[]' } compares against the JSON
          // string "[]", so empty-array timelines ARE included
          // (golden-proven); preserved exactly, not "fixed".
          `AND o.timeline <> '"[]"'::jsonb ` +
          'ORDER BY o.id ASC LIMIT $2',
        [tenantId, pageSize],
      );
      const orders = orderRows.map((r) => ({
        id: r.id as string,
        timeline: r.timeline,
        assignedToId: r.assignedToId as string | null,
        createdAt: toDate(r.createdAt),
      }));
      if (orders.length === 0)
        return { orders, existing: [], employeesByActor: new Map() };
      const orderIds = orders.map((o) => o.id);
      const existingRows = await tx.query(
        'SELECT e."orderId", e."userId", e.action, e."toStatus" ' +
          'FROM "OrderStaffEvent" AS e WHERE e.tenant_id = $1 ' +
          'AND e."orderId" = ANY($2::text[])',
        [tenantId, orderIds],
      );
      const existing = existingRows.map((r) => ({
        orderId: r.orderId as string,
        userId: r.userId as string,
        action: r.action as string,
        toStatus: r.toStatus as string | null,
      }));
      // Actor set is derived by the service from timelines;
      // resolution for every distinct performedBy happens here
      // in the same three-query shape as resolveEmployeesByActors.
      const actors = new Set<string>();
      for (const ord of orders) {
        const timeline = Array.isArray(ord.timeline) ? ord.timeline : [];
        for (const entry of timeline as Array<Record<string, unknown>>) {
          const actor = entry?.performedBy;
          if (actor) actors.add(String(actor));
        }
      }
      const employeesByActor = new Map<string, string>();
      if (actors.size > 0) {
        const actorList = [...actors];
        const profilesByEmail = await tx.query(
          'SELECT u.email, u."betterAuthUserId" FROM "User" AS u ' +
            'WHERE u.tenant_id = $1 AND u.email = ANY($2::text[])',
          [tenantId, actorList],
        );
        const byProfile = await tx.query(
          'SELECT e.id, e."betterAuthUserId" FROM "Employee" AS e ' +
            'WHERE e.tenant_id = $1 ' +
            'AND e."betterAuthUserId" = ANY($2::text[])',
          [tenantId, actorList],
        );
        const byEmployeeId = await tx.query(
          'SELECT e.id FROM "Employee" AS e ' +
            'WHERE e.tenant_id = $1 AND e.id = ANY($2::text[])',
          [tenantId, actorList],
        );
        const employeeIdByCentralId = new Map(
          byProfile.map((e) => [e.betterAuthUserId as string, e.id as string]),
        );
        for (const p of profilesByEmail) {
          if (!p.betterAuthUserId) continue;
          const empId = employeeIdByCentralId.get(p.betterAuthUserId as string);
          if (empId) employeesByActor.set(p.email as string, empId);
        }
        for (const emp of byProfile) {
          employeesByActor.set(
            emp.betterAuthUserId as string,
            emp.id as string,
          );
        }
        for (const emp of byEmployeeId) {
          employeesByActor.set(emp.id as string, emp.id as string);
        }
      }
      return { orders, existing, employeesByActor };
    });
  }

  // ── Packet23-B harder writes (granular keys, flag OFF) ────
  // 'orders.update': updateOrder slice with items/customerInfo/
  // paymentOptionType absent (single order-row write; the
  // items-bearing branch re-reserves stock and the customer/
  // payment branches write profile/payment rows — all pinned
  // Prisma) + manual addItem/removeItem (manual lines skip
  // every stock path by construction: resolveAndApplyStock
  // early-returns on productId null). 'orders.status-
  // transition': updateStatus/transitionOrderStatus targets
  // with NO stock side effect + submitPaymentProof. Stock
  // targets (Confirmed/Cancelled/Delivered/Returned/Return
  // Pending/Hold-from-Cancelled-or-Confirmed), caller-tx
  // calls, bulkStatusChange, verifyPayment (Confirmed leg),
  // cancelByCustomer, partial returns and create() (stock
  // reserve + coupon/counter exactly-once + payment +
  // tracking in one 2.2k-line closure) stay Prisma-pinned.
  // Money: exact bignumber, rounding-once HALF_UP 2dp at the
  // persist boundary (Boss DEC-13/#32); totals recomputed
  // in-tx from stored exact item strings, never service
  // floats. Every query tenant_id = $1 + withTenant RLS.

  /** Exact totals from stored lines (price*qty + addon). */
  private async exactTotalsTx(
    tx: Tx,
    tenantId: string,
    orderId: string,
    shippingCharge: string,
    discount: string,
    discountType: string,
  ): Promise<{ subtotal: string; total: string }> {
    const rows = await tx.query(
      'SELECT i.price::text AS price, i.quantity, ' +
        'i."addonAmount"::text AS "addonAmount" FROM "OrderItem" AS i ' +
        'WHERE i.tenant_id = $1 AND i."orderId" = $2',
      [tenantId, orderId],
    );
    let subtotal: MoneyValue = money('0');
    for (const r of rows) {
      subtotal = addMoney(
        subtotal,
        addMoney(
          mulMoney(r.price as string, String(r.quantity)),
          (r.addonAmount as string | null) ?? '0',
        ),
      );
    }
    const effective =
      discountType === 'percentage'
        ? divMoney(mulMoney(subtotal, discount), '100')
        : money(discount);
    let total = subMoney(addMoney(subtotal, shippingCharge), effective);
    if (total.isNegative()) total = money('0');
    return {
      subtotal: roundMoney(subtotal).toFixed(2),
      total: roundMoney(total).toFixed(2),
    };
  }

  private async statusRowTx(
    tx: Tx,
    tenantId: string,
    statusId: string | null,
  ): Promise<Row | null> {
    if (!statusId) return null;
    const rows = await tx.query(
      `SELECT ${colsSql('s', ORDER_STATUS_SPEC)} ` +
        'FROM "OrderStatus" AS s WHERE s.tenant_id = $1 AND s.id = $2',
      [tenantId, statusId],
    );
    return rows.length ? mapSpecRow(rows[0], ORDER_STATUS_SPEC) : null;
  }

  private async customerSelectTx(
    tx: Tx,
    tenantId: string,
    customerId: string | null,
    spec: ColSpec[],
  ): Promise<Row | null> {
    if (!customerId) return null;
    const rows = await tx.query(
      `SELECT ${colsSql('c', spec)} FROM "CustomerProfile" AS c ` +
        'WHERE c.tenant_id = $1 AND c.id = $2',
      [tenantId, customerId],
    );
    return rows.length ? mapSpecRow(rows[0], spec) : null;
  }

  /** updateOrder return include (customer/status/shipment/
   * assignee/items+product/payments/dispatches desc). */
  private async updateIncludeTx(
    tx: Tx,
    tenantId: string,
    order: Row,
  ): Promise<Row> {
    const orderId = order.id as string;
    const items = await this.itemsTx(tx, tenantId, [orderId], 'my');
    const payments = await this.paymentsTx(tx, tenantId, [orderId]);
    const dispatches = await this.dispatchesTx(tx, tenantId, [orderId]);
    const shipments = await this.shipmentsTx(tx, tenantId, [orderId]);
    let assignee: Row | null = null;
    if (order.assignedToId) {
      const rows = await tx.query(
        `SELECT ${colsSql('u', USER_SELECT_SPEC)} FROM "User" AS u ` +
          'WHERE u.tenant_id = $1 AND u.id = $2',
        [tenantId, order.assignedToId],
      );
      assignee = rows.length ? mapSpecRow(rows[0], USER_SELECT_SPEC) : null;
    }
    return {
      ...order,
      customer: await this.customerSelectTx(
        tx,
        tenantId,
        order.customerId as string | null,
        CUSTOMER_SELECT_SPEC,
      ),
      status: await this.statusRowTx(
        tx,
        tenantId,
        order.statusId as string | null,
      ),
      shipment: shipments.get(orderId) ?? null,
      assignee,
      items: items.get(orderId) ?? [],
      payments: payments.get(orderId) ?? [],
      dispatches: dispatches.get(orderId) ?? [],
    };
  }

  /**
   * orders.update — updateOrder non-item/customer/payment
   * slice. Patch money arrives as exact decimal strings
   * (service String(dtoNumber)); absent fields keep stored
   * values, read in-tx for the totals recompute.
   */
  async updateOrderHarder(
    tenantId: string,
    orderId: string,
    patch: {
      timeline: unknown[];
      shippingCharge?: string;
      shippingChargeOverridden?: boolean;
      selectedShippingOptionId?: string | null;
      discount?: string;
      discountType?: string;
      customerNotes?: string;
      officeNotes?: string;
      shippingAddress?: unknown;
      billingAddress?: unknown;
      shippingCost?: string | null;
      shippingCostSource?: string | null;
      assignedToId?: string;
      assignedAt?: Date;
    },
  ): Promise<Row> {
    return this.write(tenantId, async (tx) => {
      const found = await tx.query(
        'SELECT o."shippingCharge"::text AS "shippingCharge", ' +
          'o.discount::text AS discount, o."discountType" ' +
          'FROM "Order" AS o WHERE o.tenant_id = $1 AND o.id = $2',
        [tenantId, orderId],
      );
      if (found.length === 0)
        throw codedError('P2025', 'Record to update not found (Order)');
      const shipping =
        patch.shippingCharge ?? (found[0].shippingCharge as string);
      const discount = patch.discount ?? (found[0].discount as string);
      const discountType =
        patch.discountType ??
        (found[0].discountType as string | null) ??
        'flat';
      const totals = await this.exactTotalsTx(
        tx,
        tenantId,
        orderId,
        shipping,
        discount,
        discountType,
      );
      const params: unknown[] = [tenantId, orderId];
      const bind = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };
      const sets = [
        `subtotal = ${bind(totals.subtotal)}::numeric`,
        `total = ${bind(totals.total)}::numeric`,
        `timeline = ${bind(JSON.stringify(patch.timeline))}::jsonb`,
        `"updatedAt" = ${NOW_UTC}`,
      ];
      if (patch.shippingCharge !== undefined)
        sets.push(
          `"shippingCharge" = ${bind(roundMoney(patch.shippingCharge).toFixed(2))}::numeric`,
        );
      if (patch.shippingChargeOverridden !== undefined)
        sets.push(
          `"shippingChargeOverridden" = ${bind(patch.shippingChargeOverridden)}`,
        );
      if (patch.selectedShippingOptionId !== undefined)
        sets.push(
          `"selectedShippingOptionId" = ${bind(patch.selectedShippingOptionId)}`,
        );
      if (patch.discount !== undefined)
        sets.push(
          `discount = ${bind(roundMoney(patch.discount).toFixed(2))}::numeric`,
        );
      if (patch.discountType !== undefined)
        sets.push(`"discountType" = ${bind(patch.discountType)}`);
      if (patch.customerNotes !== undefined)
        sets.push(`"customerNotes" = ${bind(patch.customerNotes)}`);
      if (patch.officeNotes !== undefined)
        sets.push(`"officeNotes" = ${bind(patch.officeNotes)}`);
      if (patch.shippingAddress !== undefined)
        sets.push(
          `"shippingAddress" = ${bind(JSON.stringify(patch.shippingAddress))}::jsonb`,
        );
      if (patch.billingAddress !== undefined)
        sets.push(
          `"billingAddress" = ${bind(JSON.stringify(patch.billingAddress))}::jsonb`,
        );
      if (patch.shippingCost !== undefined)
        sets.push(
          `"shippingCost" = ${bind(
            patch.shippingCost === null
              ? null
              : roundMoney(patch.shippingCost).toFixed(2),
          )}::numeric`,
        );
      if (patch.shippingCostSource !== undefined)
        sets.push(`"shippingCostSource" = ${bind(patch.shippingCostSource)}`);
      if (patch.assignedToId !== undefined) {
        sets.push(`"assignedToId" = ${bind(patch.assignedToId)}`);
        sets.push(
          `"assignedAt" = ${bind(
            patch.assignedAt ? wallTime(patch.assignedAt) : null,
          )}::timestamp`,
        );
      }
      let rows: Row[];
      try {
        rows = await tx.query(
          `UPDATE "Order" AS o SET ${sets.join(', ')} ` +
            'WHERE o.tenant_id = $1 AND o.id = $2 ' +
            `RETURNING ${colsSql('o', ORDER_SPEC)}`,
          params,
        );
      } catch (err) {
        rethrowMapped(err);
      }
      if (rows.length === 0)
        throw codedError('P2025', 'Record to update not found (Order)');
      return this.updateIncludeTx(tx, tenantId, mapOrderRow(rows[0]));
    });
  }

  /** Shared manual-item order rewrite + items include. */
  private async manualItemOrderTx(
    tx: Tx,
    tenantId: string,
    orderId: string,
    timeline: unknown[],
    assign: { assignedToId: string; assignedAt: Date } | null,
  ): Promise<Row> {
    const found = await tx.query(
      'SELECT o."shippingCharge"::text AS "shippingCharge", ' +
        'o.discount::text AS discount, o."discountType" ' +
        'FROM "Order" AS o WHERE o.tenant_id = $1 AND o.id = $2',
      [tenantId, orderId],
    );
    if (found.length === 0)
      throw codedError('P2025', 'Record to update not found (Order)');
    const totals = await this.exactTotalsTx(
      tx,
      tenantId,
      orderId,
      found[0].shippingCharge as string,
      found[0].discount as string,
      (found[0].discountType as string | null) ?? 'flat',
    );
    const params: unknown[] = [
      tenantId,
      orderId,
      totals.subtotal,
      totals.total,
      JSON.stringify(timeline),
    ];
    const sets = [
      'subtotal = $3::numeric',
      'total = $4::numeric',
      'timeline = $5::jsonb',
      `"updatedAt" = ${NOW_UTC}`,
    ];
    if (assign) {
      params.push(assign.assignedToId, wallTime(assign.assignedAt));
      sets.push('"assignedToId" = $6', '"assignedAt" = $7::timestamp');
    }
    const rows = await tx.query(
      `UPDATE "Order" AS o SET ${sets.join(', ')} ` +
        'WHERE o.tenant_id = $1 AND o.id = $2 ' +
        `RETURNING ${colsSql('o', ORDER_SPEC)}`,
      params,
    );
    if (rows.length === 0)
      throw codedError('P2025', 'Record to update not found (Order)');
    const items = await this.itemsTx(tx, tenantId, [orderId], 'my');
    return { ...mapOrderRow(rows[0]), items: items.get(orderId) ?? [] };
  }

  /** orders.update — addItem manual branch (no stock leg). */
  async addManualItem(
    tenantId: string,
    orderId: string,
    item: {
      manualName: string;
      quantity: number;
      price: string;
      costSnapshot: string;
      costType: string;
    },
    timeline: unknown[],
    assign: { assignedToId: string; assignedAt: Date } | null,
  ): Promise<Row> {
    return this.write(tenantId, async (tx) => {
      try {
        await tx.query(
          'INSERT INTO "OrderItem" AS i (tenant_id, id, "orderId", ' +
            '"productId", "variantId", quantity, price, "isManual", ' +
            '"manualName", "costSnapshot", "costType", "createdAt") ' +
            'VALUES ($1, $2, $3, NULL, NULL, $4, $5::numeric, true, ' +
            `$6, $7::numeric, $8, ${NOW_UTC}) RETURNING i.id`,
          [
            tenantId,
            randomUUID(),
            orderId,
            item.quantity,
            roundMoney(item.price).toFixed(2),
            item.manualName,
            roundMoney(item.costSnapshot).toFixed(2),
            item.costType,
          ],
        );
      } catch (err) {
        rethrowMapped(err);
      }
      return this.manualItemOrderTx(tx, tenantId, orderId, timeline, assign);
    });
  }

  /**
   * orders.update — removeItem manual branch. Conditional
   * delete (manual + product-less) is the stock-free proof;
   * 0 rows = null (service 404s; Prisma deleted by id only
   * after its pre-read — pinned hardening).
   */
  async removeManualItem(
    tenantId: string,
    orderId: string,
    itemId: string,
    timeline: unknown[],
    assign: { assignedToId: string; assignedAt: Date } | null,
  ): Promise<Row | null> {
    return this.write(tenantId, async (tx) => {
      const deleted = await tx.query(
        'DELETE FROM "OrderItem" AS i WHERE i.tenant_id = $1 ' +
          'AND i."orderId" = $2 AND i.id = $3 AND i."isManual" = true ' +
          'AND i."productId" IS NULL RETURNING i.id',
        [tenantId, orderId, itemId],
      );
      if (deleted.length === 0) return null;
      return this.manualItemOrderTx(tx, tenantId, orderId, timeline, assign);
    });
  }

  /** Employee resolution inside the transition tx (same
   * three-shape lookup as OrderStaffPerformanceService). */
  private async resolveEmployeeTx(
    tx: Tx,
    tenantId: string,
    userId: string,
  ): Promise<string | null> {
    const direct = await tx.query(
      'SELECT e.id FROM "Employee" AS e ' +
        'WHERE e.tenant_id = $1 AND e.id = $2',
      [tenantId, userId],
    );
    if (direct.length) return direct[0].id as string;
    const profile = await tx.query(
      'SELECT u."betterAuthUserId" FROM "User" AS u ' +
        'WHERE u.tenant_id = $1 AND u.id = $2',
      [tenantId, userId],
    );
    const baId = (profile[0]?.betterAuthUserId as string | null) ?? userId;
    const emp = await tx.query(
      'SELECT e.id FROM "Employee" AS e ' +
        'WHERE e.tenant_id = $1 AND e."betterAuthUserId" = $2',
      [tenantId, baId],
    );
    if (emp.length) return emp[0].id as string;
    const byEmail = await tx.query(
      'SELECT u."betterAuthUserId" FROM "User" AS u ' +
        'WHERE u.tenant_id = $1 AND u.email = $2',
      [tenantId, userId],
    );
    if (!byEmail[0]?.betterAuthUserId) return null;
    const empByEmail = await tx.query(
      'SELECT e.id FROM "Employee" AS e ' +
        'WHERE e.tenant_id = $1 AND e."betterAuthUserId" = $2',
      [tenantId, byEmail[0].betterAuthUserId],
    );
    return empByEmail.length ? (empByEmail[0].id as string) : null;
  }

  /**
   * orders.status-transition — one conditional status write
   * in one withTenant tx: transition-actor GUCs (tx-local,
   * trigger attribution identical), order update guarded on
   * the expected from-status (Prisma updated unconditionally
   * after a pre-read — concurrent-transition last-wins is
   * refused here, pinned hardening; 0 rows = null), trigger
   * transition-id readback, staff event. Tracking capture
   * is NOT in this tx (service fires post-commit; lifecycle
   * events are unmapped for every target admitted here, so
   * only a tenant-configured validated-Purchase status can
   * capture — atomicity window pinned). withItems is the
   * in-tx snapshot that capture consumes.
   */
  async statusTransition(
    tenantId: string,
    input: {
      orderId: string;
      fromStatusId: string;
      toStatusId: string;
      toStatusName: string;
      timeline?: unknown[];
      recognition?: {
        firstDeliveredAt?: Date | null;
        revenueDate?: Date | null;
        revenueDateSource?: string | null;
      };
      assign?: { assignedToId: string; assignedAt: Date } | null;
      paymentStatus?: string;
      paymentProof?: unknown;
      actor: {
        userId: string | null;
        actorType: string;
        note: string | null;
        source: string;
      };
      staffEvent?: {
        userId: string;
        action: string;
        fromStatus: string;
        toStatus: string;
        note: string;
      } | null;
      include: 'status' | 'proof' | 'none';
    },
  ): Promise<{
    order: Row;
    transitionId: string | null;
    withItems: Row;
  } | null> {
    return this.write(tenantId, async (tx) => {
      await tx.query(
        "SELECT set_config('app.tenant_id', $1, true), " +
          "set_config('app.transition_actor_user_id', $2, true), " +
          "set_config('app.transition_actor_type', $3, true), " +
          "set_config('app.transition_note', $4, true), " +
          "set_config('app.transition_source', $5, true), " +
          "set_config('app.transition_idempotency_key', '', true)",
        [
          tenantId,
          input.actor.userId ?? '',
          input.actor.actorType,
          input.actor.note ?? '',
          input.actor.source,
        ],
      );
      const params: unknown[] = [tenantId, input.orderId, input.fromStatusId];
      const bind = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };
      const sets = [
        `"statusId" = ${bind(input.toStatusId)}`,
        `"updatedAt" = ${NOW_UTC}`,
      ];
      if (input.timeline !== undefined)
        sets.push(`timeline = ${bind(JSON.stringify(input.timeline))}::jsonb`);
      const rec = input.recognition ?? {};
      if ('firstDeliveredAt' in rec)
        sets.push(
          `"firstDeliveredAt" = ${bind(rec.firstDeliveredAt ? wallTime(rec.firstDeliveredAt) : null)}::timestamp`,
        );
      if ('revenueDate' in rec)
        sets.push(
          `"revenueDate" = ${bind(rec.revenueDate ? wallTime(rec.revenueDate) : null)}::timestamp`,
        );
      if ('revenueDateSource' in rec)
        sets.push(
          `"revenueDateSource" = ${bind(rec.revenueDateSource ?? null)}`,
        );
      if (input.assign) {
        sets.push(`"assignedToId" = ${bind(input.assign.assignedToId)}`);
        sets.push(
          `"assignedAt" = ${bind(wallTime(input.assign.assignedAt))}::timestamp`,
        );
      }
      if (input.paymentStatus !== undefined)
        sets.push(
          `"paymentStatus" = ${bind(input.paymentStatus)}::"PaymentStatus"`,
        );
      if (input.paymentProof !== undefined)
        sets.push(
          `"paymentProof" = ${bind(JSON.stringify(input.paymentProof))}::jsonb`,
        );
      let rows: Row[];
      try {
        rows = await tx.query(
          `UPDATE "Order" AS o SET ${sets.join(', ')} ` +
            'WHERE o.tenant_id = $1 AND o.id = $2 AND o."statusId" = $3 ' +
            `RETURNING ${colsSql('o', ORDER_SPEC)}`,
          params,
        );
      } catch (err) {
        rethrowMapped(err);
      }
      if (rows.length === 0) return null;
      const order = mapOrderRow(rows[0]);

      let transitionId: string | null = null;
      const reg = await tx.query(
        'SELECT ($1::text IS NOT NULL) AND ' +
          `to_regclass('"OrderStatusTransition"') IS NOT NULL AS ok`,
        [tenantId],
      );
      if (reg[0]?.ok) {
        const tRows = await tx.query(
          'SELECT t.id FROM "OrderStatusTransition" AS t ' +
            'WHERE t.tenant_id = $1 AND t."orderId" = $2 ' +
            'AND t."toStatus" = $3 ' +
            'ORDER BY t."occurredAt" DESC, t."createdAt" DESC, t.id DESC ' +
            'LIMIT 1',
          [tenantId, input.orderId, input.toStatusName],
        );
        transitionId = tRows.length ? (tRows[0].id as string) : null;
      }

      if (input.staffEvent) {
        // Prisma recordStaffEvent swallows ledger failures so
        // they never fail the transition; SAVEPOINT keeps that
        // semantics without poisoning the transition tx.
        await tx.query('SAVEPOINT packet23_staff_event', []);
        try {
          const employeeId = await this.resolveEmployeeTx(
            tx,
            tenantId,
            input.staffEvent.userId,
          );
          try {
            await tx.query(
              'INSERT INTO "OrderStaffEvent" AS e (tenant_id, id, ' +
                '"orderId", "employeeId", "userId", action, "fromStatus", ' +
                '"toStatus", note, metadata, "createdAt") VALUES ' +
                `($1, $2, $3, $4, $5, $6, $7, $8, $9, '{}'::jsonb, ${NOW_UTC}) ` +
                'RETURNING e.id',
              [
                tenantId,
                randomUUID(),
                input.orderId,
                employeeId,
                input.staffEvent.userId,
                input.staffEvent.action,
                input.staffEvent.fromStatus,
                input.staffEvent.toStatus,
                input.staffEvent.note,
              ],
            );
          } catch (err) {
            rethrowMapped(err);
          }
          await tx.query('RELEASE SAVEPOINT packet23_staff_event', []);
        } catch {
          await tx.query('ROLLBACK TO SAVEPOINT packet23_staff_event', []);
          await tx.query('RELEASE SAVEPOINT packet23_staff_event', []);
        }
      }

      // Tracking snapshot shape (items+product/combo/variant,
      // customer full, payments) read in-tx.
      const itemRows = await tx.query(
        `SELECT ${colsSql('i', ORDER_ITEM_SPEC)}, ` +
          'p.id AS "prod__id", p.name AS "prod__name", ' +
          'p.sku AS "prod__sku", cat.name AS "cat__name", ' +
          'cb.id AS "combo__id", cb.name AS "combo__name", ' +
          'v.id AS "var__id", v.sku AS "var__sku" ' +
          'FROM "OrderItem" AS i ' +
          'LEFT JOIN "Product" AS p ON p.tenant_id = $1 AND p.id = i."productId" ' +
          'LEFT JOIN "Category" AS cat ON cat.tenant_id = $1 AND cat.id = p."categoryId" ' +
          'LEFT JOIN "Combo" AS cb ON cb.tenant_id = $1 AND cb.id = i."comboId" ' +
          'LEFT JOIN "ProductVariant" AS v ON v.tenant_id = $1 AND v.id = i."variantId" ' +
          'WHERE i.tenant_id = $1 AND i."orderId" = $2 ' +
          'ORDER BY i."createdAt" ASC, i.id ASC',
        [tenantId, input.orderId],
      );
      const items = itemRows.map((r) => ({
        ...mapSpecRow(r, ORDER_ITEM_SPEC),
        product:
          r.prod__id == null
            ? null
            : {
                id: r.prod__id,
                name: r.prod__name,
                sku: r.prod__sku ?? null,
                category: r.cat__name == null ? null : { name: r.cat__name },
              },
        combo:
          r.combo__id == null ? null : { id: r.combo__id, name: r.combo__name },
        variant:
          r.var__id == null ? null : { id: r.var__id, sku: r.var__sku ?? null },
      }));
      const payments = await this.paymentsTx(tx, tenantId, [input.orderId]);
      const customer = await this.customerSelectTx(
        tx,
        tenantId,
        order.customerId as string | null,
        [
          ['tenantId', 'tenant_id', 'v'],
          ['id', 'id', 'v'],
          ['betterAuthUserId', 'betterAuthUserId', 'v'],
          ['externalId', 'externalId', 'v'],
          ['phone', 'phone', 'v'],
          ['email', 'email', 'v'],
          ['name', 'name', 'v'],
          ['dateOfBirth', 'dateOfBirth', 'T'],
          ['company', 'company', 'v'],
          ['createdAt', 'createdAt', 't'],
          ['updatedAt', 'updatedAt', 't'],
          ['lastOrderIp', 'lastOrderIp', 'v'],
          ['lastOrderAt', 'lastOrderAt', 'T'],
        ],
      );
      const withItems: Row = {
        ...order,
        items,
        customer,
        payments: payments.get(input.orderId) ?? [],
      };

      let shaped: Row = order;
      if (input.include === 'status') {
        shaped = {
          ...order,
          status: await this.statusRowTx(tx, tenantId, input.toStatusId),
          customer: await this.customerSelectTx(
            tx,
            tenantId,
            order.customerId as string | null,
            [
              ['id', 'id', 'v'],
              ['name', 'name', 'v'],
            ],
          ),
          payments: payments.get(input.orderId) ?? [],
        };
      } else if (input.include === 'proof') {
        shaped = {
          ...order,
          status: await this.statusRowTx(tx, tenantId, input.toStatusId),
          payments: payments.get(input.orderId) ?? [],
        };
      }
      return { order: shaped, transitionId, withItems };
    });
  }
}
