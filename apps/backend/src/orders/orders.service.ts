import { tenantCompound } from '../tenancy/tenant-context';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  ConflictException,
  Logger,
  Optional,
  ServiceUnavailableException,
  Inject,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { dhakaDateParts } from '../common/utils/dhaka-time';
import { TrackingCaptureService } from '../tracking/tracking-capture.service';
import { TrackingSettingsService } from '../tracking/tracking-settings.service';
import { TrackingContextService } from '../tracking/tracking-context.service';
import { StoredIdentifiers, synthesizeFbc } from '../tracking/context-merge';
import { CustomersService } from '../customers/customers.service';
import { CustomerAddressService } from '../customers/customer-address.service';
import { SalesChannelService } from '../sales-channel/sales-channel.service';
import { OrdersEventService } from './orders-event.service';
import { withTimelineSources } from './timeline-source';
import {
  latestTransitionId,
  setTransitionActorContext,
  transitionActorTypeFor,
} from './order-status-transition.writer';
import { recognitionPatchFromTimeline } from './recognition-dates';
import { resolveEffectivePaymentSettings } from '../payments/payment-settings';
import {
  findConfiguredGateway,
  requireConfiguredGateway,
  resolvePaymentAccountId,
} from '../payments/payment-account';
import { buildOrderSearchFilter } from './order-search';
import { orderSnapshotCustomer } from './order-recipient';
import { deriveOrderDue, type DuePayment } from '../common/finance/order-due';
import {
  receivedReturnValue,
  RECEIVED_RETURN_STATUSES,
} from '../common/finance/return-impact';
import { buildOrderAttributionSnapshot } from './order-attribution-snapshot';
import {
  precomputeOrderCreateTracking,
  type PrecomputedOrderTracking,
} from './order-tracking-precompute';
import {
  guestCheckoutFieldError,
  guestPaymentError,
} from './guest-checkout-validation';
import { StockService } from '../stock/stock.service';
import { StockRouterService } from '../stock/stock-router.service';
import { CostingLotService } from '../stock/costing-lot.service';
import { CancelReturnStockService } from '../stock/cancel-return-stock.service';
import { CustomizationService } from '../customization/customization.service';
import {
  CustomizationSnapshot,
  hasCustomization,
} from '../customization/customization.types';
import { OrderStockDeductService } from '../stock/order-stock-deduct.service';
import { CouponsService } from '../coupons/coupons.service';
import { DiscountsService } from '../discounts/discounts.service';
import {
  CreateOrderDto,
  UpdateOrderStatusDto,
  UpdateOrderDto,
  UpdateOrderItemDto,
  CustomerInfoDto,
} from './dto/order.dto';
import {
  PaymentStatus,
  PaymentOptionType,
  Prisma,
  ManagedStockMovementType,
  MovementDirection,
  ReferenceEntity,
  OrderSource,
} from '@prisma/client';
import { ManagedStockLedgerService } from '../inventory/managed-stock-ledger.service';
import { buildTrackingUrl } from '../courier-manager/courier-webhook.service';
import { normalizePhone } from '../common/utils/phone-utils';
import { resolveDivision } from '../delivery-areas/data/district-division';
import { resolveActionSource } from '../tracking/meta-action-source';
import { resolveWebAttribution } from './web-attribution';
import { resolveChannels } from './channels/channel-resolver';
import { newSalesChannelModelEnabled } from './channels/channel-flags';
import { BlockedEntriesService } from '../blocked-entries/blocked-entries.service';
import { SecurityService } from '../security/security.service';
import {
  CentralAuthClient,
  mapOrgRoleToUserRole,
} from '../auth/central-auth.client';
import { OrderEditLockService } from './order-edit-lock.service';
import { ReferralsService } from '../referrals/referrals.service';
import { MarketingAttributionService } from '../marketing/marketing-attribution.service';
import { CommissionsService } from '../commissions/commissions.service';
import { TrackingEligibilityGate } from '../tracking/tracking-eligibility-gate';
import { CacheService } from '../cache/cache.service';
import { OrderStaffPerformanceService } from './order-staff-performance.service';
import { CommissionEngineService } from '../commissions/commission-engine.service';
import { CodMismatchService } from '../cod-mismatch/cod-mismatch.service';
import { PaymentJournalService } from '../accounting/payment-journal.service';
import {
  DispatchCancelService,
  type DispatchCancelPlan,
} from '../dispatch-cancel/dispatch-cancel.service';
import {
  courierLabel,
  evaluateDispatchCancelEligibility,
  isPanelCancelPending,
} from '../dispatch-cancel/dispatch-cancel-eligibility';
import {
  assertNoCustomizedLines,
  assertNoManualLines,
  assertNoDuplicateReturn,
  assertReturnEligible,
  generateReturnDisplayId,
  orderItemsSnapshotForClient,
  restoreStockForReturnTx,
} from '../returns/return-guard';
// Value import: Nest needs the runtime token for DI. Acyclic: StoresModule
// imports only PrismaModule + Cache/Entitlements/ExternalStores +
// BlockedEntries/Customers — it never imports the orders module (ingest
// resolves OrdersService lazily via ModuleRef).
import { StoreOrderPushService } from '../stores/orders/store-order-push.service';
import { OrderSmsService } from '../order-sms/order-sms.service';
import { FeatureFlagsService } from '@ecomate/feature-flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { DATABASE_SERVICE } from '../database/database.module';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import {
  OrdersDrizzleRepository,
  selectOrdersHarder,
  selectOrdersWrites,
  type OrderListPlan,
} from './orders-drizzle.repository';
import {
  OrdersCreateDrizzleRepository,
  selectOrdersCreate,
  type OrdersCreatePostCreateLeaf,
} from './orders-create-drizzle.repository';
import type { TrackingCaptureInput } from '../tracking/tracking-capture-drizzle.repository';
import {
  CancelReturnStockDrizzleRepository,
  selectCancelReturnStock,
} from '../stock/cancel-return-stock-drizzle.repository';

// Order-status transition rules live in one place — the runtime gate and the
// seed share the same map (see order-transitions.ts for the Partial rule).
// Re-exported so existing internal references and tests keep working.
import {
  ORDER_TRANSITIONS,
  ITEM_EDIT_BLOCKED_STATUSES,
  CUSTOMIZATION_EDIT_LOCKED_STATUSES,
} from './order-transitions';
export { ORDER_TRANSITIONS };

/**
 * Task 5 (Fix 9, owner-locked Rule 15): the staff-partial button lives on
 * Shipping AND Partial orders only. Every other status 400s (the menu mirrors
 * this with a disabled reason; the backend enforces it).
 *
 * COHERENT BY DESIGN (review MED status-sets): this flow endpoint allows
 * {Shipping, Partial} while the unified guard (RETURN_ELIGIBLE_STATUSES in
 * returns/return-guard.ts) allows {Shipping, Partial, Delivered}. Delivered
 * partials go via the unified dialog only (POST /returns PARTIAL) — the flow
 * endpoint auto-moves Shipping→Partial / marks instant-delivery, which must
 * never run on an already-Delivered order.
 */
export const STAFF_PARTIAL_ALLOWED_STATUSES: readonly string[] = [
  'Shipping',
  'Partial',
];

/**
 * Order status name → lifecycle custom tracking event. Only genuinely
 * transitioned-into statuses emit; every other status (Hold, Packed,
 * Shipping, Payment *, Partial, Return Pending, Damaged, ...) emits nothing.
 * Meta-only routing is enforced at the adapter boundary, not here.
 */
const ORDER_STATUS_LIFECYCLE_EVENT = {
  Confirmed: { stage: 'confirmed', eventType: 'OrderConfirmed' },
  Cancelled: { stage: 'cancelled', eventType: 'OrderCancelled' },
  Delivered: { stage: 'delivered', eventType: 'OrderDelivered' },
  Returned: { stage: 'returned', eventType: 'OrderReturned' },
} as const;

/**
 * Actors that represent automated processes (courier webhooks, sync jobs)
 * rather than a logged-in staff member. They must never:
 *  - take ownership of an order (auto-assignment),
 *  - mark an order as 'Returned' (manual-confirmation-only, restores stock).
 */
const AUTOMATED_ACTORS = new Set(['system', 'reconcile', 'webhook', 'auto']);

function isAutomatedActor(actor?: string | null): boolean {
  return !actor || AUTOMATED_ACTORS.has(actor);
}

/**
 * First-mutation ownership: an order may be auto-assigned to the acting staff
 * member ONLY while it is currently unassigned. Once a first assignment exists,
 * it is preserved forever — later manual edits, status changes, webhooks and
 * reconciliation must never overwrite it. Explicit reassignment happens only
 * through bulkAssign / the dedicated assign endpoint.
 */
function shouldAutoAssign(
  actor: string | undefined | null,
  currentAssignedToId: string | null | undefined,
): boolean {
  return !isAutomatedActor(actor) && !currentAssignedToId;
}

/**
 * Analytics cost-capture mapping (P2, §3.2). A provided fulfillment cost is
 * staff-entered ⇒ source defaults to 'manual' (actual); an explicit
 * 'courier_default' is honoured (estimated). Absent input maps to NULL/NULL
 * — never zero-filled, so "not recorded" stays distinguishable. Single home
 * for the defaulting rule used by both create() and updateOrder().
 */
export function resolveShippingCostFields(dto: {
  shippingCost?: number | null;
  shippingCostSource?: string | null;
}): {
  shippingCost: number | null;
  shippingCostSource: string | null;
} {
  if (dto.shippingCost === undefined || dto.shippingCost === null) {
    return { shippingCost: null, shippingCostSource: null };
  }
  return {
    shippingCost: dto.shippingCost,
    shippingCostSource: dto.shippingCostSource ?? 'manual',
  };
}

/**
 * P6 order-ingestion internal options (§8.5.2, BR-13/BR-16).
 *
 * ONE optional fifth parameter on `create()`. Inert by default: when absent
 * (every controller passes only dto/ip/user/userAgent — NO controller may pass
 * `internal`), behaviour is byte-identical to before. Only five behaviours
 * diverge, all gated on `internal.ingest === 'external_store'`:
 *  - initial-status lookup replaced by `initialStatusName` when provided;
 *  - `idempotencyKey` pass-through ('store:{storeId}:order:{externalId}');
 *  - `allowStockShortfall`: a stock-availability failure becomes a warning +
 *    STOCK_SHORTFALL flag + issue instead of a throw (BR-16);
 *  - blocked-check bypass: the three storefront blocking checks are skipped
 *    entirely and evaluated read-only for flagging only (BR-13/§8.5.1).
 *    There is no blockedPolicy/reject switch anywhere (BR-13 absolute).
 *  - `externalPaymentStatus`: the store-reported payment state
 *    (Shopify `financial_status` via normalizeOrder) sets the order's
 *    `paymentStatus` (Shopify fix bundle, 2026-11-25 — Boss decision: a
 *    store-reported Paid flips it to PAID). Null/absent keeps the default.
 */
export interface OrderCreateInternal {
  ingest?: 'external_store';
  /** Staff-initiated internal creates (e.g. Unified Inbox catalog
   *  order) skip guest checkout field/payment config validation. */
  skipGuestCheckoutValidation?: boolean;
  storeId?: string;
  externalOrderId?: string;
  initialStatusName?: string;
  idempotencyKey?: string;
  allowStockShortfall?: boolean;
  skipPurchaseTracking?: boolean;
  storeMetadata?: Record<string, unknown>;
  /**
   * P6 §8.5: unresolved SKUs are created product-less (productId/variantId
   * null, dto price kept) and raised as UNMATCHED_SKU issues with a one-click
   * map action — the order is never lost. Only the ingest worker sets this.
   */
  allowProductlessItems?: boolean;
  /**
   * The external store's own shipping charge, set ONLY by the ingest
   * worker (Woo `shipping_lines[]` totals, summed). Null = the payload
   * carried no shipping information at all — the tenant-derived charge is
   * kept. 0 is a real value: the store charged no shipping (Boss decision
   * 2026-11-25: Woo's shipping wins when present; no Woo shipping line
   * means ৳0 — never invent a charge the store's customer didn't agree
   * to). This rides the internal contract, NOT `dto.shippingCharge` —
   * the 2026-10-25 security rule ignores that for non-staff creates.
   */
  externalShipping?: number | null;
  /**
   * The store-reported payment state, set ONLY by the ingest worker
   * (Shopify `financial_status` mapped by normalizeOrder). Null = the
   * payload carried no financial-status signal (WooCommerce has no such
   * field) — create() then keeps the default PAYMENT_PENDING, so the Woo
   * COD behaviour is unchanged. A COD order is Unpaid in Shopify by
   * design and maps to PAYMENT_PENDING, never to UNPAID here (UNPAID is
   * the EcoMate-side COD marker, set from `dto.paymentOptionType` only).
   */
  externalPaymentStatus?: PaymentStatus | null;
  /**
   * Packet32-B: tx-composable post-create leaf, run inside
   * the orders.create Drizzle tx before COMMIT (ingest
   * mapping/bridge-extras/attribution). Requires the
   * 'orders.create' closure — create() throws if a leaf is
   * supplied but the Drizzle path is not selected, never
   * silently drops it. Internal-only, like every field here.
   */
  postCreateLeaf?: OrdersCreatePostCreateLeaf;
}

/** Ingest flags with operational meaning only — never blocking (BR-15). */
export const INGEST_FLAG_BLOCKED_PHONE = 'BLOCKED_PHONE';
export const INGEST_FLAG_BLOCKED_IP = 'BLOCKED_IP';
export const INGEST_FLAG_SUSPENDED_CUSTOMER = 'SUSPENDED_CUSTOMER';
export const INGEST_FLAG_STOCK_SHORTFALL = 'STOCK_SHORTFALL';
export const INGEST_FLAG_UNMATCHED_SKU = 'UNMATCHED_SKU';

/** Public display-only tracking item — exported for controller type inference. */
export interface PublicDisplayItem {
  id: string;
  quantity: number;
  price: number;
  product: { name: string; slug: string; images: string[] } | null;
}

/** One public timeline step — status, when it happened, and the customer-facing note. */
export interface PublicTimelineEntry {
  status: string;
  timestamp: string;
  note?: string;
}

/**
 * Public display-only tracking order — no PII.
 *
 * timeline/shipment/shippingAddress are included because the storefront
 * tracking page renders them; without them that page silently showed an empty
 * rail and a permanent "No shipping address available". They are limited to
 * what a status timeline needs: performedBy (a staff email) is never exposed,
 * entries marked `visibility: 'private'` are dropped, and the address is
 * city/district only — no street address and no phone.
 */
export interface PublicDisplayOrder {
  id: string;
  displayId: string;
  createdAt: Date;
  status: { name: string; color?: string } | null;
  items: PublicDisplayItem[];
  total: number;
  trackingUrl: string | null;
  timeline: PublicTimelineEntry[];
  shipment: { courier: string | null; trackingCode: string | null } | null;
  shippingAddress: { city: string | null; district: string | null } | null;
}

/** Guest token-based tracking — minimally richer but still no staff/payment/internal fields. */
export interface PublicTokenOrder extends PublicDisplayOrder {
  customer: { name: string } | null;
  shippingAddress: { city: string; zone: string; district: string } | null;
  timeline: Array<{ status: string; timestamp: string }>;
}

/** Typed Prisma select for public display lookup — fetches no PII. */
const PUBLIC_DISPLAY_SELECT = {
  id: true,
  displayId: true,
  createdAt: true,
  total: true,
  timeline: true,
  // shippingAddress is a scalar String column, not a relation, so it cannot
  // take a nested select. The column is selected whole and only city/district
  // are ever read out of it by toPublicDisplayDto — the street address and
  // phone it also contains never leave the service. This endpoint is reachable
  // by anyone who knows the order number.
  shippingAddress: true,
  courierService: true,
  courierTrackingCode: true,
  courierConsignmentId: true,
  dispatches: {
    orderBy: { createdAt: 'desc' },
    take: 1,
    select: { trackingUrl: true },
  },
  status: { select: { name: true, color: true } },
  items: {
    select: {
      id: true,
      quantity: true,
      price: true,
      isManual: true,
      manualName: true,
      product: { select: { name: true, slug: true, images: true } },
    },
  },
} satisfies Prisma.OrderSelect;

/** Typed Prisma select for public token lookup. */
const PUBLIC_TOKEN_SELECT = {
  id: true,
  displayId: true,
  createdAt: true,
  total: true,
  shippingAddress: true,
  timeline: true,
  courierService: true,
  courierTrackingCode: true,
  courierConsignmentId: true,
  dispatches: {
    orderBy: { createdAt: 'desc' },
    take: 1,
    select: { trackingUrl: true },
  },
  status: { select: { name: true, color: true } },
  customer: { select: { name: true } },
  items: {
    select: {
      id: true,
      quantity: true,
      price: true,
      comboId: true,
      productId: true,
      isManual: true,
      manualName: true,
      product: {
        select: {
          name: true,
          slug: true,
          images: true,
          category: { select: { name: true } },
        },
      },
      combo: { select: { id: true, name: true } },
    },
  },
} satisfies Prisma.OrderSelect;

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly trackingCapture: TrackingCaptureService,
    private readonly trackingSettings: TrackingSettingsService,
    private readonly trackingContext: TrackingContextService,
    private readonly customersService: CustomersService,
    private readonly customerAddressService: CustomerAddressService,
    private readonly salesChannelService: SalesChannelService,
    private readonly events: OrdersEventService,
    private readonly stockService: StockService,
    private readonly stockRouter: StockRouterService,
    private readonly blockedEntries: BlockedEntriesService,
    private readonly security: SecurityService,
    private readonly couponsService: CouponsService,
    private readonly managedStockLedger: ManagedStockLedgerService,
    private readonly costingLotService: CostingLotService,
    private readonly cancelReturnStock: CancelReturnStockService,
    private readonly customizationService: CustomizationService,
    private readonly orderStockDeduct: OrderStockDeductService,
    private readonly editLock: OrderEditLockService,
    private readonly commissionsService: CommissionsService,
    private readonly eligibilityGate: TrackingEligibilityGate,
    @Optional()
    private readonly marketingAttribution?: MarketingAttributionService,
    @Optional()
    private readonly cache?: CacheService,
    @Optional()
    private readonly staffPerformance?: OrderStaffPerformanceService,
    // Commission Engine v2. Optional so existing unit tests that build
    // OrdersService without it keep working; production always wires it.
    @Optional()
    private readonly commissionEngine?: CommissionEngineService,
    // Shared COD alert recompute (Feature A). Optional for the same reason.
    @Optional()
    private readonly codMismatch?: CodMismatchService,
    // Cancel a DISPATCHED order with the dispatch (owner directive
    // 2026-10-21). Optional for the same reason (unit tests build
    // OrdersService without it) — production always wires it: OrdersModule
    // imports DispatchCancelModule, so the dispatch cancel gate is never
    // skipped there.
    @Optional()
    private readonly dispatchCancel?: DispatchCancelService,
    // Phase 2 — auto-journal for payments recorded on an order (staff-collected
    // advance, order edit, order-level payment verification). Optional for the
    // same reason: unwired (unit tests) simply posts nothing.
    @Optional()
    private readonly paymentJournal?: PaymentJournalService,
    // D19 — automatic campaign discounts. Optional for the same reason
    // (unit tests build OrdersService without it) — production always wires
    // it: OrdersModule imports DiscountsModule, so the hook below never
    // skips there. Unwired callers simply apply no automatic discount.
    @Optional()
    private readonly discountsService?: DiscountsService,
    // P7 §8.6: post-commit status-push notification for mapped store orders.
    // @Optional so unit specs constructing OrdersService manually keep
    // working; every call is guarded and non-propagating (R-2).
    @Optional()
    private readonly storeOrderPush?: StoreOrderPushService,
    // Identity collapse (2026-12-07): staff roles live in central org
    // membership, so getStaff() resolves them here. @Optional so unit
    // specs that build OrdersService without it keep working — the
    // staff list fails closed without the client.
    @Optional()
    private readonly centralAuth?: CentralAuthClient,
    // Referral auto-issuance hook. @Optional so unit specs constructing
    // OrdersService manually keep working; production always wires it
    // (OrdersModule imports ReferralsModule). The hook no-ops unless the
    // tenant holds storefront_referral, the program is enabled, and the
    // event matches the tenant's rewardTrigger setting.
    @Optional()
    private readonly referralsService?: ReferralsService,
    // Transactional order SMS (confirm/status). @Optional so unit specs
    // constructing OrdersService manually keep working; production always
    // wires it (OrdersModule imports OrderSmsModule). The hook itself is
    // opt-in per tenant, feature-gated, and never throws into this path.
    @Optional()
    private readonly orderSms?: OrderSmsService,
    // Packaging entitlement for guest checkout payment selection
    // (gateway_manual / gateway_cod / per-provider API). Global module
    // in production; optional for unit constructions.
    @Optional()
    private readonly featureFlags?: FeatureFlagsService,
    // Drizzle read path (packet10). @Optional, appended after
    // the existing params, so existing tests and any boot
    // without those modules keep working on the Prisma path
    // (fail-to-Prisma). OrdersModule imports both; construction
    // never connects (lazy pool), so flag-off boot is unchanged.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional() @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new OrdersDrizzleRepository(database)
      : undefined;
    this.drizzleCreate = database
      ? new OrdersCreateDrizzleRepository(database)
      : undefined;
    this.drizzleCancelReturn = database
      ? new CancelReturnStockDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzleReads?: OrdersDrizzleRepository;
  private readonly drizzleCreate?: OrdersCreateDrizzleRepository;
  private readonly drizzleCancelReturn?: CancelReturnStockDrizzleRepository;

  /**
   * Dual-path read selection (packet10, products pattern):
   * the closure-flag system is the only enable path —
   * 'orders.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_ORDERS_READS (+ optional tenant cohort),
   * gated by the DRIZZLE_DATABASE_ENABLED master switch.
   * Anything else — flags unwired, default off, master off,
   * cohort mismatch — is the Prisma path. Rollback is
   * flipping the closure flag off.
   *
   * Scope is the safe pure-read slice ONLY: findAll,
   * findMyOrders, findMyOrderById, bulkOrders,
   * getRemainingFulfillment, getStaff's profile read and
   * the public phone/displayId/viewToken lookups (staff-
   * performance reads select in their own service under the
   * same closure). findOne detail, every write and every
   * read inside a write closure stay on Prisma even with
   * the closure enabled. See orders-drizzle.repository.ts.
   *
   * The cohort check uses the tenant from request context
   * when one is present (cohort configured + no tenant =
   * off); requireTenantId() runs only once Drizzle is
   * selected, so the Prisma path never gains a tenant-
   * context requirement it did not have. Enabled but no
   * DatabaseService wired throws — silently serving Prisma
   * would mask it, and a Drizzle error likewise surfaces.
   *
   * NOTE: 'orders.reads' is NOT in the shipped closure
   * registry yet (checked packet10: 38 closures, no orders
   * entry — the orders.reads/orders.writes names exist only
   * as a hypothetical in closure-flags.service.spec.ts).
   * The registry entry + env companions land in the packet10
   * integration packet (not touched here; the cast below
   * goes away then); defaults off until then.
   */
  private drizzleRead(): {
    repository: OrdersDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('orders.reads' as ClosureKey, tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "orders.reads" is enabled but DatabaseService ' +
          'is not wired into OrdersModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Packet19-E 'orders.writes' (flag OFF; registry + env
   * proposed at integration): addNote, bulkAssign,
   * rotateViewToken, backfillViewTokens, trash/restore
   * goods-left branch only. Money/stock/status-transition
   * closures stay Prisma-pinned (repository header census).
   */
  private drizzleWrite() {
    return selectOrdersWrites(this.flags, this.drizzleReads);
  }

  /**
   * Packet23-B harder writes (granular keys, flag OFF;
   * registry/env proposed at integration): 'orders.update'
   * + 'orders.status-transition'. Stock/exactly-once legs
   * stay Prisma-pinned per-slice (repository census).
   */
  private drizzleHarder(key: 'orders.update' | 'orders.status-transition') {
    return selectOrdersHarder(this.flags, this.drizzleReads, key);
  }

  /**
   * Packet26-D 'orders.create' owning closure (flag OFF;
   * registry requires discounts.evaluate + tracking.capture).
   * Selection at the $transaction boundary only — pre/post-tx
   * logic stays shared; flag OFF is the Prisma tx byte-identical.
   */
  private drizzleCreateSelection() {
    return selectOrdersCreate(this.flags, this.drizzleCreate);
  }

  /**
   * Packet28-A 'orders.cancel-return-stock' owning closure
   * (flag OFF): trash pre-dispatch whole tx only here;
   * dispatch-cancel + reconciliation heal select the same
   * key in their services. Other cancel/return callers stay
   * Prisma-pinned (repository header census).
   */
  private drizzleCancelReturnSelection() {
    return selectCancelReturnStock(this.flags, this.drizzleCancelReturn);
  }

  /**
   * Fire-and-forget transactional order SMS for one status transition.
   * Callers invoke this only for genuine transitions (updateStatus,
   * bulkStatusChange, cancelByCustomer); OrderSmsService decides from
   * the tenant's template settings whether anything is sent.
   */
  private notifyOrderSms(input: {
    orderId: string;
    fromStatus: string | null;
    toStatus: string;
    transitionId?: string | null;
  }): void {
    if (!this.orderSms) return;
    void this.orderSms.enqueueForTransition(input).catch((err) => {
      this.logger.warn(
        `Order SMS hook failed for order ${input.orderId}: ${err?.message ?? err}`,
      );
    });
  }

  /**
   * Phase 2 — the single journal hook for every order-payment write path in
   * this service. Called AFTER the mutation's transaction commits, exactly like
   * the COD settlement posts after finalizing.
   *
   * A paid row gets its receipt posted; a row that is no longer PAID gets a
   * compensating entry for whatever it had posted before. Both calls are
   * idempotent and guarded inside PaymentJournalService — in particular a COD
   * receipt posts NOTHING there (the courier settlement posts that leg), and a
   * row with no journal simply reports `nothing_to_reverse`.
   */
  private async postJournalForOrderPayments(orderId: string): Promise<void> {
    if (!this.paymentJournal) return;
    const payments = await this.prisma.payment.findMany({
      where: { orderId },
      select: { id: true, status: true },
    });
    for (const payment of payments) {
      if (payment.status === PaymentStatus.PAID) {
        await this.paymentJournal.tryPostOrderPayment(payment.id);
      } else {
        await this.paymentJournal.tryReverseOrderPayment(
          payment.id,
          `payment is ${payment.status}`,
        );
      }
    }
  }

  /**
   * Business analytics freshness (P2 §6): cached analytics responses are
   * keyed `analytics:*` with short TTLs; mutating an order / payment / refund
   * drops them eagerly. No-op when no cache is wired (unit tests). Resilient —
   * a cache failure must never break the order mutation.
   */
  private async invalidateAnalytics(): Promise<void> {
    try {
      await this.cache?.invalidateByPrefix('analytics:');
    } catch (err) {
      this.logger.warn(`Analytics cache invalidation failed: ${err}`);
    }
  }

  /**
   * Post-dispatch COD alert refresh (Feature A). Resilient — mirrors
   * invalidateAnalytics: an alert failure must never break the mutation.
   * No-op when the order has no dispatch (recompute skips NULL amounts).
   */
  private async refreshCodAlert(orderId: string): Promise<void> {
    try {
      await this.codMismatch?.recompute(orderId);
    } catch (err) {
      this.logger.warn(
        `COD alert recompute failed for order ${orderId}: ${err}`,
      );
    }
  }

  /**
   * P7 §8.6 status-push notification — post-commit, never propagates, never
   * blocks. No provider call happens here (R-2): the push service only
   * enqueues (and only for orders with a StoreOrderMapping in a pushable
   * status). Correctness comes from the worker's re-reads, not from here.
   */
  private notifyStoreOrderPush(orderId: string): void {
    try {
      void this.storeOrderPush
        ?.notifyOrderStatusChanged(orderId)
        .catch(() => undefined);
    } catch {
      // never propagate into the mutation path
    }
  }

  /**
   * Referral auto-issuance — post-commit, resilient, never breaks the
   * order mutation. Called with 'placed' from create() and 'delivered'
   * from every Delivered path (updateStatus, bulkStatusChange, and the
   * dispatch sync direct-write via this public entry). ReferralsService
   * decides: feature flag, program enabled, configured rewardTrigger
   * (default delivered — COD-safe), pending lead by ordering phone,
   * minimum order; issuance itself is transactional + idempotent, so
   * status re-entry or duplicate signals mint no second coupon.
   */
  async maybeConvertReferralForOrder(
    orderId: string,
    event: 'placed' | 'delivered',
  ): Promise<void> {
    if (!this.referralsService) return;
    try {
      const order = await this.prisma.order.findFirst({
        where: { id: orderId },
        select: {
          guestPhone: true,
          customerPhone: true,
          total: true,
          customer: { select: { phone: true } },
        },
      });
      const phone =
        order?.guestPhone || order?.customerPhone || order?.customer?.phone;
      if (!order || !phone) return;
      await this.referralsService.convertForOrder(
        phone,
        orderId,
        Math.round(Number(order.total) * 100),
        event,
      );
    } catch (err) {
      this.logger.error(
        `Referral conversion hook failed for order ${orderId} (${event}):`,
        err,
      );
    }
  }

  /**
   * Apply a stock operation for ONE line, routing through the same
   * StockRouterService the order lifecycle uses.
   *
   * Public because other order-domain services (Exchange) must reserve and
   * release stock with identical semantics — re-deriving the router decision
   * in a second place is exactly how the two paths drift apart.
   */
  async applyStockForLine(
    opType: 'reserve' | 'release' | 'deduct' | 'add',
    productId: string | null | undefined,
    variantId: string | null | undefined,
    quantity: number,
    reference: string,
    tx: Prisma.TransactionClient,
    options?: {
      comboId?: string;
      comboSelection?: any;
      warehouseId?: string;
      orderId?: string;
      orderItemId?: string;
      performedBy?: string;
      ledgerType?: string;
    },
  ) {
    return this.resolveAndApplyStock(
      opType,
      productId,
      variantId,
      quantity,
      reference,
      tx,
      options,
    );
  }

  /**
   * Packet28-B: pure StockRouter decision for SQL InTx reserve/verify
   * leaves (exchange.create / checkout-leads.convert owning closures
   * bind this exactly as orders.create binds it, packet26-D).
   */
  resolveStockDecision(
    availabilityMode: string | null | undefined,
    opType: string,
    imEnabled: boolean,
    syncManagedStock?: boolean,
  ) {
    return this.stockRouter.resolve(
      availabilityMode,
      opType,
      imEnabled,
      syncManagedStock,
    );
  }

  /**
   * Physical availability for one product+variant, SUMMED across bin rows
   * per warehouse (reservePhysicalAllocated allocates across bins, so every
   * availability check must aggregate the same way). Shared by the allocate
   * branch below, both combo reserve sites and verifyStockForOrder — the
   * pre-#154 pinned single-warehouse/single-row checks read split stock as
   * "Available: 0" and blocked (or silently skipped) lines that were in
   * stock somewhere.
   */
  // Packet26-C: SQL InTx twin physicalAvailabilityByWarehouseInTx
  // (stock/stock-read-drizzle.ts, orders.create leg 23 leaf, no
  // key, no live caller, flag OFF = this Prisma form).
  private async physicalAvailabilityByWarehouse(
    tx: Prisma.TransactionClient,
    productId: string,
    variantId?: string | null,
  ): Promise<{
    rowCount: number;
    totalAvailable: number;
    byWarehouse: Map<string, number>;
  }> {
    // One grouped aggregate instead of loading every bin row of the
    // product across all warehouses to sum in JS (Round 4). Same sums,
    // same rowCount (via _count), same first-seen warehouse order is
    // not guaranteed by GROUP BY — choosePhysicalWarehouse only relies
    // on preferred-first, then any warehouse that covers the quantity;
    // ties between covering warehouses were previously bin-row order,
    // which was never a documented preference.
    const groups = await tx.physicalInventory.groupBy({
      by: ['warehouseId'],
      where: { productId, variantId: variantId || null },
      _sum: { quantity: true, reservedQuantity: true },
      _count: { _all: true },
    });
    const byWarehouse = new Map<string, number>();
    let rowCount = 0;
    for (const g of groups) {
      byWarehouse.set(
        g.warehouseId,
        (g._sum.quantity ?? 0) - (g._sum.reservedQuantity ?? 0),
      );
      rowCount += g._count._all;
    }
    return {
      rowCount,
      totalAvailable: [...byWarehouse.values()].reduce((sum, n) => sum + n, 0),
      byWarehouse,
    };
  }

  /**
   * Pick the warehouse an allocation draws from: candidates in preference
   * order (the pinned/product warehouse first, then the rest in first-seen
   * order); the first whose SUMMED availability covers the full quantity
   * wins. Returns null when no single warehouse can satisfy the line.
   */
  private choosePhysicalWarehouse(
    byWarehouse: Map<string, number>,
    preferredWarehouseId: string | null | undefined,
    quantity: number,
  ): string | null {
    const candidates = [...byWarehouse.keys()].sort((a, b) =>
      a === preferredWarehouseId ? -1 : b === preferredWarehouseId ? 1 : 0,
    );
    return (
      candidates.find((w) => (byWarehouse.get(w) ?? 0) >= quantity) ?? null
    );
  }

  private async resolveAndApplyStock(
    opType: 'reserve' | 'release' | 'deduct' | 'add',
    productId: string | null | undefined,
    variantId: string | null | undefined,
    quantity: number,
    reference: string,
    tx: Prisma.TransactionClient,
    options?: {
      comboId?: string;
      comboSelection?: any;
      warehouseId?: string;
      orderId?: string;
      orderItemId?: string;
      performedBy?: string;
      ledgerType?: string;
    },
  ) {
    if (!productId) return;
    const product = await tx.product.findFirst({
      where: { id: productId },
      select: {
        availabilityMode: true,
        warehouseId: true,
        syncManagedStock: true,
      },
    });
    const imEnabled = await this.stockRouter.isInventoryManagementEnabled(tx);
    const decision = this.stockRouter.resolve(
      product?.availabilityMode,
      opType,
      imEnabled,
      product?.syncManagedStock ?? undefined,
    );
    let wh = options?.warehouseId || product?.warehouseId;
    if (!wh && decision.pi !== 'skip') {
      const firstStock = await tx.physicalInventory.findFirst({
        where: {
          productId,
          variantId: variantId || null,
        },
        select: { warehouseId: true },
      });
      if (firstStock) wh = firstStock.warehouseId;
    }

    if (decision.ms !== 'skip') {
      const shouldApplyMs =
        !decision.msConditionalOnSync || product?.syncManagedStock;
      if (shouldApplyMs) {
        await this.stockService.operate(decision.ms as any, {
          productId,
          variantId: variantId || undefined,
          comboId: options?.comboId,
          comboSelection: options?.comboSelection,
          quantity,
          reference,
          performedBy: options?.performedBy,
          tx,
          ledgerType: options?.ledgerType,
        });

        if (options?.orderItemId) {
          if (decision.ms === 'reserve') {
            await tx.orderItem.update({
              where: { id: options.orderItemId },
              data: { managedStockReserved: true },
            });
          } else if (decision.ms === 'release' || decision.ms === 'deduct') {
            await tx.orderItem.update({
              where: { id: options.orderItemId },
              data: { managedStockReserved: false },
            });
          } else if (decision.ms === 'add') {
            await tx.orderItem.update({
              where: { id: options.orderItemId },
              data: {
                managedStockReserved: false,
                managedStockDeducted: false,
              },
            });
          }
        }
      }
    }

    if (decision.pi === 'add' && wh) {
      await this.stockService.addPhysical({
        productId,
        variantId: variantId || undefined,
        comboId: options?.comboId,
        comboSelection: options?.comboSelection,
        quantity,
        reference,
        performedBy: options?.performedBy,
        warehouseId: wh,
        tx,
        ledgerType: options?.ledgerType,
      });
    }

    // ── Physical reservation: allocate (reserve at order creation/revision) ──
    if (
      decision.pi === 'allocate' &&
      opType === 'reserve' &&
      options?.orderId &&
      options?.orderItemId
    ) {
      let cycle = await tx.orderStockCycle.findFirst({
        where: { orderId: options.orderId, status: 'ACTIVE' },
      });
      if (!cycle) {
        cycle = await tx.orderStockCycle.create({
          data: { orderId: options.orderId, status: 'ACTIVE' },
        });
      }

      const alreadyReserved =
        await this.stockService.hasExistingPhysicalReservation(
          options.orderId,
          options.orderItemId,
          undefined,
          cycle.id,
          tx,
        );
      if (!alreadyReserved) {
        // Candidate warehouses, most-preferred first: the caller's/product's
        // warehouse, then every other warehouse holding a row for this
        // product+variant. Availability is SUMMED across all bin rows at a
        // warehouse — reservePhysicalAllocated allocates across bins, so the
        // check must aggregate the same way. Previously only the single
        // pinned warehouse and a single row were consulted, so stock sitting
        // in another warehouse (or split across bins) read as "Available: 0"
        // and blocked orders/exchanges for products that were in stock.
        const availability = await this.physicalAvailabilityByWarehouse(
          tx,
          productId,
          variantId,
        );
        if (availability.rowCount === 0) {
          // Zero physical records ANYWHERE for an IM-managed allocation is
          // a hard failure — the router sent us here because physical stock
          // is this line's selling layer, so silently reserving nothing
          // would sell stock that does not exist. (Previously this threw
          // only when a warehouse happened to be pinned/resolvable and
          // silently skipped otherwise.)
          throw new BadRequestException(
            `Insufficient physical stock. No physical inventory record found.`,
          );
        }
        const chosen = this.choosePhysicalWarehouse(
          availability.byWarehouse,
          wh,
          quantity,
        );
        if (!chosen) {
          throw new BadRequestException(
            `Insufficient physical stock. Available: ${availability.totalAvailable}, needed: ${quantity}.`,
          );
        }
        wh = chosen;
        await this.stockService.reservePhysicalAllocated({
          orderId: options.orderId,
          cycleId: cycle.id,
          orderItemId: options.orderItemId,
          productId: productId,
          variantId: variantId ?? undefined,
          warehouseId: wh,
          quantity,
          tx,
        });
      }
    }

    // ── Physical reservation: release (cancel/edit) ──
    if (
      decision.pi === 'release' &&
      opType === 'release' &&
      options?.orderId &&
      options?.orderItemId
    ) {
      const cycle = await tx.orderStockCycle.findFirst({
        where: { orderId: options.orderId, status: 'ACTIVE' },
      });
      if (cycle) {
        await this.stockService.releasePhysicalAllocated({
          orderId: options.orderId,
          cycleId: cycle.id,
          orderItemId: options.orderItemId,
          tx,
        });
      }
    }

    // ── Physical reservation: fulfill (deduct at dispatch/other) ──
    if (
      decision.pi === 'fulfill' &&
      opType === 'deduct' &&
      options?.orderId &&
      options?.orderItemId
    ) {
      const cycle = await tx.orderStockCycle.findFirst({
        where: { orderId: options.orderId, status: 'ACTIVE' },
      });
      if (cycle) {
        await this.stockService.fulfillPhysicalReservation({
          orderId: options.orderId,
          cycleId: cycle.id,
          orderItemId: options.orderItemId,
          quantity,
          reference,
          performedBy: options?.performedBy,
          tx,
        });
      }
    }
  }

  private parseTimeline(timeline: unknown): any[] {
    return Array.isArray(timeline) ? timeline : [];
  }

  private transformOrder(order: any) {
    if (!order) return order;
    const sa = order.shippingAddress;
    const normalizedAddress =
      sa && typeof sa === 'object'
        ? {
            ...sa,
            address: sa.address || sa.addressLine || '',
            city: sa.city || sa.thana || '',
            zone: sa.zone || sa.district || '',
          }
        : sa;
    // Normalize the edit-lock payload: treat expired locks as absent so the UI
    // never shows a stale holder, and expose holder name without extra queries.
    const rawLock = order.editLock as
      | {
          orderId: string;
          userId: string;
          acquiredAt: Date;
          heartbeatAt: Date;
          expiresAt: Date;
          user?: { firstName: string | null; lastName: string | null } | null;
        }
      | null
      | undefined;
    const editLock =
      rawLock && rawLock.expiresAt && rawLock.expiresAt > new Date()
        ? {
            orderId: rawLock.orderId,
            userId: rawLock.userId,
            userName: rawLock.user
              ? `${rawLock.user.firstName ?? ''} ${rawLock.user.lastName ?? ''}`.trim() ||
                null
              : null,
            acquiredAt: rawLock.acquiredAt,
            expiresAt: rawLock.expiresAt,
          }
        : null;
    // Expose each dispatch's tracking link — prefer the courier-provided URL,
    // fall back to a link built from the dispatch's own identifiers.
    const dispatches = Array.isArray(order.dispatches)
      ? order.dispatches.map((d: any) => ({
          ...d,
          trackingUrl:
            d.trackingUrl ||
            buildTrackingUrl(d.courier, d.trackingCode, d.consignmentId),
          // MANUAL fallback (Steadfast): the panel cancellation stays pending
          // until staff confirm it — the admin shows the marker + one-click
          // confirm on this dispatch.
          panelCancelPending: isPanelCancelPending(d),
          // Cancel-a-dispatched-order eligibility (owner directive,
          // 2026-10-21): the admin's cancel dialog explains the outcome
          // BEFORE the staff confirms. The list view selects a slim dispatch
          // shape (no status) — those rows carry no flag.
          ...(d?.status
            ? {
                cancelEligibility: (() => {
                  const evaluation = evaluateDispatchCancelEligibility({
                    courier: d.courier,
                    status: d.status,
                    pickedUpAt: d.pickedUpAt ?? null,
                    handedOverAt: d.handedOverAt ?? null,
                    deliveredAt: d.deliveredAt ?? null,
                    courierStatus: d.courierStatus ?? null,
                    courierStatusAt: d.courierStatusAt ?? null,
                  });
                  return {
                    eligible: evaluation.eligible,
                    reason: evaluation.reason,
                    needsCourierPanel: evaluation.needsCourierPanel,
                    manualPanelCancel: evaluation.manualPanelCancel,
                    warning: evaluation.warning,
                    courierLabel: courierLabel(d.courier),
                    collectedAt: evaluation.collectedAt,
                  };
                })(),
              }
            : {}),
        }))
      : order.dispatches;
    const transformed: any = {
      ...order,
      dispatches,
      editLock,
      // Badge flags for the order list (from the _count include in findAll —
      // absent on shapes that don't request it, e.g. public/my-orders).
      ...(((order as any)._count
        ? {
            activeReturnCount: (order as any)._count.returns ?? 0,
            hasActiveReturn: ((order as any)._count.returns ?? 0) > 0,
            activeExchangeCount: (order as any)._count.exchanges ?? 0,
            hasActiveExchange: ((order as any)._count.exchanges ?? 0) > 0,
          }
        : {}) as any),
      // D-A: `customer` is built FROM the order snapshot so the UI keeps
      // working while the source flips to snapshot. The linked
      // CustomerProfile is never read here.
      customer: orderSnapshotCustomer(order),
      shippingAddress: normalizedAddress,
      timeline: Array.isArray(order.timeline) ? order.timeline : [],
      trackingUrl:
        dispatches?.[0]?.trackingUrl ||
        buildTrackingUrl(
          order.courierService,
          order.courierTrackingCode,
          order.courierConsignmentId,
        ),
    };

    // Derived due (D1): received returns lower the collectable without ever
    // rewriting the order total. Only computed when the caller fetched the
    // received-return summary (order detail), so list rows keep their shape.
    if (Array.isArray((order as any).returns)) {
      const returnsValue = receivedReturnValue({
        returns: (order as any).returns,
        orderItems: Array.isArray(order.items) ? order.items : [],
      });
      transformed.receivedReturnValue = returnsValue;
      transformed.due = deriveOrderDue({
        total: Number(order.total),
        payments: (Array.isArray(order.payments)
          ? order.payments
          : []) as DuePayment[],
        receivedReturnValue: returnsValue,
        cancelled: order.status?.name === 'Cancelled',
        paymentStatus: (order as any).paymentStatus ?? null,
      }).due;
    }
    return transformed;
  }

  /**
   * Mint ORD-YYMMDD-NNNN from the ORD family of OrderCounter (one sequence
   * per (date, family) — dashboard-counts audit 2026-11-13 §1c/§6 P1.4).
   *
   * MUST run inside the caller's transaction (see create()): the upsert
   * then shares the order's fate — a validation failure or rollback inside
   * the create transaction rolls the counter increment back too, so failed
   * creates never burn numbers. Minting in its own committed transaction
   * (the old generateDisplayId) burned one number per failed attempt.
   */
  private async generateDisplayIdInTx(
    tx: Prisma.TransactionClient,
  ): Promise<string> {
    const { year, month, day } = dhakaDateParts();
    const yy = String(year).slice(2);
    const mm = String(month).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    const dateStr = `${yy}${mm}${dd}`;
    const prefix = `ORD-${dateStr}`;

    const counter = await tx.orderCounter.upsert({
      where: {
        tenantId_date_family: tenantCompound({ date: dateStr, family: 'ORD' }),
      },
      create: { date: dateStr, family: 'ORD', seq: 1 },
      update: { seq: { increment: 1 } },
    });
    return `${prefix}-${String(counter.seq).padStart(4, '0')}`;
  }

  recalculate(
    items: { price: number; quantity: number; addonAmount?: number | null }[],
    shipping: number,
    discount: number,
    discountType = 'flat',
  ) {
    // addonAmount (customization line total, owner Q14) folds into the
    // subtotal, so percentage discounts, due and totals all include it.
    const subtotal = items.reduce(
      (s, i) => s + i.price * i.quantity + Number(i.addonAmount ?? 0),
      0,
    );
    const effectiveDiscount =
      discountType === 'percentage' ? subtotal * (discount / 100) : discount;
    return {
      subtotal,
      total: Math.max(0, subtotal + shipping - effectiveDiscount),
    };
  }

  /**
   * Refuse a line-item mutation once the order has left the stage where its
   * stock reservation still describes reality. Shared by updateOrder,
   * addItem and removeItem — all three re-reserve stock, so gating only
   * updateOrder would leave two ways around the rule.
   *
   * 409 (not 400): the request is well-formed and the order exists, it is the
   * order's current state that forbids it — the same shape the edit-lock uses.
   */
  private assertItemsEditable(statusName: string | undefined): void {
    if (!statusName || !ITEM_EDIT_BLOCKED_STATUSES.has(statusName)) return;
    throw new ConflictException({
      statusCode: 409,
      code: 'ORDER_ITEMS_LOCKED',
      statusName,
      message:
        `Items of a "${statusName}" order can no longer be changed — the goods have already left the warehouse. ` +
        `Use the order status or return workflow instead.`,
    });
  }

  /**
   * Customization changes lock at Packed (owner Q19) — earlier than item
   * edits in general. Only an actual CHANGE of a line's customization
   * content reaches this gate; untouched round-trips and quantity-only
   * edits keep the general item-edit rules.
   */
  private assertCustomizationEditable(statusName: string | undefined): void {
    if (!statusName || !CUSTOMIZATION_EDIT_LOCKED_STATUSES.has(statusName))
      return;
    throw new ConflictException({
      statusCode: 409,
      code: 'ORDER_CUSTOMIZATION_LOCKED',
      statusName,
      message:
        `Customization of a "${statusName}" order can no longer be changed — ` +
        `it stays editable only until the order is Packed.`,
    });
  }

  async findAll(query: {
    page?: number;
    perPage?: number;
    search?: string;
    statusId?: string;
    paymentStatus?: string;
    courier?: string;
    assignedToId?: string;
    dateFrom?: string;
    dateTo?: string;
    sort?: string;
    order?: string;
    includeTrashed?: boolean;
    /**
     * Trash view (dashboard-counts round §Scope 3): when true, return ONLY
     * trashed orders. Honored together with `includeTrashed=true`
     * (`GET /orders?includeTrashed=true&trashedOnly=true`); it also wins
     * on its own so a trashed-only request can never silently fall back
     * to the live list. Same pagination/response shape as the normal list.
     */
    trashedOnly?: boolean;
    kind?: 'SALE' | 'RETURN' | 'EXCHANGE';
    /** Exchange scope filter — only honored with kind=EXCHANGE. */
    type?: string;
    // P6 additive channel filters (§10) + P8 canonical columns (§9).
    // storeId filters the P6 provenance column (real). salesChannelType /
    // showroomId / marketingChannel predicate the REAL canonical columns
    // when newSalesChannelModelEnabled() is on, else the P6 preview
    // approximations (identical reads with the flag off).
    storeId?: string;
    salesChannelType?: string;
    showroomId?: string;
    marketingChannel?: string;
  }) {
    // 1000-row pages are a first-class use case (daily volume in the
    // thousands) — but an unbounded `take` with the full list include
    // (items + payments + shipment + locks + dispatches) turns one page into
    // a catalogue dump that hangs both the API and the table.
    const rawPage = query.page || 1;
    const page =
      Number.isFinite(rawPage) && rawPage > 0 ? Math.floor(rawPage) : 1;
    const rawPerPage = query.perPage || 10;
    const perPage =
      Number.isFinite(rawPerPage) && rawPerPage > 0
        ? Math.min(Math.floor(rawPerPage), 1000)
        : 10;
    const where: any = {};
    if (query.trashedOnly) where.trashedAt = { not: null };
    else if (!query.includeTrashed) where.trashedAt = null;
    // RTN return orders are excluded from the sales list unless explicitly
    // requested — they are operations records, not sales. Task 7: the unified
    // Returns menu owns return visibility, so a kind-less list shows SALE +
    // EXCHANGE only (exchange orders keep their Exchange badge in the list).
    if (query.kind) {
      where.kind = query.kind;
    } else {
      where.kind = { not: 'RETURN' };
    }
    // Exchange scope filter (Exchanges list): server-side Full/Partial.
    // Only meaningful with kind=EXCHANGE — anything else is rejected so a
    // stray `type` can never silently filter the wrong list. Pre-column
    // rows have exchangeScope NULL and never match FULL/PARTIAL.
    if (query.type !== undefined) {
      if (query.kind !== 'EXCHANGE') {
        throw new BadRequestException(
          "The 'type' filter only applies with kind=EXCHANGE.",
        );
      }
      if (query.type !== 'FULL' && query.type !== 'PARTIAL') {
        throw new BadRequestException(
          `Invalid exchange type filter: ${query.type}. Use FULL or PARTIAL.`,
        );
      }
      where.exchangeScope = query.type;
    }
    if (query.search) {
      // Order number · customer/guest name · product SKU · phone (exact once
      // the input is a complete number, digits-only while it is not).
      const searchFilter = buildOrderSearchFilter(query.search);
      if (searchFilter) where.OR = searchFilter.OR;
    }
    if (query.statusId) where.statusId = query.statusId;
    if (query.paymentStatus) where.paymentStatus = query.paymentStatus;
    if (query.courier) where.courierService = query.courier;
    // P6 provenance filter: exact match on the ingesting store (null =
    // native-only via storeId=null? No — absent means all; pass the string
    // 'native' to select storeId IS NULL).
    if (query.storeId === 'native') where.storeId = null;
    else if (query.storeId) where.storeId = query.storeId;
    // P8 §9.3 dual-read: with the canonical model enabled the channel
    // filters predicate the REAL canonical columns (backfilled + dual-
    // written). With the flag off the P6 preview approximations apply
    // unchanged, so reads are identical to before P8. (SaaS: no backfill
    // exists — the no-backfill contract means pre-P8 rows have NULL
    // canonical columns and never match a canonical filter; the flag
    // ships OFF, so the approximations are the live behaviour.)
    if (newSalesChannelModelEnabled()) {
      if (
        query.salesChannelType === 'ONLINE' ||
        query.salesChannelType === 'OFFLINE'
      ) {
        where.salesChannelType = query.salesChannelType;
      }
      if (query.showroomId) where.showroomId = query.showroomId;
      if (query.marketingChannel)
        where.marketingChannel = query.marketingChannel;
    } else {
      // P8-preview approximations (documented; canonical columns land in P8):
      // ONLINE ≡ legacy WEBSITE today (§9.2); platform attribution lives in
      // sourcePlatform today. showroomId has no predicate yet (P8).
      if (query.salesChannelType === 'ONLINE') where.salesChannel = 'WEBSITE';
      else if (query.salesChannelType === 'OFFLINE')
        where.salesChannel = { not: 'WEBSITE' };
      if (query.marketingChannel) where.sourcePlatform = query.marketingChannel;
    }
    if (query.assignedToId === 'unassigned') where.assignedToId = null;
    else if (query.assignedToId) where.assignedToId = query.assignedToId;
    if (query.dateFrom || query.dateTo) {
      where.createdAt = {};
      if (query.dateFrom) where.createdAt.gte = new Date(query.dateFrom);
      if (query.dateTo) where.createdAt.lte = new Date(query.dateTo);
    }
    const statsWhere = { ...where };
    delete statsWhere.statusId;

    const drizzle = this.drizzleRead();
    // Packet40-B shadow dual-read (orders.reads): plan built once
    // (pure) so the detached Drizzle compare uses identical inputs;
    // raw {data,total,statusCounts} compared, transform shared.
    // Order create/status/cancel money-stock closures never
    // dual-execute. Prisma live truth; OFF = direct Prisma.
    const plan: OrderListPlan = {
      trashed: query.trashedOnly
        ? 'only'
        : query.includeTrashed
          ? 'all'
          : 'live',
      kind: query.kind,
      exchangeScope: query.type,
      search: query.search,
      statusId: query.statusId,
      paymentStatus: query.paymentStatus,
      courier: query.courier,
      storeNative: query.storeId === 'native',
      storeId:
        query.storeId && query.storeId !== 'native'
          ? query.storeId
          : undefined,
      assignedUnassigned: query.assignedToId === 'unassigned',
      assignedToId:
        query.assignedToId && query.assignedToId !== 'unassigned'
          ? query.assignedToId
          : undefined,
      dateFrom: query.dateFrom ? new Date(query.dateFrom) : undefined,
      dateTo: query.dateTo ? new Date(query.dateTo) : undefined,
    };
    if (newSalesChannelModelEnabled()) {
      if (
        query.salesChannelType === 'ONLINE' ||
        query.salesChannelType === 'OFFLINE'
      ) {
        plan.salesChannelType = query.salesChannelType;
      }
      plan.showroomId = query.showroomId;
      plan.marketingChannel = query.marketingChannel;
    } else {
      if (query.salesChannelType === 'ONLINE') plan.salesChannel = 'WEBSITE';
      else if (query.salesChannelType === 'OFFLINE') {
        plan.salesChannelNot = 'WEBSITE';
      }
      plan.sourcePlatform = query.marketingChannel;
    }
    // Sort allowlist: an unknown field/direction falls back to the
    // default instead of reaching Prisma/Drizzle as a raw key (500).
    const ORDER_SORT_FIELDS = [
      'createdAt',
      'updatedAt',
      'total',
      'subtotal',
      'displayId',
      'id',
    ];
    const sortField =
      query.sort && ORDER_SORT_FIELDS.includes(query.sort)
        ? query.sort
        : 'createdAt';
    const sortOrder = query.order === 'asc' ? 'asc' : 'desc';
    const drizzleRead = (
      repository: OrdersDrizzleRepository,
      tenantId: string,
    ) =>
      repository.findAll(tenantId, plan, page, perPage, sortField, sortOrder);
    const prismaRead = async () => {
    const [data, total, stats] = await Promise.all([
      this.prisma.order.findMany({
        where,
        skip: (page - 1) * perPage,
        take: perPage,
        orderBy: { [sortField]: sortOrder },
        include: {
          customer: {
            select: {
              id: true,
              name: true,
              email: true,
              phone: true,
            },
          },
          status: true,
          items: {
            include: {
              product: { select: { id: true, name: true, images: true } },
            },
          },
          payments: true,
          shipment: true,
          // P8: canonical showroom (additive; null when no showroom sale).
          showroom: { select: { id: true, name: true } },
          assignee: { select: { id: true, firstName: true, lastName: true } },
          // Task 7: Exchanges list needs the original-order link without a
          // second query; RTN rows keep their returnOf link for the badge.
          exchangeOfOrder: { select: { id: true, displayId: true } },
          returnOfOrder: { select: { id: true, displayId: true } },
          // One LEFT JOIN for every list row — no per-order lock queries.
          editLock: {
            include: { user: { select: { firstName: true, lastName: true } } },
          },
          // Latest dispatch only — supplies the (correct) tracking link on list rows.
          dispatches: { orderBy: { createdAt: 'desc' }, take: 1 },
          // Badge flags (Return ×N / Exchange) come from the list response
          // itself — one filtered COUNT per relation, never per-row fetches.
          _count: {
            select: {
              returns: { where: { status: { not: 'CLOSED' } } },
              exchanges: { where: { trashedAt: null } },
            },
          },
        },
      }),
      this.prisma.order.count({ where }),
      this.prisma.order.groupBy({
        by: ['statusId'],
        where: statsWhere,
        _count: true,
      }),
    ]);

    const statusCounts = stats.reduce(
      (acc, curr) => {
        acc[curr.statusId] = curr._count;
        return acc;
      },
      {} as Record<string, number>,
    );
    return { data, total, statusCounts };
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const result = drizzle
      ? await drizzleRead(drizzle.repository, drizzle.tenantId)
      : await (shadowReadOrNull(
          this.shadow,
          'orders.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => drizzleRead(repo, tenantId) : null,
        ) ?? prismaRead());
    return {
      data: result.data.map((o: any) => this.transformOrder(o)),
      meta: {
        total: result.total,
        page,
        perPage,
        totalPages: Math.ceil(result.total / perPage),
        statusCounts: result.statusCounts,
      },
    };
  }

  // Identity collapse: scoped on the explicit CustomerProfile link
  // (guard-stamped `request.user.customerProfileId`), NOT on userId —
  // the central id is not a tenant profile id, and the profile id is
  // not the customer id. No profile → empty list (never leak another
  // tenant's orders, and never match on the wrong id).
  async findMyOrders(
    customerProfileId: string | undefined,
    query: { page?: number; perPage?: number; status?: string },
  ) {
    const rawPage = query.page || 1;
    const page =
      Number.isFinite(rawPage) && rawPage > 0 ? Math.floor(rawPage) : 1;
    const rawPerPage = query.perPage || 10;
    const perPage =
      Number.isFinite(rawPerPage) && rawPerPage > 0
        ? Math.min(Math.floor(rawPerPage), 1000)
        : 10;
    if (!customerProfileId) {
      return {
        data: [],
        meta: { total: 0, page, perPage, totalPages: 0 },
      };
    }
    const where: any = {
      customerId: customerProfileId,
      trashedAt: null,
      kind: 'SALE',
    };
    if (query.status) {
      where.status = { name: { equals: query.status, mode: 'insensitive' } };
    }
    const drizzle = this.drizzleRead();
    if (drizzle) {
      const result = await drizzle.repository.findMyOrders(
        drizzle.tenantId,
        customerProfileId,
        page,
        perPage,
        query.status,
      );
      return {
        data: result.data.map((o: any) => this.transformOrder(o)),
        meta: {
          total: result.total,
          page,
          perPage,
          totalPages: Math.ceil(result.total / perPage),
        },
      };
    }
    const [data, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        skip: (page - 1) * perPage,
        take: perPage,
        orderBy: { createdAt: 'desc' },
        include: {
          status: true,
          items: {
            include: {
              product: {
                select: { id: true, name: true, images: true, slug: true },
              },
            },
          },
          payments: true,
          dispatches: { orderBy: { createdAt: 'desc' }, take: 1 },
        },
      }),
      this.prisma.order.count({ where }),
    ]);
    return {
      data: data.map((o: any) => this.transformOrder(o)),
      meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
    };
  }

  async findMyOrderById(customerProfileId: string | undefined, id: string) {
    if (!customerProfileId) {
      throw new NotFoundException('Order not found');
    }
    const drizzle = this.drizzleRead();
    if (drizzle) {
      const order = await drizzle.repository.findMyOrderById(
        drizzle.tenantId,
        customerProfileId,
        id,
      );
      if (!order || order.trashedAt)
        throw new NotFoundException('Order not found');
      return this.transformOrder(order);
    }
    const prismaRead = () => this.prisma.order.findFirst({
      where: { id, customerId: customerProfileId, kind: 'SALE' },
      include: {
        status: true,
        shipment: true,
        items: {
          include: {
            product: {
              select: { id: true, name: true, images: true, slug: true },
            },
          },
        },
        payments: {
          include: {
            verifier: { select: { id: true, firstName: true, lastName: true } },
          },
        },
        dispatchLogs: { orderBy: { createdAt: 'desc' } },
        dispatches: { orderBy: { createdAt: 'desc' } },
      },
    });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const order = await (shadowReadOrNull(
      this.shadow,
      'orders.reads',
      tenantId,
      prismaRead,
      repo && tenantId
        ? () => repo.findMyOrderById(tenantId, customerProfileId, id)
        : null,
    ) ?? prismaRead());
    if (!order || order.trashedAt)
      throw new NotFoundException('Order not found');
    return this.transformOrder(order);
  }

  async findOne(
    id: string,
    opts: { token?: string; userId?: string; role?: string } = {},
  ) {
    // Shared detail include — the UUID lookup and the displayId fallback
    // below must fetch the same shape; keep them on this one object so the
    // two paths can never drift apart.
    const include = {
      customer: {
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
        },
      },
      status: true,
      shipment: true,
      // P8: canonical showroom (additive; null when no showroom sale).
      showroom: { select: { id: true, name: true } },
      assignee: { select: { id: true, firstName: true, lastName: true } },
      items: {
        include: {
          product: {
            select: {
              id: true,
              name: true,
              sku: true,
              images: true,
              slug: true,
              customizations: true,
              category: { select: { name: true } },
            },
          },
          combo: { select: { id: true, name: true } },
          variant: {
            include: {
              product: {
                select: {
                  id: true,
                  variants: {
                    where: { isActive: true },
                    select: {
                      id: true,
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
              attributeValues: {
                include: {
                  attributeValue: {
                    include: {
                      attribute: { select: { name: true } },
                    },
                  },
                },
              },
            },
          },
        },
      },
      payments: {
        include: {
          verifier: { select: { id: true, firstName: true, lastName: true } },
        },
      },
      dispatchLogs: { orderBy: { createdAt: 'desc' } },
      dispatches: { orderBy: { createdAt: 'desc' } },
      // RTN relationship — both directions (original → RTN, RTN → original).
      returnOfOrder: { include: { status: true } },
      returnOrders: { include: { status: true } },
      // Received Return rows: the order-due derivation subtracts their
      // item value (D1 — the order total is never mutated). Summary fetch
      // only; the returns module owns the full lifecycle.
      returns: {
        where: { status: { in: [...RECEIVED_RETURN_STATUSES] as any } },
        select: {
          id: true,
          status: true,
          receivedAt: true,
          items: true,
        },
      },
      // Include edit lock for staff detail view (stripped for customers).
      editLock: {
        include: { user: { select: { firstName: true, lastName: true } } },
      },
      // EXCHANGE children: the original order + its item snapshots ride on
      // the SAME fetch (exchange detail needs old-vs-new). PUBLIC/CUSTOMER
      // responses never see this — stripped below (another customer's data).
      exchangeOfOrder: {
        select: {
          id: true,
          displayId: true,
          kind: true,
          subtotal: true,
          shippingCharge: true,
          discount: true,
          discountType: true,
          total: true,
          status: { select: { id: true, name: true, color: true } },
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
                select: { id: true, sku: true, image: true, images: true },
              },
            },
          },
        },
      },
    } satisfies Prisma.OrderInclude;

    // Packet14: deep detail dual-paths under 'orders.reads'
    // (id + displayId fallback inside the repository, same
    // shape); authorisation/lock/strip/transform below shared.
    const drizzleDetail = this.drizzleRead();
    let order: any = drizzleDetail
      ? await drizzleDetail.repository.findOneDetail(drizzleDetail.tenantId, id)
      : await this.prisma.order.findUnique({
          where: { id },
          include,
        });
    if (!order && !drizzleDetail) {
      // Display-id deep-link (admin detail opened by order number, e.g.
      // /admin/op/orders/ORD-261112-0002): when no row has this UUID,
      // fall back to an exact displayId lookup. displayId is @unique, so
      // this can match at most one row, and the owner/token/role checks
      // below still apply unchanged — a displayId alone grants nothing.
      // This does NOT touch the public routes: findByDisplayId /
      // findByViewToken keep their own "never treats the input as …"
      // rules (see orders.controller.ts).
      order = await this.prisma.order.findFirst({
        where: { displayId: id },
        include,
      });
    }
    if (!order || order.trashedAt)
      throw new NotFoundException('Order not found');
    const ownsOrder = opts.userId && order.customerId === opts.userId;
    const hasValidToken = opts.token && order.viewToken === opts.token;
    const isAdmin =
      opts.role === 'superadmin' ||
      opts.role === 'admin' ||
      opts.role === 'employee';
    if (!ownsOrder && !hasValidToken && !isAdmin) {
      throw new NotFoundException('Order not found');
    }

    // Edit-lock view gate (staff context only): while another staff member
    // holds a live lock the order cannot be opened — the UI offers an explicit
    // override, which is recorded in the timeline. The holder themselves and
    // public/customer token lookups are never blocked.
    if (isAdmin && opts.userId && !hasValidToken && order.editLock) {
      const lock = order.editLock as any;
      const isLive = lock.expiresAt && new Date(lock.expiresAt) > new Date();
      if (isLive && lock.userId !== opts.userId) {
        const holderName =
          [lock.user?.firstName, lock.user?.lastName]
            .filter(Boolean)
            .join(' ') || null;
        throw new ConflictException({
          statusCode: 409,
          code: 'ORDER_LOCKED',
          message: holderName
            ? `This order is currently being edited by ${holderName}. Override the lock to open it.`
            : 'This order is currently being edited by another staff member. Override the lock to open it.',
          lock: {
            orderId: lock.orderId,
            userId: lock.userId,
            userName: holderName,
            acquiredAt: lock.acquiredAt ?? null,
            expiresAt: lock.expiresAt ?? null,
          },
        });
      }
    }
    // SECURITY (2026-10-25, F26): token viewers and owner-customers used
    // to receive the FULL staff transform — payment rows with verifier
    // names, internal dispatch sync logs, the live edit-lock holder, the
    // assignee, and the RAW timeline (private staff notes, performedBy
    // emails). The old comment claiming transformOrder stripped the lock
    // was wrong: it normalizes and KEEPS it. Non-admin viewers now get
    // the same allowlisted shape as the public lookups: internal
    // relations deleted, timeline reduced by toPublicTimeline, and no
    // source attribution (there is no actor left to attribute). What
    // stays is the customer's own order: totals, paymentStatus, items,
    // shipment tracking, customer snapshot — the thank-you page reads
    // exactly those fields.
    // exchangeOfOrder is a cross-order snapshot (another order's customer/items):
    // staff only. Public/customer token viewers never see it.
    if (!isAdmin) {
      delete (order as any).exchangeOfOrder;
      delete (order as any).payments;
      delete (order as any).dispatchLogs;
      delete (order as any).editLock;
      delete (order as any).assignee;
      delete (order as any).returnOfOrder;
      delete (order as any).returnOrders;
    }
    const transformed = this.transformOrder(order);
    if (!isAdmin) {
      transformed.timeline = this.toPublicTimeline(order.timeline);
    } else {
      if (Array.isArray(transformed.timeline)) {
        // Legacy repair (2026-10-31): refund timeline entries written before
        // the actor fix carry performedBy as a `staff:<userId>` tag (the
        // Payment.recordedBy convention) — the admin badge cannot resolve
        // it and prints the raw tag. Resolve the tag to the staff email at
        // read time, the timeline's actual convention.
        transformed.timeline = await this.resolveLegacyTimelineActors(
          transformed.timeline,
        );
        // Timeline source attribution for the admin All/Staff/Courier/System
        // filters — derived at read time (writers never persist a source field).
        transformed.timeline = withTimelineSources(transformed.timeline);
      }
      // Payment recorder names for the ledger card: resolve `staff:<userId>`
      // recordedBy tags to the recorder's name, mirroring PaymentsService's
      // list resolution — otherwise the order page can only print the raw
      // truncated tag ("staff 8dc54b82") instead of who recorded the money.
      if (Array.isArray((transformed as any).payments)) {
        const payments = (transformed as any).payments as any[];
        const staffIds = [
          ...new Set(
            payments
              .map((p) => p?.recordedBy)
              .filter(
                (r): r is string =>
                  typeof r === 'string' && r.startsWith('staff:'),
              )
              .map((r) => r.slice('staff:'.length)),
          ),
        ];
        const userDelegate = (this.prisma as any)?.userProfile;
        const drizzleRecorders = this.drizzleRead();
        if (
          staffIds.length > 0 &&
          (drizzleRecorders || typeof userDelegate?.findMany === 'function')
        ) {
          const recorders = drizzleRecorders
            ? await drizzleRecorders.repository
                .userNamesByIds(drizzleRecorders.tenantId, staffIds)
                .catch(() => [] as any[])
            : await userDelegate
                .findMany({
                  where: { id: { in: staffIds } },
                  select: { id: true, firstName: true, lastName: true },
                })
                .catch(() => [] as any[]);
          const byId = new Map(recorders.map((u: any) => [u.id, u]));
          (transformed as any).payments = payments.map((p) => ({
            ...p,
            recorder:
              typeof p?.recordedBy === 'string' &&
              p.recordedBy.startsWith('staff:')
                ? (byId.get(p.recordedBy.slice('staff:'.length)) ?? null)
                : null,
          }));
        }
      }
      // Live phone-block state for the order's numbers, so the detail page
      // can render Block vs Unblock truthfully (owner report 2026-10-31).
      (transformed as any).phoneBlocks =
        await this.findPhoneBlockStates(transformed);
    }
    return transformed;
  }

  /**
   * Resolve legacy timeline actors to staff emails at read time. Writers
   * historically stored the actor in three shapes: the email itself
   * (current convention), a `staff:<userId>` tag, or a bare userId UUID
   * (edit-lock + several fallback paths). The admin badge can only name
   * the email shape, so tags and bare UUIDs are resolved here; the same
   * resolution is applied to a payment-edit entry's `by` field, including
   * the raw token embedded in its note text.
   */
  private async resolveLegacyTimelineActors(timeline: any[]): Promise<any[]> {
    const UUID_RE =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const idOf = (v: unknown): string | null => {
      if (typeof v !== 'string') return null;
      if (v.startsWith('staff:')) return v.slice('staff:'.length);
      if (UUID_RE.test(v)) return v;
      return null;
    };
    const ids = new Set<string>();
    for (const e of timeline) {
      for (const key of ['performedBy', 'performer', 'by']) {
        const id = idOf((e as any)?.[key]);
        if (id) ids.add(id);
      }
    }
    if (ids.size === 0) return timeline;
    const drizzle = this.drizzleRead();
    const delegate = (this.prisma as any)?.userProfile;
    if (!drizzle && typeof delegate?.findMany !== 'function') return timeline;
    const users = drizzle
      ? await drizzle.repository
          .userEmailsByIds(drizzle.tenantId, [...ids])
          .catch(() => [] as { id: string; email: string }[])
      : await delegate
          .findMany({
            where: { id: { in: [...ids] } },
            select: { id: true, email: true },
          })
          .catch(() => [] as { id: string; email: string }[]);
    if (users.length === 0) return timeline;
    const emailById = new Map(users.map((u) => [u.id, u.email]));
    return timeline.map((e) => {
      if (!e || typeof e !== 'object') return e;
      const out = { ...(e as any) };
      for (const key of ['performedBy', 'performer', 'by']) {
        const v = out[key];
        const id = idOf(v);
        if (id) {
          const email = emailById.get(id);
          if (email) {
            out[key] = email;
            // Payment-edit notes embed the raw actor token ("... by
            // <uuid>.") — swap the token for the resolved email so the
            // visible text names the person too.
            if (typeof out.note === 'string' && out.note.includes(v)) {
              out.note = out.note.split(v).join(email);
            }
          }
        }
      }
      return out;
    });
  }

  /**
   * Live block state (BlockedEntriesService semantics: active, not
   * whitelisted, not expired) for the order's primary + secondary phones.
   */
  private async findPhoneBlockStates(
    order: any,
  ): Promise<{ phone: string; blocked: boolean; blockId: string | null }[]> {
    const primary =
      order?.customerPhone ||
      order?.guestPhone ||
      order?.customer?.phone ||
      order?.customer?.phoneNumber ||
      '';
    const phones = [
      ...new Set(
        [primary, order?.secondaryPhone].filter(
          (p): p is string => typeof p === 'string' && p.trim() !== '',
        ),
      ),
    ];
    return Promise.all(
      phones.map(async (phone) => {
        const hit = await this.blockedEntries
          .findBlockedPhone(phone)
          .catch(() => null);
        return { phone, blocked: !!hit, blockId: hit?.id ?? null };
      }),
    );
  }

  /**
   * Remaining fulfillable quantity per order line.
   *
   * Short fulfillment is a DIFFERENT concept from courier Partial: an order
   * for A × 4 with a dispatch covering A × 2 still has A × 2 fulfillable from
   * the SAME original order — no new customer order, no Partial status. This
   * query makes that deterministic: ordered − Σ(dispatched, non-cancelled).
   */
  async getRemainingFulfillment(orderId: string) {
    const drizzle = this.drizzleRead();
    const order: any = drizzle
      ? await drizzle.repository.remainingFulfillmentOrder(
          drizzle.tenantId,
          orderId,
        )
      : await this.prisma.order.findFirst({
          where: { id: orderId },
          include: { items: true, dispatches: true },
        });
    if (!order || order.trashedAt)
      throw new NotFoundException('Order not found');

    const dispatched = new Map<string, number>();
    for (const d of order.dispatches) {
      if (d.status === 'CANCELLED') continue;
      const mapping = Array.isArray(d.productMapping) ? d.productMapping : [];
      for (const m of mapping) {
        if (!m || typeof m !== 'object') continue;
        const key = String((m as any).productVariantId ?? '');
        if (!key) continue;
        dispatched.set(
          key,
          (dispatched.get(key) ?? 0) + Number((m as any).quantity ?? 0),
        );
      }
    }

    return (
      order.items
        // Manual lines (Workstream C) have no product/variant key a dispatch
        // mapping could ever reference — they are not fulfillable units.
        .filter((item) => !(item as any).isManual)
        .map((item) => {
          const keys = [item.variantId, item.productId].filter(
            Boolean,
          ) as string[];
          const total = keys.reduce(
            (sum, k) => sum + (dispatched.get(k) ?? 0),
            0,
          );
          return {
            orderItemId: item.id,
            productId: item.productId,
            variantId: item.variantId ?? null,
            ordered: item.quantity,
            dispatched: total,
            remaining: Math.max(0, item.quantity - total),
          };
        })
    );
  }

  private async getDefaultOfficeNote(): Promise<string | null> {
    try {
      const s = await this.prisma.systemSetting.findFirst({
        where: { key: 'default_office_note' },
      });
      return s?.value || null;
    } catch {
      return null;
    }
  }

  async create(
    dto: CreateOrderDto,
    clientIp?: string,
    user?: any,
    userAgent?: string,
    internal?: OrderCreateInternal,
  ) {
    const userId = user?.userId;
    const isCustomer = Boolean(user && user.role === 'customer');
    // P6 §8.5.2: the ONLY internal entry point. No controller passes this.
    // `internal` is the FIFTH positional arg (after userAgent) so the
    // native create signature is untouched; the ingest worker passes
    // `undefined` for userAgent.
    const isExternalIngest = internal?.ingest === 'external_store';

    // NOTE: no displayId is minted here. It is minted inside the create
    // transaction below (generateDisplayIdInTx), AFTER every validation
    // that can reject the order — so a failed/double-submitted create never
    // burns a number (dashboard-counts audit §1c/§6 P1.5; POS already
    // idempotency-checks before minting, web/admin now matches by
    // mint-after-validation).
    // P6 §8.5.2: initial-status override for external ingest; the default
    // path (initial flag lookup) is untouched.
    const initialStatus =
      isExternalIngest && internal?.initialStatusName
        ? await this.prisma.orderStatus.findFirst({
            where: { name: internal.initialStatusName },
          })
        : await this.prisma.orderStatus.findFirst({
            where: { isInitial: true },
          });
    if (!initialStatus)
      throw new BadRequestException('No initial order status configured');
    // Born-terminal ingest (e.g. Woo refunded/returned/cancelled →
    // Cancelled, operator-mapped Returned): the order will never walk a
    // transition that releases a reservation, so reserving stock here
    // would leak it forever. Terminal-born orders reserve nothing and
    // raise no stock-shortfall flag. Native creates land on the initial
    // status, so this only fires on the external-ingest path.
    const bornTerminal = ['Cancelled', 'Returned', 'Damaged'].includes(
      initialStatus.name,
    );

    // ── Authenticated identity override ──
    // Only a logged-in customer placing their own storefront order is locked to
    // their own identity. Staff (admin/employee/cashier/...) creating orders on
    // behalf of customers must keep the client-supplied customer/guest data.
    if (userId && isCustomer) {
      dto.customerId = userId;
      dto.guestPhone = undefined;
      dto.guestName = undefined;
    } else if (!userId) {
      // Guest checkout: ignore any client-supplied customerId
      dto.customerId = undefined;
    }

    if (dto.guestPhone) {
      const normalized = normalizePhone(dto.guestPhone);
      if (!normalized) {
        throw new BadRequestException(
          'Invalid Bangladeshi phone number format. Use 01XXXXXXXXX or +8801XXXXXXXXX.',
        );
      }
      dto.guestPhone = normalized;
    }

    // Staff-created orders (admin/employee/cashier acting on behalf of a
    // customer) are exempt from storefront block rules — the restriction is
    // a storefront-ordering concern, not an absolute ban on serving the
    // customer. The exemption is context-bound (an authenticated staff actor
    // creating the order), NOT a role-based bypass of any other rule, and it
    // is never silent: matching blocks are returned on the created order as
    // `warnings` so the operator UI can surface them.
    const warnings: string[] = [];
    const isStaffCreate = !!userId && !isCustomer;

    // Checkout parity (landing bridge / custom website / storefront):
    // non-staff, non-ingest creates must satisfy the tenant's checkout
    // configuration server-side — required fields and enabled payment
    // option/gateway — not only in whichever form rendered them.
    if (
      !isStaffCreate &&
      !isExternalIngest &&
      !internal?.skipGuestCheckoutValidation
    ) {
      const settingRows = await this.prisma.systemSetting.findMany({
        where: {
          key: {
            in: [
              'checkout_district_required',
              'checkout_thana_required',
              'checkout_email_required',
            ],
          },
        },
        select: { key: true, value: true },
      });
      const settingMap = new Map(settingRows.map((r) => [r.key, r.value]));
      const fieldError = guestCheckoutFieldError(
        {
          guestName: dto.guestName,
          guestPhone: dto.guestPhone,
          guestEmail: dto.guestEmail,
          district: dto.district,
          thana: dto.thana,
          shippingAddress:
            dto.shippingAddress && typeof dto.shippingAddress === 'object'
              ? (dto.shippingAddress as Record<string, unknown>)
              : null,
          isCustomer,
        },
        {
          districtRequired:
            settingMap.get('checkout_district_required') === 'true',
          thanaRequired: settingMap.get('checkout_thana_required') === 'true',
          emailRequired: settingMap.get('checkout_email_required') === 'true',
        },
      );
      if (fieldError) throw new BadRequestException(fieldError);

      const [paymentOptions, paymentGateways] = await Promise.all([
        this.prisma.paymentOption.findMany({
          select: { type: true, enabled: true },
        }),
        this.prisma.paymentGateway.findMany({
          select: {
            code: true,
            enabled: true,
            paymentOptionType: true,
            type: true,
            credentials: true,
          },
        }),
      ]);
      const paymentError = guestPaymentError({
        paymentOptionType: dto.paymentOptionType,
        gatewayCode: dto.gatewayCode,
        options: paymentOptions,
        gateways: paymentGateways,
        canUseFeature: this.featureFlags
          ? (feature) => this.featureFlags!.canUse(feature)
          : undefined,
      });
      if (paymentError) throw new BadRequestException(paymentError);
      if (!dto.paymentOptionType) dto.paymentOptionType = 'CASH_ON_DELIVERY';
    }

    // Manual order items are Admin-only (owner decision 7, 2026-11-11):
    // a storefront/guest/customer payload carrying one is refused outright
    // — the storefront never sends them, so this can only be a forged or
    // buggy client. Staff creates validate each line's shape here so a bad
    // line fails before any transaction work begins.
    if (dto.items?.some((i) => i.isManual)) {
      if (!isStaffCreate) {
        throw new BadRequestException(
          'Manual items can only be added by staff.',
        );
      }
      for (const item of dto.items) {
        if (item.isManual) this.assertValidManualItem(item);
      }
    }

    // Optional secondary contact number (staff-entered on manual orders).
    // Normalized like every other phone. An invalid value is refused loudly
    // for staff (they typed it) but ignored for guests (never break a
    // storefront checkout over an optional field the storefront never sends).
    if (dto.secondaryPhone) {
      const normalizedSecondary = normalizePhone(dto.secondaryPhone);
      if (!normalizedSecondary) {
        if (isStaffCreate) {
          throw new BadRequestException(
            'Invalid secondary phone number format. Use 01XXXXXXXXX or +8801XXXXXXXXX.',
          );
        }
        dto.secondaryPhone = undefined;
      } else {
        dto.secondaryPhone = normalizedSecondary;
      }
    }

    // P6 §8.5.1 (BR-13/BR-15): an external order that already exists on the
    // store is ALWAYS ingested. The three storefront blocking checks below
    // are skipped entirely for external ingest — evaluated read-only for
    // flagging only. Flags never block ingestion or any later transition.
    // There is no blockedPolicy / reject mode / configurable override (BR-13).
    // SaaS note: ingest passes no user, so isStaffCreate is false — without
    // the isExternalIngest gates below, the throwing checks would reject
    // the ingest outright. The blocked-number sweep further down is gated
    // the same way (the read-only evaluation here covers the primary
    // number; secondary/linked numbers are a native-storefront concern).
    const ingestFlags: string[] = [];
    const ingestNotes: string[] = [];

    if (isExternalIngest) {
      if (clientIp) {
        const orderBlockIp =
          await this.blockedEntries.findOrderBlockedIp(clientIp);
        if (orderBlockIp) {
          ingestFlags.push(INGEST_FLAG_BLOCKED_IP);
          ingestNotes.push(
            'Ingested with blocked IP (storefront-ordering block is informational for external orders).',
          );
        }
      }
      const ingestBlockedPhone = dto.guestPhone
        ? await this.blockedEntries.findBlockedPhone(dto.guestPhone)
        : null;
      if (ingestBlockedPhone) {
        ingestFlags.push(INGEST_FLAG_BLOCKED_PHONE);
        ingestNotes.push(
          'Ingested with blocked phone number (storefront-ordering block is informational for external orders).',
        );
      }
      if (dto.guestPhone && !dto.customerId) {
        const ingestSuspended = await this.customersService.isPhoneBlocked(
          dto.guestPhone,
        );
        if (ingestSuspended) {
          ingestFlags.push(INGEST_FLAG_SUSPENDED_CUSTOMER);
          ingestNotes.push(
            'Ingested for a suspended customer account (informational for external orders).',
          );
        }
      }
    }

    if (!isExternalIngest && clientIp) {
      const orderBlockIp =
        await this.blockedEntries.findOrderBlockedIp(clientIp);
      if (orderBlockIp) {
        if (!isStaffCreate) {
          throw new BadRequestException(
            'Orders from your IP address are temporarily restricted. Please contact support.',
          );
        }
        warnings.push('This IP address is blocked for storefront ordering.');
      }
    }

    const blockedPhone =
      dto.guestPhone && !isExternalIngest
        ? await this.blockedEntries.findBlockedPhone(dto.guestPhone)
        : null;
    if (blockedPhone) {
      if (!isStaffCreate) {
        throw new BadRequestException(
          'This phone number has been blocked. Please contact support.',
        );
      }
      warnings.push('This phone number is blocked for storefront ordering.');
    }

    // Native storefront path only — external ingest evaluated these
    // read-only above (§8.5.1) and must never throw here (BR-13).
    if (dto.guestPhone && !dto.customerId && !isExternalIngest) {
      const isBlocked = await this.customersService.isPhoneBlocked(
        dto.guestPhone,
      );
      if (isBlocked) {
        if (!isStaffCreate) {
          throw new BadRequestException(
            'This phone number has been blocked. Please contact support.',
          );
        }
        warnings.push(
          'This customer account is suspended; the order was created by staff.',
        );
      }
    }

    if (dto.guestPhone && dto.guestName && !dto.customerId) {
      const customer = await this.customersService.findOrCreateCustomer(
        dto.guestPhone,
        dto.guestName,
        clientIp,
        dto.guestEmail,
      );
      dto.customerId = customer.id;
    }

    // Customer profile linked via dto.customerId (if any). Hoisted so the
    // order-time snapshot below can prefer the CUSTOMER's data. Never the
    // authenticated actor: for staff creates `user` is the staff member and
    // must never leak into customer fields (previously a block-scoped
    // `const user` here shadowed the staff param inside this block, while the
    // snapshot below fell back to the staff identity).
    let linkedCustomer: {
      status?: unknown;
      phoneNumber?: string | null;
      firstName?: string | null;
      lastName?: string | null;
      email?: string | null;
    } | null = null;

    if (dto.customerId) {
      linkedCustomer = await this.prisma.userProfile.findFirst({
        where: { id: dto.customerId },
        select: {
          status: true,
          phoneNumber: true,
          firstName: true,
          lastName: true,
          email: true,
        },
      });
      if (linkedCustomer?.status === 'suspended') {
        // P6 §8.5.1: external ingest never rejects on suspension — flag only.
        if (isExternalIngest) {
          ingestFlags.push(INGEST_FLAG_SUSPENDED_CUSTOMER);
          ingestNotes.push(
            'Ingested for a suspended customer account (informational for external orders).',
          );
        } else {
          throw new BadRequestException(
            'This account has been blocked. Please contact support.',
          );
        }
      }
      // Ensure CustomerProfile exists (order FK now references CustomerProfile).
      //
      // OWNERSHIP: creating an order NEVER overwrites canonical customer
      // identity. The order-time values live in the Order.* snapshot columns
      // (written further down), which is order-owned. Previously this was an
      // `upsert` whose `update` branch wrote `name` unconditionally and
      // phone/email whenever supplied, so a staff order for an existing
      // customer silently renamed and re-phoned the real person.
      //
      // The row is created only when genuinely absent (the FK target must
      // exist); an existing profile is left completely untouched.
      const desiredPhone = dto.guestPhone || linkedCustomer?.phoneNumber;
      const name =
        dto.guestName ||
        (linkedCustomer
          ? `${linkedCustomer.firstName} ${linkedCustomer.lastName}`.trim()
          : 'Customer');
      const email = dto.guestEmail || linkedCustomer?.email || undefined;
      if (desiredPhone) {
        // Phone is a unique key — don't clobber another customer's number.
        let phone: string | undefined = desiredPhone;
        if (dto.guestPhone) {
          const phoneOwner = await this.prisma.customerProfile.findFirst({
            where: { phone: dto.guestPhone, id: { not: dto.customerId } },
            select: { id: true },
          });
          if (phoneOwner) phone = undefined; // conflict → keep existing profile phone
        }
        const existingProfile = await this.prisma.customerProfile.findFirst({
          where: { id: dto.customerId },
          select: { id: true },
        });
        if (!existingProfile) {
          await this.prisma.customerProfile.create({
            data: {
              id: dto.customerId,
              phone: phone || desiredPhone,
              name,
              ...(email ? { email } : {}),
            },
          });
        }
      }
    }

    // Secondary phone: link-or-refuse (staff decision: refuse + warn).
    // A secondary identical to the primary is redundant — drop it. Owned by
    // ANOTHER customer → staff gets a 409; guests silently keep the number
    // off the link table (two strangers are never merged through an order).
    // With no customer and no primary phone, a KNOWN secondary still
    // auto-attaches its owner ("type any linked number → same customer").
    if (dto.secondaryPhone && dto.customerId) {
      const primaryPhone =
        dto.guestPhone || linkedCustomer?.phoneNumber || null;
      if (dto.secondaryPhone === primaryPhone) {
        dto.secondaryPhone = undefined;
      } else {
        try {
          await this.customersService.linkPhones(
            dto.customerId,
            [dto.secondaryPhone],
            'secondary',
          );
        } catch (err) {
          if (err instanceof ConflictException && !isStaffCreate) {
            dto.secondaryPhone = undefined;
          } else {
            throw err;
          }
        }
      }
    } else if (dto.secondaryPhone && !dto.customerId && !dto.guestPhone) {
      const resolved = await this.customersService.resolveCustomerIdByPhones([
        dto.secondaryPhone,
      ]);
      if (resolved.customerId && !resolved.conflicted) {
        dto.customerId = resolved.customerId;
      } else {
        dto.secondaryPhone = undefined;
      }
    }

    // Blocked-number sweep across EVERY number tied to this order/customer —
    // primary, secondary and previously linked — with the identical
    // throw-for-guests / warn-for-staff outcome as the primary checks above.
    // Skipped entirely for external ingest (BR-13): ingest passes no user,
    // so isStaffCreate is false and the sweep would throw; the primary
    // number was already evaluated read-only above.
    if (!isExternalIngest) {
      const sweep = new Set(
        [
          dto.guestPhone,
          dto.secondaryPhone,
          linkedCustomer?.phoneNumber,
        ].filter(Boolean) as string[],
      );
      if (dto.customerId) {
        const linked = await this.customersService
          .getLinkedPhones(dto.customerId)
          .catch(() => []);
        for (const l of linked) sweep.add(l.phone);
      }
      for (const phone of sweep) {
        if (phone === dto.guestPhone) continue; // already checked above
        const hit = await this.blockedEntries.findBlockedPhone(phone);
        if (hit) {
          if (!isStaffCreate) {
            throw new BadRequestException(
              'This phone number has been blocked. Please contact support.',
            );
          }
          warnings.push(
            'This phone number is blocked for storefront ordering.',
          );
          continue;
        }
        const suspended = await this.customersService.isPhoneBlocked(phone);
        if (suspended) {
          if (!isStaffCreate) {
            throw new BadRequestException(
              'This phone number has been blocked. Please contact support.',
            );
          }
          warnings.push(
            'This customer account is suspended; the order was created by staff.',
          );
        }
      }
    }

    // ALWAYS_OUT_OF_STOCK guard: block order creation for these products.
    // P6 BR-16: external ingest with allowStockShortfall never discards the
    // order on a stock-state mismatch — the shortfall is flagged instead.
    const allowStockShortfall =
      isExternalIngest && internal?.allowStockShortfall === true;
    const stockShortfalls: string[] = [];
    const shortfallItems = new Set<object>();
    const noteShortfall = (item: object | null, msg: string) => {
      stockShortfalls.push(msg);
      if (item) shortfallItems.add(item);
    };
    const guardAvailability = (
      item: object,
      opts: {
        name: string;
        availabilityMode?: string | null;
        managedStockQuantity: number | null;
        reservedStock: number | null;
        quantity: number;
      },
    ) => {
      if (!allowStockShortfall) {
        this.assertManagedAvailability(opts);
        return;
      }
      try {
        this.assertManagedAvailability(opts);
      } catch (err) {
        noteShortfall(item, err instanceof Error ? err.message : String(err));
      }
    };
    const itemProductIds = dto.items
      .filter((i) => i.productId)
      .map((i) => i.productId!);
    if (itemProductIds.length > 0) {
      const blockedProducts = await this.prisma.product.findMany({
        where: {
          id: { in: itemProductIds },
          availabilityMode: 'ALWAYS_OUT_OF_STOCK',
        },
        select: { id: true, name: true },
      });
      if (blockedProducts.length > 0) {
        const names = blockedProducts.map((p) => p.name).join(', ');
        if (allowStockShortfall) {
          for (const item of dto.items) {
            if (
              item.productId &&
              blockedProducts.some((p) => p.id === item.productId)
            ) {
              noteShortfall(
                item,
                `Product "${blockedProducts.find((p) => p.id === item.productId)?.name}" is marked always-out-of-stock; order kept with shortfall flag.`,
              );
            }
          }
        } else {
          throw new BadRequestException(
            `Cannot order "${names}" — this product is currently unavailable.`,
          );
        }
      }
    }

    // Courier office note: at CREATE, if user provides a note, merge it with
    // the system default office note (user note + default office note).
    // If no user note is provided, copy the default office note.
    const userNote = dto.officeNotes?.trim();
    const defaultNote = (await this.getDefaultOfficeNote())?.trim();
    let resolvedOfficeNotes: string | null = null;
    if (userNote && defaultNote) {
      resolvedOfficeNotes = userNote.includes(defaultNote)
        ? userNote
        : `${userNote} ${defaultNote}`;
    } else {
      resolvedOfficeNotes = userNote || defaultNote || null;
    }

    // Pre-fetch tracking purchase-mode settings OUTSIDE the transaction so a
    // settings-table failure never rolls back the order. Passed to
    // firePurchaseInstant to avoid a non-transactional read inside the tx.
    // Absent keys default to 'validated' (Confirmed trigger) on BOTH consumers below
    // (firePurchaseInstant and the OrderPlaced gate), so they always agree.
    let preloadedPurchaseSettings: Record<string, string> = {};
    try {
      const purchaseSettings = await this.prisma.systemSetting.findMany({
        where: {
          key: {
            in: [
              'tracking_meta_purchase_mode',
              'tracking_tiktok_purchase_mode',
            ],
          },
        },
      });
      preloadedPurchaseSettings = Object.fromEntries(
        purchaseSettings.map((s: any) => [s.key, s.value]),
      );
    } catch {
      // Best-effort: unreachable settings table → preloaded stays {} → both
      // consumers fall back to 'validated' (Purchase waits for Confirmed).
    }

    // Canonical sales-attribution dimensions, resolved once before the write.
    // Channel may be supplied explicitly (manual order); otherwise it is derived
    // from the legacy evidence by the SAME mapper the backfill uses, so a new
    // order and a historical one can never disagree. An omitted or incompatible
    // source resolves to NULL with a warning — never a rejection.
    const canonical = await this.salesChannelService.resolve(
      {
        channel: dto.channel ?? null,
        channelEntity: dto.channelEntity ?? null,
        sourceSlug: dto.sourceSlug ?? null,
        acquisitionType: dto.acquisitionType ?? null,
      },
      { staffUserId: userId ?? undefined },
    );

    // Attribution warnings are advisory: the sale still completed, so the order
    // is created and the caller is told what was cleared.
    if (canonical.warnings.length > 0) warnings.push(...canonical.warnings);

    // Packet26-B: tracking eligibility/config/ctx precomputed BEFORE
    // the tx and passed into firePurchaseInstant/fireOrderPlacedEvent
    // (packet25-D §4C) so the in-tx capture leg makes no
    // outside-the-tx Prisma reads — prerequisite for the future
    // orders.create whole-tx SQL closure. Eligibility preserves the
    // pinned always-eligible quirk (uncommitted order invisible to
    // the gate); see order-tracking-precompute.ts. BR-24 skipped
    // external orders precompute nothing, as they read nothing before.
    const precomputedTracking =
      isExternalIngest && internal?.skipPurchaseTracking === true
        ? undefined
        : await precomputeOrderCreateTracking(
            {
              buildConfigSnapshot: () =>
                this.trackingSettings.buildConfigSnapshot(),
              getTrackingContext: (ctxId) =>
                this.trackingContext.getByCtxId(ctxId),
            },
            { trackingSessionId: dto.trackingSessionId },
          );

    // Packet26-D: 'orders.create' whole-tx SQL closure (flag OFF
    // default = Prisma tx below, byte-identical). The repository
    // receives copies of every mutable collector/dto item so price
    // mutations and shortfall notes never leak across the seam.
    const drizzleCreate = this.drizzleCreateSelection();
    if (internal?.postCreateLeaf && !drizzleCreate) {
      throw new Error(
        'postCreateLeaf requires the orders.create Drizzle closure; ' +
          'refusing to silently drop post-create legs on the Prisma path',
      );
    }
    const order = drizzleCreate
      ? ((await drizzleCreate.repository.createOrder(drizzleCreate.tenantId, {
          dto: { ...dto, items: dto.items.map((i) => ({ ...i })) },
          initialStatus: { id: initialStatus.id, name: initialStatus.name },
          bornTerminal,
          isStaffCreate,
          isCustomer,
          isExternalIngest,
          userId,
          userEmail: user?.email ?? null,
          orderActor: isCustomer ? user : null,
          linkedCustomer,
          canonical: {
            channel: canonical.channel,
            channelEntity: canonical.channelEntity,
            sourceSlug: canonical.sourceSlug,
            acquisitionType: canonical.acquisitionType,
          },
          resolvedOfficeNotes,
          preloadedPurchaseSettings,
          internal: internal
            ? {
                ...internal,
                externalPaymentStatus:
                  internal.externalPaymentStatus ?? undefined,
              }
            : undefined,
          clientIp,
          userAgent,
          allowStockShortfall,
          stockShortfalls: [...stockShortfalls],
          shortfallItemIndexes: dto.items
            .map((item, index) => (shortfallItems.has(item) ? index : -1))
            .filter((index) => index >= 0),
          ingestFlags: [...ingestFlags],
          ingestNotes: [...ingestNotes],
          deps: {
            postCreateLeaf: internal?.postCreateLeaf,
            evaluateDiscounts: this.discountsService
              ? (tx, tenantId, evalDto, now, opts) =>
                  this.discountsService!.evaluateForCartDrizzle(
                    tx,
                    tenantId,
                    evalDto,
                    now,
                    opts,
                  )
              : undefined,
            assertCustomizationEnabled: () =>
              this.customizationService.assertEnabled(),
            resolveCustomization: (params) =>
              this.customizationService.resolveSelection(params as never),
            resolveStockDecision: (mode, op, imEnabled, sync) =>
              this.stockRouter.resolve(mode, op, imEnabled, sync),
            buildPurchaseCapture: (orderWithItems) =>
              this.purchaseCaptureInput(
                orderWithItems,
                preloadedPurchaseSettings,
                precomputedTracking,
              ),
            buildOrderPlacedCapture: (orderWithItems) =>
              this.orderPlacedCaptureInput(orderWithItems, precomputedTracking),
          },
        })) as any)
      : await this.prisma.$transaction(async (tx) => {
          // Initial-status transition row is written by the DB trigger on
          // order INSERT; stamp who created it (staff / customer / system).
          await setTransitionActorContext(tx, {
            actorUserId: userId ?? null,
            actorType: isCustomer ? 'customer' : transitionActorTypeFor(userId),
            note: isExternalIngest
              ? 'Order ingested from external store'
              : 'Order created',
            source: 'orders.create',
          });
          // Fetch and validate database prices and active statuses
          const productIds = Array.from(
            new Set(
              dto.items.filter((i) => i.productId).map((i) => i.productId!),
            ),
          );
          const products =
            productIds.length > 0
              ? await tx.product.findMany({
                  where: { id: { in: productIds } },
                  select: {
                    id: true,
                    basePrice: true,
                    salePrice: true,
                    isActive: true,
                    availabilityMode: true,
                    name: true,
                    type: true,
                    managedStockQuantity: true,
                    reservedStock: true,
                    customizations: true,
                  },
                })
              : [];
          const productMap = new Map(products.map((p) => [p.id, p]));

          const variantIds = Array.from(
            new Set(
              dto.items.filter((i) => i.variantId).map((i) => i.variantId!),
            ),
          );
          const variants =
            variantIds.length > 0
              ? await tx.productVariant.findMany({
                  where: { id: { in: variantIds } },
                  select: {
                    id: true,
                    price: true,
                    salePrice: true,
                    isActive: true,
                    productId: true,
                    managedStockQuantity: true,
                    reservedStock: true,
                  },
                })
              : [];
          const variantMap = new Map(variants.map((v) => [v.id, v]));

          // A variant-only line item carries no productId, so its parent product was
          // never in the first query and `productMap` came back empty — which made
          // the "Parent product for variant X not found" check reject a perfectly
          // valid order. Resolve those parents now, using the productId the variant
          // rows already carry.
          const missingParentIds = Array.from(
            new Set(
              variants
                .map((v) => v.productId)
                .filter((pid) => pid && !productMap.has(pid)),
            ),
          );
          if (missingParentIds.length > 0) {
            const parents = await tx.product.findMany({
              where: { id: { in: missingParentIds } },
              select: {
                id: true,
                basePrice: true,
                salePrice: true,
                isActive: true,
                availabilityMode: true,
                name: true,
                type: true,
                managedStockQuantity: true,
                reservedStock: true,
                customizations: true,
              },
            });
            for (const p of parents) productMap.set(p.id, p);
          }

          const comboIds = Array.from(
            new Set(dto.items.filter((i) => i.comboId).map((i) => i.comboId!)),
          );
          const combos =
            comboIds.length > 0
              ? await tx.combo.findMany({
                  where: { id: { in: comboIds } },
                  select: {
                    id: true,
                    basePrice: true,
                    salePrice: true,
                    isActive: true,
                    name: true,
                    items: {
                      select: {
                        productId: true,
                        variantId: true,
                        quantity: true,
                        product: {
                          select: {
                            type: true,
                            availabilityMode: true,
                            name: true,
                            managedStockQuantity: true,
                            reservedStock: true,
                          },
                        },
                      },
                    },
                  },
                })
              : [];
          const comboMap = new Map(combos.map((c) => [c.id, c]));

          // Managed availability is asserted against the CUMULATIVE demand per
          // product/variant across the WHOLE payload (direct lines + combo
          // components): asserting each line on its own lets duplicate lines
          // for the same product each pass against the same available pool
          // while their sum oversells it (live-proven on staging 2026-11-03
          // via order Edit Items). No reserves happen during this validation
          // loop, so checking the running total against the snapshot counters
          // is exact.
          const managedDemand = new Map<string, number>();
          const cumulativeManagedQty = (key: string, qty: number): number => {
            const total = (managedDemand.get(key) ?? 0) + qty;
            managedDemand.set(key, total);
            return total;
          };

          for (const item of dto.items) {
            if (item.isManual) {
              // Manual line (Workstream C): skips product/variant/combo lookup
              // AND price resolution entirely — the staff-entered price stands.
              // Shape was validated before the transaction (staff gate above).
              continue;
            }
            if (item.comboId) {
              const combo = comboMap.get(item.comboId);
              if (!combo) {
                throw new BadRequestException(
                  `Combo ${item.comboId} not found`,
                );
              }
              if (!combo.isActive) {
                throw new BadRequestException(
                  `Combo "${combo.name}" is no longer active`,
                );
              }
              item.price = Number(combo.salePrice ?? combo.basePrice);

              for (const sub of combo.items) {
                if (
                  sub.product?.type === 'variable' &&
                  !sub.variantId &&
                  (!item.comboSelection || !item.comboSelection[sub.productId])
                ) {
                  throw new BadRequestException(
                    `Product "${sub.productId}" in combo "${combo.name}" requires a variant selection.`,
                  );
                }
                // Managed-stock availability for each combo component, mirroring
                // feed._availableStock (managedStockQuantity - reservedStock).
                const compVariantId =
                  sub.variantId ||
                  (item.comboSelection as Record<string, string> | null)?.[
                    sub.productId
                  ] ||
                  null;
                const compQty = (sub.quantity ?? 1) * item.quantity;
                if (sub.product?.type === 'variable') {
                  if (!compVariantId) continue;
                  const compVariant = await tx.productVariant.findFirst({
                    where: { id: compVariantId },
                    select: {
                      id: true,
                      managedStockQuantity: true,
                      reservedStock: true,
                    },
                  });
                  guardAvailability(item, {
                    name: sub.product.name ?? sub.productId,
                    availabilityMode: sub.product.availabilityMode,
                    managedStockQuantity:
                      compVariant?.managedStockQuantity ?? 0,
                    reservedStock: compVariant?.reservedStock ?? 0,
                    quantity: cumulativeManagedQty(
                      `v:${compVariantId}`,
                      compQty,
                    ),
                  });
                } else {
                  guardAvailability(item, {
                    name: sub.product?.name ?? sub.productId,
                    availabilityMode: sub.product?.availabilityMode,
                    managedStockQuantity:
                      sub.product?.managedStockQuantity ?? 0,
                    reservedStock: sub.product?.reservedStock ?? 0,
                    quantity: cumulativeManagedQty(
                      `p:${sub.productId}`,
                      compQty,
                    ),
                  });
                }
              }
            } else if (item.variantId) {
              const variant = variantMap.get(item.variantId);
              if (!variant) {
                throw new BadRequestException(
                  `Variant ${item.variantId} not found`,
                );
              }
              if (!variant.isActive) {
                throw new BadRequestException(`Variant is no longer active`);
              }
              // Reject variant-product mismatch
              if (item.productId && item.productId !== variant.productId) {
                throw new BadRequestException(
                  `Variant ${item.variantId} does not belong to product ${item.productId}`,
                );
              }
              const parentProduct = productMap.get(variant.productId);
              if (!parentProduct) {
                throw new BadRequestException(
                  `Parent product for variant ${item.variantId} not found`,
                );
              }
              if (!parentProduct.isActive) {
                throw new BadRequestException(`Product is no longer active`);
              }
              if (parentProduct.availabilityMode === 'ALWAYS_OUT_OF_STOCK') {
                if (allowStockShortfall) {
                  noteShortfall(
                    item,
                    `Product "${parentProduct.name}" is out of stock; order kept with shortfall flag.`,
                  );
                } else {
                  throw new BadRequestException(
                    `Product "${parentProduct.name}" is out of stock and cannot be ordered`,
                  );
                }
              }
              guardAvailability(item, {
                name: parentProduct.name,
                availabilityMode: parentProduct.availabilityMode,
                managedStockQuantity: variant.managedStockQuantity ?? 0,
                reservedStock: variant.reservedStock ?? 0,
                quantity: cumulativeManagedQty(
                  `v:${item.variantId}`,
                  item.quantity,
                ),
              });
              item.price = Number(
                variant.salePrice ??
                  variant.price ??
                  parentProduct.salePrice ??
                  parentProduct.basePrice ??
                  0,
              );
            } else if (item.productId) {
              const product = productMap.get(item.productId);
              if (!product) {
                throw new BadRequestException(
                  `Product ${item.productId} not found`,
                );
              }
              if (!product.isActive) {
                throw new BadRequestException(`Product is no longer active`);
              }
              if (product.availabilityMode === 'ALWAYS_OUT_OF_STOCK') {
                if (allowStockShortfall) {
                  noteShortfall(
                    item,
                    `Product "${product.name}" is out of stock; order kept with shortfall flag.`,
                  );
                } else {
                  throw new BadRequestException(
                    `Product "${product.name}" is out of stock and cannot be ordered`,
                  );
                }
              }
              guardAvailability(item, {
                name: product.name,
                availabilityMode: product.availabilityMode,
                managedStockQuantity: product.managedStockQuantity ?? 0,
                reservedStock: product.reservedStock ?? 0,
                quantity: cumulativeManagedQty(
                  `p:${item.productId}`,
                  item.quantity,
                ),
              });
              item.price = Number(product.salePrice ?? product.basePrice);
            } else if (
              isExternalIngest &&
              internal?.allowProductlessItems &&
              !item.productId &&
              !item.variantId &&
              !item.comboId
            ) {
              // P6 §8.5: unmatched-SKU item — created product-less with the
              // external unit price kept verbatim (BR-17: external prices are
              // never re-derived). The worker raises UNMATCHED_SKU with a
              // one-click map action. Price stays exactly as supplied.
              item.price = Number(item.price ?? 0);
            } else {
              throw new BadRequestException(
                'Each item must have a productId, variantId, or comboId',
              );
            }
          }

          // ── Customization resolution (owner Q14–Q20, 2026-10-23) ──
          // Selections arrive as keys/text only; amounts are resolved HERE
          // against each product's current definition and frozen onto the
          // item. The add-on total folds into the subtotal, so coupon %,
          // free-delivery thresholds, due and courier COD all stay correct
          // with no per-consumer changes (Q14). POS never reaches this
          // service path with selections (Q18: website + admin-manual only).
          const resolvedCustomizations = new Map<
            (typeof dto.items)[number],
            {
              snapshot: CustomizationSnapshot | null;
              addonAmount: number;
              addonCostAmount: number;
            }
          >();
          if (dto.items.some((i) => i.customization)) {
            this.customizationService.assertEnabled();
            for (const item of dto.items) {
              if (!item.customization) continue;
              if (item.comboId) {
                throw new BadRequestException(
                  'Combos do not support customization',
                );
              }
              const ownerProduct = item.variantId
                ? productMap.get(
                    variantMap.get(item.variantId)?.productId ?? '',
                  )
                : productMap.get(item.productId ?? '');
              const resolved = this.customizationService.resolveSelection({
                definition: ownerProduct?.customizations ?? null,
                selection: item.customization,
                quantity: item.quantity,
                productName: ownerProduct?.name ?? item.productId ?? 'product',
              });
              if (resolved.snapshot) {
                resolvedCustomizations.set(item, resolved);
              }
            }
          }

          // ── Derive shipping server-side ──
          const computedSubtotal = dto.items.reduce(
            (s, i) =>
              s +
              i.price * i.quantity +
              (resolvedCustomizations.get(i)?.addonAmount ?? 0),
            0,
          );
          const [
            shippingModeSetting,
            deliveryChargeSetting,
            freeDeliveryMinSetting,
            districtChargesSetting,
          ] = await Promise.all([
            tx.systemSetting
              .findFirst({ where: { key: 'shipping_mode' } })
              .catch(() => null),
            tx.systemSetting.findFirst({ where: { key: 'delivery_charge' } }),
            tx.systemSetting.findFirst({ where: { key: 'free_delivery_min' } }),
            tx.systemSetting.findFirst({ where: { key: 'district_charges' } }),
          ]);

          const shippingMode = shippingModeSetting?.value || 'auto_district';

          let derivedShippingCharge = 0;

          if (shippingMode === 'options') {
            // Options mode: use selected option or auto-fallback to highest amount
            const hasOptions = await tx.shippingOption.findFirst({
              where: { isActive: true },
              select: { id: true },
            });
            if (hasOptions) {
              let optionId = dto.selectedShippingOptionId;
              if (!optionId) {
                const highest = await tx.shippingOption.findFirst({
                  where: { isActive: true },
                  orderBy: { amount: 'desc' },
                  select: { id: true },
                });
                optionId = highest?.id;
              }
              if (!optionId) {
                throw new BadRequestException('A shipping option is required');
              }
              const shippingOption = await tx.shippingOption.findFirst({
                where: { id: optionId },
              });
              if (!shippingOption || !shippingOption.isActive) {
                throw new BadRequestException(
                  'Selected shipping option is not available',
                );
              }
              derivedShippingCharge = Number(shippingOption.amount);
            }
          } else {
            // auto_district/default mode. Rule (mirrors the storefront
            // `resolveDeliveryCharge` helper — both must agree or the admin bill
            // differs from what the customer saw):
            // - district with a zone/map rule → that rule's charge;
            // - no district, or a district with no rule → the MAXIMUM configured
            //   charge (default, zone custom_amounts, district_charges values).
            const defaultCharge = Number(deliveryChargeSetting?.value || 0);

            // Optional-chained: unit-test tx doubles predate the zone lookup and
            // only stub the delegates their test needs; production tx always
            // carries shippingZoneGroup.
            let activeZones: any[] = [];
            try {
              activeZones =
                (await tx.shippingZoneGroup?.findMany?.({
                  where: { isActive: true },
                })) ?? [];
            } catch {
              activeZones = [];
            }

            let districtMap: Record<string, number> = {};
            let districtMapInvalid = false;
            if (districtChargesSetting?.value) {
              try {
                districtMap = JSON.parse(districtChargesSetting.value);
              } catch {
                districtMapInvalid = true;
              }
            }

            let maxCharge = defaultCharge;
            for (const zone of activeZones) {
              if (zone.type === 'custom_amount' && zone.amount != null) {
                maxCharge = Math.max(maxCharge, Number(zone.amount));
              }
            }
            for (const v of Object.values(districtMap)) {
              maxCharge = Math.max(maxCharge, Number(v) || 0);
            }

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
                  if (zone.type === 'no_delivery') {
                    throw new BadRequestException(
                      'Delivery is not available for your area',
                    );
                  }
                  if (zone.type === 'custom_amount' && zone.amount != null) {
                    derivedShippingCharge = Number(zone.amount);
                  }
                  break;
                }
              }
              if (!zoneMatched) {
                if (districtMapInvalid) {
                  throw new BadRequestException(
                    'Invalid district charges configuration',
                  );
                }
                derivedShippingCharge =
                  districtMap[dtoDistrict] !== undefined
                    ? districtMap[dtoDistrict]
                    : maxCharge;
              }
            }

            // Free delivery threshold — applies to both auto_district and default
            const freeDeliveryMin = Number(freeDeliveryMinSetting?.value || 0);
            if (freeDeliveryMin > 0 && computedSubtotal >= freeDeliveryMin) {
              derivedShippingCharge = 0;
            }
          }

          // Shipping charge: if staff explicitly provided shippingCharge (or if provided in DTO),
          // respect that amount. Otherwise fall back to derivedShippingCharge from settings.
          let finalShippingCharge = derivedShippingCharge;
          let isShippingOverridden = false;
          if (
            dto.shippingCharge !== undefined &&
            !isNaN(Number(dto.shippingCharge))
          ) {
            // SECURITY (2026-10-25): only staff may set a shipping charge.
            // Guest/storefront callers used to zero it with shippingCharge: 0.
            // Non-staff values are ignored — the charge above is derived from
            // configured options/zones/district map (+ free-delivery threshold),
            // which mirrors the storefront's own resolver, so a legitimate
            // guest checkout keeps exactly the charge it displayed.
            if (isStaffCreate) {
              const explicitShipping = Number(dto.shippingCharge);
              finalShippingCharge = explicitShipping;
              isShippingOverridden =
                Math.abs(finalShippingCharge - derivedShippingCharge) > 0.01;
            }
          }

          // P6 external-ingest shipping (Boss decision 2026-11-25): the
          // store's own shipping charge wins when the payload carried one
          // (`internal.externalShipping`); no shipping line on the store
          // order means ৳0 — never invent a charge the store's customer
          // didn't agree to. The native derivation above still runs (and
          // still throws for a misconfigured tenant), but its result is
          // discarded here. A null `externalShipping` means "no shipping
          // information in the payload" (e.g. Shopify, whose fetch does not
          // request shipping lines) — those orders keep the derived charge,
          // exactly as before. The native order path never sets
          // `internal.externalShipping`, so it is untouched.
          if (isExternalIngest && internal?.externalShipping != null) {
            const externalCharge = Math.max(
              0,
              Number(internal.externalShipping) || 0,
            );
            isShippingOverridden =
              Math.abs(externalCharge - derivedShippingCharge) > 0.01;
            finalShippingCharge = externalCharge;
          }

          const itemsForTotals = dto.items.map((i) => ({
            ...i,
            addonAmount: resolvedCustomizations.get(i)?.addonAmount ?? 0,
          }));
          const { subtotal } = this.recalculate(
            itemsForTotals,
            finalShippingCharge,
            0,
            'flat',
          );

          let effectiveDiscount = 0;
          let effectiveDiscountType: string = 'flat';
          let effectiveDiscountMonetary = 0;
          let couponRow: any = null;

          // ── D19: automatic campaign discounts (no code) ──
          // Evaluated FIRST, from the same engine the storefront evaluate
          // endpoint uses, so display and charge agree. Combo lines are
          // excluded (bundle-level pricing has no product/category scope).
          // POS never reaches this service path (own PosOrdersService), so
          // campaigns apply to website + admin-manual orders only.
          let autoDiscountMonetary = 0;
          let autoDiscountBreakdown: any = null;
          let autoDiscountByDiscount: { discountId: string; amount: number }[] =
            [];
          // Discount V2: variantId flows through so variant-narrowed rules
          // match, and sale exclusion is computed server-side inside
          // evaluateForCart from the product/variant prices (never trusted
          // from the caller). customerKey marks the order path, where
          // per-customer caps and first-order checks run under row locks.
          // Manual lines (Workstream C, owner decision 5): no line-level
          // special handling. They carry no product, so they cannot match a
          // product/category-scoped automatic rule and fall out of the eval
          // items below via the productId filter — but they ARE part of the
          // subtotal, so order-level coupon/manual percentage discounts still
          // apply to them through `discountBase` exactly like any other line.
          const discountEvalItems = dto.items
            .filter((i) => !i.comboId)
            .map((i) => {
              const productId = i.variantId
                ? (variantMap.get(i.variantId)?.productId ?? i.productId ?? '')
                : (i.productId ?? '');
              return {
                productId,
                variantId: i.variantId ?? undefined,
                quantity: i.quantity,
                unitPrice: i.price,
                addonAmount: resolvedCustomizations.get(i)?.addonAmount ?? 0,
              };
            })
            .filter((i) => i.productId);
          if (discountEvalItems.length > 0 && this.discountsService) {
            const autoEval = await this.discountsService.evaluateForCart(
              { items: discountEvalItems, couponCode: dto.couponCode },
              tx,
              new Date(),
              {
                couponCode: dto.couponCode,
                customerKey: {
                  userId: dto.customerId,
                  phone: dto.guestPhone,
                },
              },
            );
            autoDiscountMonetary = autoEval.autoDiscount;
            if (autoDiscountMonetary > 0) {
              autoDiscountBreakdown = {
                lines: autoEval.lines,
                byDiscount: autoEval.byDiscount,
              };
              autoDiscountByDiscount = autoEval.byDiscount.map((b) => ({
                discountId: b.discountId,
                amount: b.amount,
              }));
            }
          }
          // Coupon / manual percentages are computed on the post-automatic
          // subtotal (Shopify-style stacking); the coupon's own minimum-order
          // condition below still reads the raw pre-discount subtotal.
          const discountBase = Math.max(0, subtotal - autoDiscountMonetary);

          if (dto.couponCode) {
            // Fetch full coupon server-side and compute validated discount
            // Tenant predicate explicit (2026-12-17, Boss staging-first):
            // code is only unique per tenant ((tenantId, code)), so the
            // lock must not rely on RLS alone to pick this tenant's row.
            [couponRow] = await tx.$queryRawUnsafe(
              'SELECT id, "isActive", type, value, "minOrderValue", "percentageCap", "maxUses", "usedCount", "maxUsesPerCustomer", "expiresAt", "startsAt" FROM "Coupon" WHERE tenant_id = $1 AND code = $2 FOR UPDATE',
              tenantCompound({}).tenantId,
              dto.couponCode,
            );
            if (!couponRow) {
              throw new BadRequestException('Coupon not found');
            }
            if (!couponRow.isActive) {
              throw new BadRequestException('Coupon is no longer active');
            }
            if (couponRow.maxUses && couponRow.usedCount >= couponRow.maxUses) {
              throw new BadRequestException('Coupon usage limit reached');
            }
            if (
              couponRow.expiresAt &&
              new Date() > new Date(couponRow.expiresAt)
            ) {
              throw new BadRequestException('Coupon has expired');
            }
            if (
              couponRow.startsAt &&
              new Date() < new Date(couponRow.startsAt)
            ) {
              throw new BadRequestException('Coupon is not yet active');
            }
            if (
              couponRow.minOrderValue &&
              Number(subtotal) < Number(couponRow.minOrderValue)
            ) {
              throw new BadRequestException(
                `Minimum order value of ${couponRow.minOrderValue} required for this coupon`,
              );
            }

            // Check per-customer usage limit inside the transaction
            // (SECURITY 2026-10-25, F27): guests key on their normalized
            // phone — the same key the usage row is written with below, or
            // the cap can never fire for guest orders.
            const couponCustomerKey =
              dto.customerId ||
              (dto.guestPhone && normalizePhone(dto.guestPhone)
                ? `guest:${normalizePhone(dto.guestPhone)}`
                : null);
            if (couponCustomerKey && couponRow.maxUsesPerCustomer) {
              const userUsageCount = await tx.couponUsage.count({
                where: { couponId: couponRow.id, userId: couponCustomerKey },
              });
              if (userUsageCount >= couponRow.maxUsesPerCustomer) {
                throw new BadRequestException(
                  'Per-customer usage limit reached for this coupon',
                );
              }
            }

            // Compute discount from coupon (D19: on the post-automatic base).
            const rawValue = Number(couponRow.value);

            if (couponRow.type === 'percentage') {
              // Clamp to 100 like the manual-discount branch below (audit
              // 2026-12-09): a legacy coupon over 100% discounted more than
              // the subtotal (total floored at 0, stored discount inflated).
              let cappedPercent = Math.min(100, Math.max(0, rawValue));
              if (couponRow.percentageCap) {
                const maxPctOfSubtotal =
                  (Number(couponRow.percentageCap) / Number(discountBase)) *
                  100;
                cappedPercent = Math.min(rawValue, maxPctOfSubtotal);
              }
              effectiveDiscount = cappedPercent;
              effectiveDiscountType = 'percentage';
              effectiveDiscountMonetary = discountBase * (cappedPercent / 100);
              if (couponRow.percentageCap) {
                effectiveDiscountMonetary = Math.min(
                  effectiveDiscountMonetary,
                  Number(couponRow.percentageCap),
                );
              }
            } else {
              effectiveDiscount = Math.min(rawValue, Number(discountBase));
              effectiveDiscountType = 'flat';
              effectiveDiscountMonetary = effectiveDiscount;
            }
          } else if (
            dto.discount !== undefined &&
            Number(dto.discount) > 0 &&
            isStaffCreate
          ) {
            // SECURITY (2026-10-25): manual discounts are staff-only. A guest
            // used to pass discount: 100 + discountType: 'percentage' for a
            // free order. Non-staff values are ignored (not 400) so a
            // storefront client that echoes the field cannot break checkout.
            // Staff-entered or direct manual discount (D19: also on the
            // post-automatic base, same stacking as coupons).
            const discVal = Number(dto.discount);
            const discType =
              dto.discountType === 'percentage' ? 'percentage' : 'flat';
            effectiveDiscountType = discType;
            if (discType === 'percentage') {
              effectiveDiscount = Math.min(100, Math.max(0, discVal));
              effectiveDiscountMonetary =
                Number(discountBase) * (effectiveDiscount / 100);
            } else {
              effectiveDiscount = Math.min(
                Number(discountBase),
                Math.max(0, discVal),
              );
              effectiveDiscountMonetary = effectiveDiscount;
            }
          }

          // D19: the final total subtracts the automatic discount explicitly
          // (recalculate() only knows the single coupon/manual discount). The
          // stored subtotal stays pre-discount (as before); autoDiscount is
          // stored separately on the order (never folded into `discount`).
          const finalSubtotal = subtotal;
          const finalTotal = Math.max(
            0,
            finalSubtotal +
              finalShippingCharge -
              autoDiscountMonetary -
              effectiveDiscountMonetary,
          );

          if (dto.paymentOptionType === 'PARTIAL_PAYMENT') {
            if (
              dto.partialAmount !== undefined &&
              (dto.partialAmount <= 0 || dto.partialAmount > Number(finalTotal))
            ) {
              throw new BadRequestException(
                'Partial payment amount must be greater than 0 and not exceed the order total',
              );
            }
          }

          // Website attribution (spec §20-21): an explicitly supplied source wins;
          // otherwise resolve the storefront-collected landing signals (utm /
          // click-id / referrer) through the single canonical resolver.
          const webAttribution = resolveWebAttribution(dto.attribution as any);
          const resolvedSourcePlatform =
            dto.sourcePlatform || webAttribution?.sourcePlatform || null;
          const resolvedSourceType =
            dto.sourceType || webAttribution?.sourceType || null;

          // Order-time customer snapshot: capture customer data at order creation
          // time so it's preserved independently of later CustomerProfile mutations.
          // This is the immutable record of what was known about the customer when
          // the order was placed.
          //
          // Fallback chain: explicit DTO fields → linked customer profile →
          // the authenticated actor ONLY when that actor IS the customer
          // (storefront customer placing their own order). A staff member
          // creating an order on someone's behalf must NEVER appear here.
          const orderActor = isCustomer ? user : undefined;
          const shippingAddrObj =
            typeof dto.shippingAddress === 'object' && dto.shippingAddress
              ? (dto.shippingAddress as Record<string, unknown>)
              : {};
          const orderTimeEmail =
            dto.guestEmail ||
            linkedCustomer?.email ||
            orderActor?.email ||
            null;
          const orderTimePhone =
            dto.guestPhone ||
            linkedCustomer?.phoneNumber ||
            orderActor?.phoneNumber ||
            null;
          const orderTimeFirstName =
            dto.guestName?.split(' ')[0] ||
            linkedCustomer?.firstName ||
            orderActor?.firstName ||
            null;
          const orderTimeLastName =
            dto.guestName?.split(' ').slice(1).join(' ') ||
            linkedCustomer?.lastName ||
            orderActor?.lastName ||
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

          // Journey session for this ctxId, used ONLY as a fallback for signals the
          // order request did not carry itself (one indexed lookup, no join).
          const sessionFallback = dto.trackingSessionId
            ? await tx.marketingSession.findFirst({
                where: { sessionToken: dto.trackingSessionId },
                select: {
                  utmSource: true,
                  utmMedium: true,
                  utmCampaign: true,
                  utmContent: true,
                  utmTerm: true,
                  referrer: true,
                  landingUrl: true,
                  clickId: true,
                  fbclid: true,
                  ip: true,
                  userAgent: true,
                  startedAt: true,
                },
              })
            : null;

          // Configured attribution window (days). Read once per order — a single
          // indexed settings lookup — and only ever recorded on the snapshot.
          const windowSetting = await tx.systemSetting.findFirst({
            where: { key: 'attribution_window_days' },
          });
          const attributionWindowDays = Number(windowSetting?.value) || null;

          // Immutable attribution snapshot (see order-attribution-snapshot.ts).
          // The order payload wins; the journey session is a server-side fallback so
          // a request that carried no signals of its own still records what the
          // session knew (utm/click id/referrer/ip/ua) at order time.
          const attributionSnapshot = buildOrderAttributionSnapshot({
            attribution: dto.attribution as Record<string, any> | null,
            device: (dto as any).device ?? null,
            sessionToken: dto.trackingSessionId ?? null,
            ip: clientIp ?? null,
            userAgent: userAgent ?? null,
            session: sessionFallback,
            resolved: webAttribution,
            sessionStartedAt: sessionFallback?.startedAt ?? null,
            attributionWindowDays: attributionWindowDays,
          });

          // P8 §9.1 (BR-18): canonical channel dual-write. Legacy
          // salesChannel/source* above are still written verbatim (untouched);
          // the canonical dimensions are derived by the single ChannelResolver
          // and written in the SAME transaction. Best-effort showroom reads
          // never break ordering (null on any failure). The utmSource comes
          // from sessionFallback (already fetched above) — no second session
          // query. NOTE: this P8 channel-resolver is a DIFFERENT canonical
          // system from the SaaS salesChannelService.resolve (`channel` /
          // `channelEntity` / `sourceSlug` / `acquisitionType` above) — both
          // coexist on the row until the canonical model is adopted.
          const resolvedSalesChannel = dto.salesChannel || 'WEBSITE';
          const resolvedChannels = resolveChannels({
            salesChannel: resolvedSalesChannel,
            source: null,
            sourcePlatform: resolvedSourcePlatform,
            sourceType: resolvedSourceType,
            sourceEntity: dto.sourceEntity || null,
            utmSource: sessionFallback?.utmSource ?? null,
          });
          let resolvedShowroomId: string | null = null;
          // Explicit showroomId (admin POS picker) wins when it names a real
          // showroom row; otherwise fall back to sourceEntity name resolution.
          if (dto.showroomId) {
            try {
              const explicit = await tx.warehouse.findFirst({
                where: { id: dto.showroomId, type: 'showroom' },
                select: { id: true },
              });
              resolvedShowroomId = explicit?.id ?? null;
            } catch {
              resolvedShowroomId = null;
            }
          }
          if (!resolvedShowroomId && resolvedChannels.showroomName) {
            try {
              const warehouse = await tx.warehouse.findFirst({
                where: {
                  type: 'showroom',
                  name: {
                    equals: resolvedChannels.showroomName,
                    mode: 'insensitive',
                  },
                },
                select: { id: true },
              });
              resolvedShowroomId = warehouse?.id ?? null;
            } catch {
              resolvedShowroomId = null;
            }
          }

          // P6 §8.5.2: stock shortfalls collected during validation become a
          // flag + warning + issue instead of a throw (BR-16). Folded into the
          // ingest flag set before the order row is written.
          if (
            allowStockShortfall &&
            !bornTerminal &&
            stockShortfalls.length > 0
          ) {
            ingestFlags.push(INGEST_FLAG_STOCK_SHORTFALL);
            for (const msg of stockShortfalls) {
              ingestNotes.push(`Stock shortfall (order kept): ${msg}`);
            }
          }
          // Index boundary: shortfalls recorded from here on are reservation-time
          // (late) and are appended post-create without rewriting the row.
          const validatedShortfallCount = stockShortfalls.length;

          // Mint LAST, inside this transaction, immediately before the order
          // row is written: every validation above (prices, stock gates,
          // coupon, attribution) has already passed, and if anything below
          // still fails the rollback undoes the mint too — no burned numbers.
          const displayId = await this.generateDisplayIdInTx(tx);

          // Chunk 1, Piece A: the initial timeline is built once here so the
          // recognition columns can be stamped from the exact same entries in
          // the create below. A store-ingested order CAN land already Delivered
          // (STATUS_MAP completed -> Delivered via initialStatusName), so this
          // is a live path, not defensive.
          const initialTimeline = [
            {
              status: initialStatus.name,
              timestamp: new Date().toISOString(),
              note: isExternalIngest
                ? `Order ingested from external store${internal?.externalOrderId ? ` (external id ${internal.externalOrderId})` : ''}`
                : 'Order created',
              // Record WHO created the order — staff email for admin creates,
              // 'Customer' for guest storefront orders. The admin timeline UI
              // reads performedBy to render the actor badge.
              performedBy: user?.email || 'Customer',
            },
            // P6 §8.5.1/BR-16: every flag is recorded as a timeline note for
            // operational visibility. Flags never block anything (BR-15).
            ...ingestNotes.map((note) => ({
              status: initialStatus.name,
              timestamp: new Date().toISOString(),
              note,
            })),
          ];

          const created = await tx.order.create({
            data: {
              displayId,
              customerId: dto.customerId ?? null,
              statusId: initialStatus.id,
              subtotal: finalSubtotal,
              shippingCharge: finalShippingCharge,
              shippingChargeOverridden: isShippingOverridden,
              selectedShippingOptionId: dto.selectedShippingOptionId || null,
              discount: effectiveDiscount,
              discountType: effectiveDiscountType,
              autoDiscount: autoDiscountMonetary,
              autoDiscountBreakdown: autoDiscountBreakdown,
              total: finalTotal,
              viewToken: randomUUID(),
              shippingAddress: {
                ...(typeof dto.shippingAddress === 'object' &&
                dto.shippingAddress
                  ? dto.shippingAddress
                  : {}),
                district: dto.district,
                thana: dto.thana,
                // Canonical division for the selected district (single resolver).
                division: resolveDivision(dto.district) ?? undefined,
              },
              customerNotes: dto.customerNotes,
              officeNotes: resolvedOfficeNotes,
              // Order-owned billing snapshot. Stored ONLY when billing was actually
              // captured at checkout — never derived from shippingAddress, for this
              // order or any historical one.
              billingAddress:
                typeof dto.billingAddress === 'object' && dto.billingAddress
                  ? dto.billingAddress
                  : {},
              // Source dimension: a staff-created order is MANUAL, never a website
              // order. Before this, Order.source kept its ECOMMERCE default for
              // admin entries, so they were reported as (and ad-tracked like)
              // storefront orders. POS writes its own value in pos-orders.service.
              source: isStaffCreate
                ? OrderSource.MANUAL
                : OrderSource.ECOMMERCE,
              salesChannel: dto.salesChannel || 'WEBSITE',
              sourcePlatform: resolvedSourcePlatform,
              sourceType: resolvedSourceType,
              sourceEntity: dto.sourceEntity || null,
              // Canonical attribution dimensions. Derived through the shared
              // service so a new order and a backfilled historical order are
              // mapped by one set of rules. Missing/invalid values resolve to NULL
              // with a warning — an order is never rejected over attribution.
              channel: canonical.channel,
              channelEntity: canonical.channelEntity,
              sourceSlug: canonical.sourceSlug,
              acquisitionType: canonical.acquisitionType,
              // The new runtime writes canonical fields itself, so it marks the row
              // as mapped. That marker is what stops the historical backfill from
              // ever reprocessing it.
              channelMappedAt: new Date(),
              // P6 §8.5.2: idempotency + provenance pass-through. Present ONLY
              // on the external-ingest path so the default payload is
              // byte-identical to before (R-1).
              ...(isExternalIngest
                ? {
                    idempotencyKey: internal?.idempotencyKey ?? undefined,
                    storeId: internal?.storeId ?? undefined,
                    externalOrderId: internal?.externalOrderId ?? undefined,
                    ingestFlags,
                    storeMetadata: (internal?.storeMetadata ??
                      undefined) as any,
                  }
                : {}),
              // P8 §9.1 dual-write: canonical dimensions beside the legacy
              // columns, same row, same transaction (BR-18).
              salesChannelType: resolvedChannels.salesChannelType,
              showroomId: resolvedShowroomId,
              marketingChannel: resolvedChannels.marketingChannel,
              trackingSessionId: dto.trackingSessionId ?? null,
              // Frozen technical + attribution context (never updated afterwards).
              ipAddress: clientIp || null,
              userAgent: userAgent || null,
              attribution: (attributionSnapshot as any) ?? undefined,
              guestName: dto.guestName,
              guestPhone: dto.guestPhone,
              secondaryPhone: dto.secondaryPhone ?? null,
              // Order-time customer snapshot: order-owned historical record of the
              // customer data known when the order was placed. Independent from
              // CustomerProfile — a later profile change never alters it. Staff MAY
              // correct it explicitly via PUT /orders/:id customerInfo.
              customerEmail: orderTimeEmail,
              customerPhone: orderTimePhone,
              customerFirstName: orderTimeFirstName,
              customerLastName: orderTimeLastName,
              customerCity: orderTimeCity,
              customerState: orderTimeState,
              customerZip: orderTimeZip,
              customerCountry: orderTimeCountry,
              paymentOptionType: dto.paymentOptionType,
              paymentStatus:
                dto.paymentOptionType === 'CASH_ON_DELIVERY'
                  ? PaymentStatus.UNPAID
                  : // Shopify fix bundle (2026-11-25): on the external-ingest
                    // path the store-reported payment state wins (a Shopify
                    // Paid order lands PAID, a pending/COD one stays
                    // PAYMENT_PENDING). The ingest DTO never carries a
                    // paymentOptionType, so the COD branch above cannot fire
                    // here — but it stays first so a future caller that sets
                    // both can never have a store status override the COD
                    // UNPAID marker. A null/absent signal keeps the default.
                    isExternalIngest && internal?.externalPaymentStatus
                    ? internal.externalPaymentStatus
                    : dto.paymentOptionType === 'PARTIAL_PAYMENT' &&
                        isStaffCreate &&
                        dto.partialAmount &&
                        Number(dto.partialAmount) > 0
                      ? Number(dto.partialAmount) >= Number(finalTotal)
                        ? PaymentStatus.PAID
                        : PaymentStatus.PARTIAL_PAID
                      : PaymentStatus.PAYMENT_PENDING,
              // Analytics cost capture (P2 §3.2): staff-entered fulfillment cost.
              ...resolveShippingCostFields(dto),
              partialAmount:
                dto.paymentOptionType === 'PARTIAL_PAYMENT'
                  ? (dto.partialAmount ?? undefined)
                  : undefined,
              items: {
                create: dto.items.map((i) => {
                  const resolved = resolvedCustomizations.get(i);
                  if (i.isManual) {
                    // Manual line: product-less, cost frozen at creation per
                    // owner decision 4 (see manualCostFields).
                    const cost = this.manualCostFields(i);
                    return {
                      productId: null,
                      variantId: null,
                      comboId: null,
                      comboSelection: undefined,
                      quantity: i.quantity,
                      price: i.price,
                      isManual: true,
                      manualName: (i.manualName ?? '').trim(),
                      costSnapshot: cost.costSnapshot,
                      costType: cost.costType,
                      customization: undefined,
                      addonAmount: undefined,
                      addonCostAmount: undefined,
                    };
                  }
                  return {
                    productId: i.productId,
                    variantId: i.variantId,
                    comboId: i.comboId,
                    comboSelection: i.comboSelection || undefined,
                    quantity: i.quantity,
                    price: i.price,
                    // External ingest passes the site SKU verbatim; native
                    // creates are backfilled from variant/product below.
                    skuSnapshot: (i as any).skuSnapshot || undefined,
                    customization: (resolved?.snapshot ?? undefined) as
                      Prisma.InputJsonValue | undefined,
                    addonAmount: resolved?.addonAmount ?? undefined,
                    addonCostAmount: resolved?.addonCostAmount ?? undefined,
                  };
                }),
              },
              timeline: initialTimeline as any,
              // Chunk 1, Piece A: stamp from the exact initial entries ({} for
              // every non-Delivered initial status).
              ...recognitionPatchFromTimeline(initialTimeline),
            },
            include: {
              customer: {
                select: {
                  id: true,
                  name: true,
                  email: true,
                  phone: true,
                },
              },
              status: true,
              items: {
                include: {
                  product: { select: { id: true, name: true, images: true } },
                },
              },
            },
          });

          // Incomplete-leads supersede (business rule): a customer who successfully
          // placed an order is no longer an "incomplete lead".
          //
          // DECISION #1 — CUSTOMER-LEVEL FOLLOW-UP (intentional, not a bug):
          // Incomplete Leads exist to convert an abandoned customer into a customer —
          // they are NOT a product-specific sales-opportunity tracker. So once the
          // customer has successfully ordered, the follow-up objective is fulfilled and
          // EVERY prior PENDING lead closes (SUPERSEDED), even if it was for a different
          // product (the 10am abandon + 12pm abandon + 3pm order scenario: both close).
          // Matching:
          //   (1) ctxId  — same checkout session (precise, primary, UNLIMITED window:
          //                a session is recent by definition).
          //   (2) phone  — order guest/customer phone (fallback). DECISION #2: this is
          //                TIME-BOUNDED to a configurable window (default 7 days,
          //                setting `checkout_lead_supersede_phone_window_days`) so a
          //                very old lead is never accidentally superseded by a new order.
          // Edge cases: CONVERTED / NOT_CONVERTED / DELETED leads are never touched; an
          // order with neither ctxId nor a phone closes nothing. The phone fallback is a
          // SILENT supersede (not a conversion) and carries the shared-phone tradeoff.
          //
          // This is a SILENT close (status SUPERSEDED): NOT a conversion — no
          // convertedOrderId/convertedAt, no conversion tracking event. Manual recovery
          // via convertToOrder remains the ONLY path that marks a lead CONVERTED.
          if (
            created.trackingSessionId ||
            created.guestPhone ||
            created.customerId
          ) {
            const phones: string[] = [];
            if (created.guestPhone) phones.push(created.guestPhone);
            if (created.customerId) {
              const profile = await tx.customerProfile.findFirst({
                where: { id: created.customerId },
                select: { phone: true },
              });
              if (profile?.phone) phones.push(profile.phone);
            }
            const uniquePhones = Array.from(new Set(phones));

            // DECISION #2 — phone-fallback window (configurable, default 7 days).
            const windowSetting = await tx.systemSetting.findFirst({
              where: { key: 'checkout_lead_supersede_phone_window_days' },
            });
            const phoneWindowDays = Number(windowSetting?.value || 7);
            const phoneCutoff = new Date(
              Date.now() - Math.max(0, phoneWindowDays) * 86400000,
            );

            const leadWhere = {
              status: 'PENDING',
              OR: [
                ...(created.trackingSessionId
                  ? [{ ctxId: created.trackingSessionId }]
                  : []),
                ...(uniquePhones.length
                  ? [
                      {
                        phone: { in: uniquePhones },
                        lastSeenAt: { gte: phoneCutoff },
                      },
                    ]
                  : []),
              ],
            };
            await tx.checkoutLead.updateMany({
              where: leadWhere,
              data: { status: 'SUPERSEDED' },
            });
          }

          if (dto.paymentOptionType) {
            if (
              isStaffCreate &&
              dto.paymentOptionType === 'PARTIAL_PAYMENT' &&
              dto.partialAmount &&
              Number(dto.partialAmount) > 0
            ) {
              const advancePaid = Number(dto.partialAmount);
              const advanceGateway = dto.gatewayCode || 'cash';
              // Part 3: staff order-create is a staff payment write path. A
              // supplied unknown code 400s (the internal 'cash' fallback only
              // resolves its mapping), and the mapped account is stamped.
              const gateway = dto.gatewayCode
                ? await requireConfiguredGateway(tx as any, dto.gatewayCode)
                : await findConfiguredGateway(tx as any, advanceGateway);
              const advanceAccountId = await resolvePaymentAccountId(
                tx as any,
                {
                  accountId: dto.accountId,
                  gatewayAccountId: gateway?.accountId,
                },
              );
              await tx.payment.create({
                data: {
                  orderId: created.id,
                  gatewayCode: advanceGateway,
                  amount: advancePaid,
                  accountId: advanceAccountId,
                  status: PaymentStatus.PAID,
                  verifiedAt: new Date(),
                  verifiedBy: userId,
                  notes: 'Advance payment collected during order creation',
                },
              });
              // D-C actuals-only ledger: the uncollected remainder is DERIVED
              // (total − ΣPAID), never a placeholder row. The courier collects
              // against the derived due; settlement import writes the real PAID
              // row when the money arrives.
            } else {
              // D-C actuals-only ledger: order creation records NO payment row
              // unless money was actually received (the staff-partial advance
              // above). COD cash and in-progress online intents leave no row —
              // the due stays derived (total − ΣPAID) and real money enters via
              // the payment endpoints / gateway callbacks.
            }
          }

          const phoneToClose = dto.guestPhone || created.customer?.phone;
          if (phoneToClose) {
            await tx.checkoutLead.updateMany({
              where: { phone: phoneToClose, status: 'PENDING' },
              data: {
                status: 'CONVERTED',
                convertedOrderId: created.id,
                convertedAt: new Date(),
              },
            });
          }

          // Coupon usage increment — in the same transaction as order creation.
          if (couponRow) {
            await tx.coupon.update({
              where: { id: couponRow.id },
              data: { usedCount: { increment: 1 } },
            });
            await tx.couponUsage.create({
              data: {
                couponId: couponRow.id,
                orderId: created.id,
                // F27: same guest-phone key as the cap check above.
                userId:
                  dto.customerId ||
                  (dto.guestPhone && normalizePhone(dto.guestPhone)
                    ? `guest:${normalizePhone(dto.guestPhone)}`
                    : null),
                discount: effectiveDiscountMonetary,
              },
            });
          }

          // D19: automatic-discount audit rows — same transaction, so the order
          // and its campaign attribution can never diverge.
          if (autoDiscountByDiscount.length > 0) {
            for (const app of autoDiscountByDiscount) {
              await tx.discountApplication.create({
                data: {
                  discountId: app.discountId,
                  orderId: created.id,
                  amount: app.amount,
                },
              });
            }
          }

          for (const item of dto.items) {
            // Manual lines SKIP every stock path (Workstream C): no reserve,
            // no allocation, no ledger — they must never create stock work.
            if (item.isManual) continue;
            // P6 BR-16: items already flagged short during validation keep their
            // rows but receive no reservation — the order is kept, never dropped.
            if (allowStockShortfall && shortfallItems.has(item)) continue;
            const createdItem = created.items.find((ci) => {
              if (item.comboId) {
                return ci.comboId === item.comboId;
              }
              return (
                ci.productId === item.productId &&
                (ci.variantId ?? undefined) === (item.variantId ?? undefined)
              );
            });

            if (item.comboId && createdItem) {
              const combo = await tx.combo.findFirst({
                where: { id: item.comboId },
                include: { items: true },
              });
              if (combo) {
                for (const ci of combo.items) {
                  const resolvedVariantId =
                    ci.variantId ||
                    (item.comboSelection as Record<string, string> | null)?.[
                      ci.productId
                    ] ||
                    null;
                  const unitQty = ci.quantity;
                  const totalQty = unitQty * item.quantity;

                  const snapshot = await tx.orderItemComboComponent.create({
                    data: {
                      orderItemId: createdItem.id,
                      comboItemId: ci.id,
                      productId: ci.productId,
                      variantId: resolvedVariantId,
                      unitQuantity: unitQty,
                      totalQuantity: totalQty,
                      managedStockReserved: false,
                      managedStockDeducted: false,
                    },
                    include: { product: true },
                  });

                  if (
                    !bornTerminal &&
                    snapshot.product.availabilityMode === 'MANAGED_STOCK' &&
                    snapshot.product.manageStock
                  ) {
                    // P6 BR-16: a reservation failure on external ingest keeps
                    // the component row and flags the shortfall instead of
                    // rolling back the whole order.
                    try {
                      await this.stockService.operate('reserve', {
                        productId: snapshot.productId,
                        variantId: snapshot.variantId ?? undefined,
                        quantity: snapshot.totalQuantity,
                        reference: `Order create: ${displayId}`,
                        performedBy: 'system',
                        tx,
                      });
                    } catch (err) {
                      if (!allowStockShortfall) throw err;
                      noteShortfall(
                        item,
                        err instanceof Error ? err.message : String(err),
                      );
                      continue;
                    }
                    await tx.orderItemComboComponent.update({
                      where: { id: snapshot.id },
                      data: { managedStockReserved: true },
                    });
                  }

                  // Physical reservation for INVENTORY_CONTROLLED combo components at order creation
                  if (
                    !bornTerminal &&
                    snapshot.product.availabilityMode === 'INVENTORY_CONTROLLED'
                  ) {
                    const imEnabled =
                      await this.stockRouter.isInventoryManagementEnabled();
                    if (imEnabled) {
                      const decision = this.stockRouter.resolve(
                        snapshot.product.availabilityMode,
                        'reserve',
                        imEnabled,
                        snapshot.product.syncManagedStock ?? undefined,
                      );
                      if (decision.pi === 'allocate') {
                        let cycle = await tx.orderStockCycle.findFirst({
                          where: { orderId: created.id, status: 'ACTIVE' },
                        });
                        if (!cycle) {
                          cycle = await tx.orderStockCycle.create({
                            data: { orderId: created.id, status: 'ACTIVE' },
                          });
                        }

                        // Availability SUMMED across bin rows per warehouse,
                        // candidates in preference order (product warehouse
                        // first) — the same shape as the allocate branch of
                        // resolveAndApplyStock. The old pinned single-row check
                        // read split stock as unavailable and silently skipped
                        // the reservation when the pinned warehouse had no row.
                        const availability =
                          await this.physicalAvailabilityByWarehouse(
                            tx,
                            snapshot.productId,
                            snapshot.variantId,
                          );
                        const chosenWh = this.choosePhysicalWarehouse(
                          availability.byWarehouse,
                          snapshot.product.warehouseId,
                          snapshot.totalQuantity,
                        );
                        if (!chosenWh) {
                          // P6 BR-16: physical shortfall keeps the order.
                          if (allowStockShortfall) {
                            noteShortfall(
                              item,
                              `Insufficient physical stock for "${snapshot.product.name}" in combo. Available: ${availability.totalAvailable}, needed: ${snapshot.totalQuantity}.`,
                            );
                            continue;
                          }
                          throw new BadRequestException(
                            `Insufficient physical stock for "${snapshot.product.name}" in combo. Available: ${availability.totalAvailable}, needed: ${snapshot.totalQuantity}.`,
                          );
                        }
                        await this.stockService.reservePhysicalAllocated({
                          orderId: created.id,
                          cycleId: cycle.id,
                          comboComponentId: snapshot.id,
                          productId: snapshot.productId,
                          variantId: snapshot.variantId ?? undefined,
                          warehouseId: chosenWh,
                          quantity: snapshot.totalQuantity,
                          tx,
                        });
                      }
                    }
                  }
                }
              }
            } else if (createdItem && !bornTerminal) {
              // P6 BR-16: reservation failure on external ingest keeps the order.
              try {
                await this.resolveAndApplyStock(
                  'reserve',
                  item.productId,
                  item.variantId,
                  item.quantity,
                  displayId,
                  tx,
                  {
                    orderId: created.id,
                    orderItemId: createdItem.id,
                  },
                );
              } catch (err) {
                if (!allowStockShortfall) throw err;
                noteShortfall(
                  item,
                  err instanceof Error ? err.message : String(err),
                );
              }
            }
          }

          // P6 BR-16 (late shortfalls): a reservation-time failure appends the
          // flag post-create via a targeted update — the row is never rewritten.
          if (
            allowStockShortfall &&
            stockShortfalls.length > validatedShortfallCount
          ) {
            const lateFlags = ingestFlags.includes(INGEST_FLAG_STOCK_SHORTFALL)
              ? ingestFlags
              : [...ingestFlags, INGEST_FLAG_STOCK_SHORTFALL];
            const extraNotes = stockShortfalls
              .slice(validatedShortfallCount)
              .map((note) => ({
                status: initialStatus.name,
                timestamp: new Date().toISOString(),
                note: `Stock shortfall (order kept): ${note}`,
              }));
            if (
              lateFlags.length !== ingestFlags.length ||
              extraNotes.length > 0
            ) {
              const currentTimeline = Array.isArray((created as any).timeline)
                ? [...(created as any).timeline]
                : this.parseTimeline((created as any).timeline);
              await tx.order.update({
                where: { id: created.id },
                data: {
                  ingestFlags: lateFlags,
                  timeline: [...currentTimeline, ...extraNotes] as any,
                  // Chunk 1, Piece A: late shortfall notes carry
                  // status=initialStatus.name — stamp when that is Delivered.
                  ...recognitionPatchFromTimeline([
                    ...currentTimeline,
                    ...extraNotes,
                  ]),
                },
              });
            }
          }

          // Customer-owned side effects of the order, inside the same transaction.
          if (created.customerId) {
            // Latest-order telemetry. The guard lives in the WHERE clause so the
            // max-semantics are evaluated atomically by Postgres — a read-then-write
            // check would race, letting an older order that commits late overwrite
            // a newer order's telemetry. IP and timestamp are written under one
            // guard so they can never disagree. A tie keeps the incumbent.
            await tx.customerProfile.updateMany({
              where: {
                id: created.customerId,
                OR: [
                  { lastOrderAt: null },
                  { lastOrderAt: { lt: created.createdAt } },
                ],
              },
              data: {
                lastOrderAt: created.createdAt,
                lastOrderIp: clientIp || null,
              },
            });

            // Enrich the customer's reusable address book. Never destructive: a new
            // address is added, an already-known one is reused, nothing is replaced
            // or deleted, and the order's own snapshots are never touched.
            await this.customerAddressService.syncFromOrder(tx, {
              customerProfileId: created.customerId,
              shippingAddress: created.shippingAddress,
              billingAddress: created.billingAddress,
              orderId: created.id,
            });
          }

          // Capture the purchase snapshot inside the same transaction as the order
          // insert (idempotent). DB errors propagate and roll back the entire
          // transaction — a committed order MUST have a durable Purchase intent.
          const orderWithItems = await tx.order.findFirst({
            where: { id: created.id },
            include: {
              items: {
                include: {
                  product: {
                    select: {
                      id: true,
                      name: true,
                      sku: true,
                      category: { select: { name: true } },
                    },
                  },
                  combo: { select: { id: true, name: true } },
                  variant: { select: { id: true, sku: true } },
                },
              },
              payments: true,
            },
          });
          if (orderWithItems) {
            // Freeze SKU per item (tracking model §4) when the caller did not
            // supply one: variant SKU first, parent SKU next.
            for (const item of orderWithItems.items as any[]) {
              const sku =
                item.skuSnapshot || item.variant?.sku || item.product?.sku;
              if (sku && !item.skuSnapshot) {
                item.skuSnapshot = sku;
                await tx.orderItem.updateMany({
                  where: { id: item.id, skuSnapshot: null },
                  data: { skuSnapshot: sku },
                });
              }
            }
            // P6 §8.5.3 (BR-24): external-store orders never dispatch tracking
            // from the create path. Defense in depth: the explicit skip flag AND
            // the EXTERNAL_STORE source-policy gate inside each fire* method
            // (fail-closed, default off) must both agree — zero CAPI by default.
            const skipExternalTracking =
              isExternalIngest && internal?.skipPurchaseTracking === true;
            if (skipExternalTracking) {
              this.logger.log(
                `Skipping purchase tracking capture for external-store order ${created.id} (BR-24)`,
              );
            } else {
              await this.firePurchaseInstant(
                orderWithItems as any,
                tx,
                preloadedPurchaseSettings,
                precomputedTracking,
              );
            }
            // OrderPlaced fires at receipt ONLY when no instant Purchase fired —
            // an instant Purchase already signals receipt (same modes gate as
            // firePurchaseInstant). Validated-mode orders get OrderPlaced now and
            // Purchase later at the configured status. Isolated: capture failure
            // can never roll back the created order.
            const instantFired =
              (preloadedPurchaseSettings['tracking_meta_purchase_mode'] ||
                'validated') === 'instant' ||
              (preloadedPurchaseSettings['tracking_tiktok_purchase_mode'] ||
                'validated') === 'instant';
            if (!instantFired && !skipExternalTracking) {
              try {
                await this.fireOrderPlacedEvent(
                  orderWithItems as any,
                  tx,
                  precomputedTracking,
                );
              } catch (err) {
                this.logger.error(
                  `Failed to capture OrderPlaced snapshot for order ${created.id}:`,
                  err,
                );
              }
            }
          }

          return created;
        });

    this.security.recordOrder(dto.guestPhone || '', clientIp || '');

    // Deterministic marketing attribution (best-effort, never breaks ordering):
    // maps the order's stored landing signals to a matched campaign/session.
    if (this.marketingAttribution) {
      this.marketingAttribution
        .resolveFromOrder(order.id, {
          sourcePlatform: order.sourcePlatform,
          sourceType: order.sourceType,
          sourceEntity: order.sourceEntity,
          trackingSessionId: order.trackingSessionId,
          attribution: dto.attribution as any,
        })
        .catch((err) => {
          this.logger.error(
            `Marketing attribution resolution failed for order ${order.id}:`,
            err,
          );
        });
    }

    // NOTE (2026-10-25): no post-commit coupon apply() here. Usage is
    // already incremented inside the order transaction (see the
    // "Coupon usage increment" block above); the apply() call that used to
    // sit here incremented usedCount a SECOND time and created a second
    // couponUsage row, so maxUses caps were consumed twice as fast.
    this.events.emit({
      type: 'order.created',
      data: { id: order.id, displayId: order.displayId },
    });

    if (warnings.length > 0) {
      (order as any).warnings = warnings;
    }

    await this.invalidateAnalytics();
    // Harmless no-op when no dispatch exists yet (recompute skips the order).
    await this.refreshCodAlert(order.id);
    // Phase 2: any receipt recorded with this order (staff-collected advance)
    // gets its journal entry. COD receipts post nothing here by design.
    await this.postJournalForOrderPayments(order.id);
    // Referral reward at placement — only for tenants who configured
    // rewardTrigger='placed' (default is delivered); no-op otherwise.
    await this.maybeConvertReferralForOrder(order.id, 'placed');
    return order;
  }

  /**
   * Managed-stock availability gate mirroring feed._availableStock
   * (managedStockQuantity - reservedStock). Only MANAGED_STOCK mode is
   * checked here: ALWAYS_IN_STOCK is unlimited, ALWAYS_OUT_OF_STOCK is
   * rejected earlier, and the physical (INVENTORY_CONTROLLED) engine already
   * throws on insufficient physical stock at reservation time.
   */
  /**
   * Manual order item validation (owner 2026-11-11, Workstream C).
   * A manual line is product-less: staff name + price are taken as entered.
   * Returns the trimmed name. Throws on an empty name, a non-positive or
   * non-integer quantity, a negative price, or a negative cost.
   */
  private assertValidManualItem(item: {
    manualName?: string | null;
    quantity: number;
    price: number;
    cost?: number | null;
    productId?: string | null;
    variantId?: string | null;
    comboId?: string | null;
    customization?: unknown;
  }): string {
    const name = (item.manualName ?? '').trim();
    if (!name) {
      throw new BadRequestException('A manual item needs a name.');
    }
    if (item.productId || item.variantId || item.comboId) {
      throw new BadRequestException(
        'A manual item cannot also reference a product, variant, or combo.',
      );
    }
    if (item.customization) {
      throw new BadRequestException(
        'Manual items do not support customization.',
      );
    }
    if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
      throw new BadRequestException(
        'A manual item quantity must be a positive integer.',
      );
    }
    if (!(Number(item.price) >= 0)) {
      throw new BadRequestException('A manual item price cannot be negative.');
    }
    if (
      item.cost !== undefined &&
      item.cost !== null &&
      !(Number(item.cost) >= 0)
    ) {
      throw new BadRequestException('A manual item cost cannot be negative.');
    }
    return name;
  }

  /**
   * Cost snapshot for a manual line (owner decision 4, 2026-11-11):
   * staff-entered cost → costSnapshot = cost, costType 'actual';
   * cost blank → costSnapshot = price (COGS = full price, profit
   * contribution exactly 0) with the explicit 'not_set' marker P&L and
   * the order detail surface as the "cost not set" flag. A manual line's
   * cost is NEVER overwritten later — it has no physical fulfilment, so
   * the FIFO delivery overwrite and the confirm-time estimate skip it.
   */
  private manualCostFields(item: { price: number; cost?: number | null }): {
    costSnapshot: number;
    costType: string;
  } {
    if (item.cost !== undefined && item.cost !== null) {
      return { costSnapshot: Number(item.cost), costType: 'actual' };
    }
    return { costSnapshot: Number(item.price), costType: 'not_set' };
  }

  private assertManagedAvailability(opts: {
    name: string;
    availabilityMode?: string | null;
    managedStockQuantity: number | null;
    reservedStock: number | null;
    quantity: number;
  }) {
    if (opts.availabilityMode !== 'MANAGED_STOCK') return;
    const available =
      (opts.managedStockQuantity ?? 0) - (opts.reservedStock ?? 0);
    if (available <= 0) {
      throw new BadRequestException(
        `Product "${opts.name}" is out of stock and cannot be ordered`,
      );
    }
    if (opts.quantity > available) {
      throw new BadRequestException(
        `Only ${available} unit(s) of "${opts.name}" are in stock (requested ${opts.quantity})`,
      );
    }
  }

  async updateOrder(
    id: string,
    dto: UpdateOrderDto,
    opts?: { userId?: string; performedBy?: string },
  ) {
    const order = await this.prisma.order.findFirst({
      where: { id },
      include: {
        status: { select: { name: true } },
        items: {
          include: {
            product: {
              select: { id: true, name: true, availabilityMode: true },
            },
          },
        },
      },
    });
    if (!order || order.trashedAt)
      throw new NotFoundException('Order not found');

    // Edit-lock write gate: a live lock held by another staff member blocks
    // saving. The UI surfaces the holder and offers the override flow; after
    // override the requester holds the lock and writes succeed.
    if (opts?.userId) {
      const live = await this.editLock.getLock(id);
      if (live && live.userId !== opts.userId) {
        throw new ConflictException({
          statusCode: 409,
          code: 'ORDER_LOCKED',
          message: live.userName
            ? `This order is currently being edited by ${live.userName}. Take over the edit lock before saving.`
            : 'This order is currently being edited by another staff member. Take over the edit lock before saving.',
          lock: live,
        });
      }
    }

    // Item-edit status gate. Non-item edits (notes, shipping, payment, customer
    // details) stay available in every status — only a supplied `items` array
    // re-reserves stock, and that is what this blocks.
    if (dto.items !== undefined) {
      this.assertItemsEditable(order.status?.name);
    }

    const timeline = [...this.parseTimeline(order.timeline)];
    const now = new Date().toISOString();
    const data: any = {};
    // Every edit entry written below must name its actor — entries without
    // performedBy render in the admin timeline with NO user attached
    // (owner report 2026-11-02: product/shipping/discount edits showed no
    // user name). The controller always supplies the staff email.
    const actorStamp = opts?.performedBy
      ? { performedBy: opts.performedBy }
      : {};

    if (
      dto.shippingCharge !== undefined &&
      Number(dto.shippingCharge) !== Number(order.shippingCharge)
    ) {
      data.shippingChargeOverridden = true;
      timeline.push({
        type: 'shipping',
        visibility: 'public',
        timestamp: now,
        ...actorStamp,
        oldValue: Number(order.shippingCharge),
        newValue: Number(dto.shippingCharge),
        note: `Shipping: ৳${Number(order.shippingCharge)} → ৳${Number(dto.shippingCharge)}`,
      });
    }

    const discountChanged =
      dto.discount !== undefined &&
      Number(dto.discount) !== Number(order.discount);
    const discountTypeChanged =
      dto.discountType !== undefined && dto.discountType !== order.discountType;
    if (discountChanged || discountTypeChanged) {
      const logNewVal =
        dto.discount !== undefined
          ? Number(dto.discount)
          : Number(order.discount);
      const logType = dto.discountType || order.discountType;
      timeline.push({
        type: 'discount',
        visibility: 'public',
        timestamp: now,
        ...actorStamp,
        oldValue: Number(order.discount),
        newValue: logNewVal,
        discountType: logType,
        note: `Discount changed to ৳${logNewVal} (${logType})`,
      });
    }

    // An explicitly supplied `items: []` is a real instruction to clear the order,
    // so the test is `!== undefined` rather than "has rows". Omitting `items`
    // entirely still means "leave them alone".
    if (dto.items !== undefined) {
      // Manual lines (Workstream C): validate up front — updateOrder is a
      // staff-only path, so the Admin-only gate is the route itself.
      for (const item of dto.items) {
        if (item.isManual) this.assertValidManualItem(item);
      }
      // Line identity for the diff: product lines key on variant/product;
      // manual lines (no product) key on their name so an edit reads as an
      // update of the same line instead of a remove + add pair.
      const lineKeyOf = (i: any): string =>
        i.variantId ||
        i.productId ||
        (i.isManual
          ? `manual:${(i.manualName ?? '').trim().toLowerCase()}`
          : i.id || '');
      const lineLabelOf = (i: any): string =>
        i.product?.name ||
        (i.isManual ? i.manualName : undefined) ||
        i.manualName ||
        i.productId?.slice(0, 8) ||
        '?';
      // Build a detailed diff of item changes
      const oldMap = new Map(
        order.items.map((i: any) => {
          const key = lineKeyOf(i);
          return [
            key,
            {
              productId: i.productId,
              variantId: i.variantId,
              quantity: i.quantity,
              price: Number(i.price),
              productName: lineLabelOf(i),
            },
          ];
        }),
      );
      const changes: string[] = [];
      for (const newItem of dto.items) {
        const key = lineKeyOf(newItem);
        const old = oldMap.get(key);
        if (!old) {
          changes.push(
            `Added: ${newItem.quantity}x ${lineLabelOf(newItem)} @ ৳${newItem.price}`,
          );
        } else if (
          old.quantity !== newItem.quantity ||
          old.price !== newItem.price
        ) {
          changes.push(
            `Updated: ${old.productName || old.productId?.slice(0, 8)} qty ${old.quantity}→${newItem.quantity}, price ৳${old.price}→৳${newItem.price}`,
          );
        }
        oldMap.delete(key);
      }
      for (const [_, old] of oldMap) {
        changes.push(
          `Removed: ${old.productName || old.productId?.slice(0, 8)} (${old.quantity}x @ ৳${old.price})`,
        );
      }
      timeline.push({
        type: 'items',
        visibility: 'public',
        timestamp: now,
        ...actorStamp,
        note: changes.length > 0 ? changes.join('; ') : 'Order items updated',
      });
    }

    // ── Customization edit resolution (owner Q19, 2026-10-23) ──
    // Per dto line: an explicit `customization` selection re-resolves
    // against the product's current definition (an empty selection
    // clears); an ABSENT key preserves the stored snapshot, rescaling
    // per-unit amounts when only the quantity changed. A resolved
    // snapshot that differs from the stored one is a customization
    // CHANGE and is locked once the order reaches Packed.
    const editCustomizations = new Map<
      NonNullable<typeof dto.items>[number],
      {
        snapshot: CustomizationSnapshot | null;
        addonAmount: number;
        addonCostAmount: number;
      }
    >();
    if (dto.items !== undefined) {
      const oldByKey = new Map<string, (typeof order.items)[number]>();
      for (const old of order.items) {
        const key = old.variantId || old.productId || old.id;
        if (!oldByKey.has(key)) oldByKey.set(key, old);
      }
      if (dto.items.some((i) => i.customization !== undefined)) {
        this.customizationService.assertEnabled();
      }
      const defProductIds = new Set<string>();
      for (const i of dto.items)
        if (i.productId) defProductIds.add(i.productId);
      const variantParents = new Map<string, string>();
      const variantOnly = dto.items.filter((i) => !i.productId && i.variantId);
      if (variantOnly.length > 0) {
        const vars = await this.prisma.productVariant.findMany({
          where: { id: { in: variantOnly.map((i) => i.variantId!) } },
          select: { id: true, productId: true },
        });
        for (const v of vars) {
          variantParents.set(v.id, v.productId);
          defProductIds.add(v.productId);
        }
      }
      const defProducts =
        defProductIds.size > 0
          ? await this.prisma.product.findMany({
              where: { id: { in: [...defProductIds] } },
              select: { id: true, name: true, customizations: true },
            })
          : [];
      const defMap = new Map(defProducts.map((p) => [p.id, p]));
      let customizationChanged = false;
      for (const item of dto.items) {
        const key = item.variantId || item.productId || '';
        const old = oldByKey.get(key);
        const oldSnapshot =
          (old?.customization as CustomizationSnapshot | null) ?? null;
        if (item.customization !== undefined) {
          if (item.comboId) {
            throw new BadRequestException(
              'Combos do not support customization',
            );
          }
          const ownerId =
            item.productId ?? variantParents.get(item.variantId ?? '');
          const owner = ownerId ? defMap.get(ownerId) : undefined;
          const resolved =
            !item.customization.groups || item.customization.groups.length === 0
              ? { snapshot: null, addonAmount: 0, addonCostAmount: 0 }
              : this.customizationService.resolveSelection({
                  definition: owner?.customizations ?? null,
                  selection: item.customization,
                  quantity: item.quantity,
                  productName: owner?.name ?? item.productId ?? 'product',
                });
          if (
            JSON.stringify(resolved.snapshot) !== JSON.stringify(oldSnapshot)
          ) {
            customizationChanged = true;
          }
          editCustomizations.set(item, resolved);
        } else if (oldSnapshot && hasCustomization(oldSnapshot)) {
          editCustomizations.set(item, {
            snapshot: oldSnapshot,
            ...this.customizationService.totalsFromSnapshot(
              oldSnapshot,
              item.quantity,
            ),
          });
        }
      }
      if (customizationChanged) {
        this.assertCustomizationEditable(order.status?.name);
      }
    }

    const currentItems =
      dto.items !== undefined
        ? dto.items.map((i) => ({
            price: i.price,
            quantity: i.quantity,
            addonAmount: editCustomizations.get(i)?.addonAmount ?? 0,
          }))
        : order.items.map((i) => ({
            price: Number(i.price),
            quantity: i.quantity,
            addonAmount: Number(i.addonAmount ?? 0),
          }));
    const shipping =
      dto.shippingCharge !== undefined
        ? Number(dto.shippingCharge)
        : Number(order.shippingCharge);
    const discount =
      dto.discount !== undefined
        ? Number(dto.discount)
        : Number(order.discount);
    const discountType = dto.discountType || order.discountType || 'flat';
    const { subtotal, total } = this.recalculate(
      currentItems,
      shipping,
      discount,
      discountType,
    );
    data.subtotal = subtotal;
    data.total = total;
    data.timeline = timeline;

    if (dto.shippingCharge !== undefined && data.shippingCharge === undefined)
      data.shippingCharge = dto.shippingCharge;
    if (dto.shippingCost !== undefined) {
      const costFields = resolveShippingCostFields(dto);
      data.shippingCost = costFields.shippingCost;
      data.shippingCostSource = costFields.shippingCostSource;
      timeline.push({
        type: 'fulfillment-cost',
        // Internal cost figure — private even though neighbouring
        // customer-facing charge entries are public.
        visibility: 'private',
        timestamp: now,
        ...actorStamp,
        oldValue:
          order.shippingCost === null ? null : Number(order.shippingCost),
        newValue: costFields.shippingCost,
        shippingCostSource: costFields.shippingCostSource,
        note:
          costFields.shippingCost === null
            ? 'Fulfillment cost cleared (not recorded)'
            : `Fulfillment cost: ৳${costFields.shippingCost} (${costFields.shippingCostSource})`,
      });
    }
    if (dto.selectedShippingOptionId !== undefined)
      data.selectedShippingOptionId = dto.selectedShippingOptionId || null;
    if (dto.discount !== undefined) data.discount = dto.discount;
    if (dto.discountType !== undefined) data.discountType = dto.discountType;
    if (dto.customerNotes !== undefined) data.customerNotes = dto.customerNotes;
    if (dto.officeNotes !== undefined) data.officeNotes = dto.officeNotes;
    if (dto.shippingAddress !== undefined)
      data.shippingAddress = dto.shippingAddress;
    // Billing is an INDEPENDENT order-owned snapshot. Supplying it never
    // derives, clears, or overwrites the shipping snapshot, and omitting it
    // leaves the stored billing value exactly as it was — an absent key is not
    // an instruction to "fall back to shipping".
    if (dto.billingAddress !== undefined)
      data.billingAddress = dto.billingAddress;

    // First manual mutation takes ownership; an existing assignment is preserved.
    if (shouldAutoAssign(opts?.userId, order.assignedToId)) {
      data.assignedToId = opts!.userId;
      data.assignedAt = new Date();
    }

    // Packet23-B 'orders.update': only the slice whose Prisma
    // tx is the single order-row write (items absent = no
    // stock re-reserve; customerInfo absent = no profile/
    // phone legs; paymentOptionType absent = no payment-row
    // legs; gateway/account/partial without it are ignored
    // on both paths). Totals recomputed exact in-tx.
    const drizzleUpdate =
      dto.items === undefined &&
      dto.customerInfo === undefined &&
      dto.paymentOptionType === undefined
        ? this.drizzleHarder('orders.update')
        : null;
    if (drizzleUpdate) {
      const updated = await drizzleUpdate.repository.updateOrderHarder(
        drizzleUpdate.tenantId,
        id,
        {
          timeline,
          ...(dto.shippingCharge !== undefined
            ? { shippingCharge: String(dto.shippingCharge) }
            : {}),
          ...(data.shippingChargeOverridden !== undefined
            ? { shippingChargeOverridden: data.shippingChargeOverridden }
            : {}),
          ...(dto.selectedShippingOptionId !== undefined
            ? { selectedShippingOptionId: dto.selectedShippingOptionId || null }
            : {}),
          ...(dto.discount !== undefined
            ? { discount: String(dto.discount) }
            : {}),
          ...(dto.discountType !== undefined
            ? { discountType: dto.discountType }
            : {}),
          ...(dto.customerNotes !== undefined
            ? { customerNotes: dto.customerNotes }
            : {}),
          ...(dto.officeNotes !== undefined
            ? { officeNotes: dto.officeNotes }
            : {}),
          ...(dto.shippingAddress !== undefined
            ? { shippingAddress: dto.shippingAddress }
            : {}),
          ...(dto.billingAddress !== undefined
            ? { billingAddress: dto.billingAddress }
            : {}),
          ...(dto.shippingCost !== undefined
            ? {
                shippingCost:
                  data.shippingCost === null ? null : String(data.shippingCost),
                shippingCostSource: data.shippingCostSource,
              }
            : {}),
          ...(data.assignedToId !== undefined
            ? { assignedToId: data.assignedToId, assignedAt: data.assignedAt }
            : {}),
        },
      );
      await this.invalidateAnalytics();
      await this.refreshCodAlert(id);
      await this.postJournalForOrderPayments(id);
      return updated;
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      if (dto.items !== undefined) {
        // Release old items via router
        for (const item of order.items) {
          if (item.comboId) {
            // Release managed stock from each combo component snapshot
            const snapshots = await tx.orderItemComboComponent.findMany({
              where: { orderItemId: item.id },
              include: { product: true },
            });
            for (const snap of snapshots) {
              if (snap.managedStockReserved && !snap.managedStockDeducted) {
                await this.stockService.operate('release', {
                  productId: snap.productId,
                  variantId: snap.variantId ?? undefined,
                  quantity: snap.totalQuantity,
                  reference: `Order update release: ${order.displayId}`,
                  performedBy: 'system',
                  tx,
                });
              }
              // Physical reservation release (if any ACTIVE cycle reservation)
              // Cascade will delete ComboComponentPhysicalReservation when item is deleted,
              // but we must release the physicalInventory.reservedQuantity first
              const activePhysRes =
                await tx.comboComponentPhysicalReservation.findFirst({
                  where: { componentId: snap.id, status: 'ACTIVE' },
                  include: { allocations: true },
                });
              if (activePhysRes) {
                for (const alloc of activePhysRes.allocations) {
                  await tx.physicalInventory.update({
                    where: { id: alloc.physicalInventoryId },
                    data: { reservedQuantity: { decrement: alloc.quantity } },
                  });
                }
                await tx.comboComponentPhysicalReservation.update({
                  where: { id: activePhysRes.id },
                  data: { status: 'RELEASED' },
                });
              }
            }
          } else {
            const itemAny = item as any;
            // Skip managed stock release if already deducted (avoids double-decrement of reservedStock).
            // Physical reservation release (pi:'release') is safe either way — handles CONSUMED skip.
            if (!itemAny.managedStockDeducted) {
              await this.resolveAndApplyStock(
                'release',
                item.productId,
                item.variantId,
                item.quantity,
                order.displayId,
                tx,
                {
                  orderId: id,
                  orderItemId: item.id,
                },
              );
            }
          }
        }

        await tx.orderItem.deleteMany({ where: { orderId: id } });
        await tx.orderItem.createMany({
          data: dto.items.map((i) => {
            const resolved = editCustomizations.get(i);
            if (i.isManual) {
              // Manual line recreate (Workstream C): an explicit `cost` in
              // the payload wins; without one, a same-named existing manual
              // line keeps its frozen cost (an untouched line must not lose
              // its 'actual' cost — or gain a fake one — just because the
              // order was edited); a brand-new cost-less line falls back to
              // the decision-4 rule (costSnapshot = price, 'not_set').
              let costFields: { costSnapshot: number; costType: string };
              if (i.cost !== undefined && i.cost !== null) {
                costFields = this.manualCostFields(i);
              } else {
                const prior = (order.items as any[]).find(
                  (o) =>
                    o.isManual &&
                    (o.manualName ?? '').trim().toLowerCase() ===
                      (i.manualName ?? '').trim().toLowerCase(),
                );
                costFields =
                  prior &&
                  prior.costSnapshot !== null &&
                  prior.costSnapshot !== undefined
                    ? {
                        costSnapshot: Number(prior.costSnapshot),
                        costType: prior.costType ?? 'not_set',
                      }
                    : this.manualCostFields(i);
              }
              return {
                orderId: id,
                productId: null,
                variantId: null,
                comboId: null,
                comboSelection: undefined,
                quantity: i.quantity,
                price: i.price,
                isManual: true,
                manualName: (i.manualName ?? '').trim(),
                costSnapshot: costFields.costSnapshot,
                costType: costFields.costType,
                customization: undefined,
                addonAmount: undefined,
                addonCostAmount: undefined,
              };
            }
            return {
              orderId: id,
              productId: i.productId,
              variantId: i.variantId,
              comboId: i.comboId,
              comboSelection: i.comboSelection || undefined,
              quantity: i.quantity,
              price: i.price,
              customization: (resolved?.snapshot ?? undefined) as
                Prisma.InputJsonValue | undefined,
              addonAmount: resolved?.addonAmount ?? undefined,
              addonCostAmount: resolved?.addonCostAmount ?? undefined,
            };
          }),
        });

        const newItems = await tx.orderItem.findMany({
          where: { orderId: id },
        });

        // Reserve stock for new items
        const newProductIds = Array.from(
          new Set(
            dto.items.filter((i) => i.productId).map((i) => i.productId!),
          ),
        );
        if (newProductIds.length > 0) {
          const newProducts = await tx.product.findMany({
            where: { id: { in: newProductIds } },
            select: {
              id: true,
              availabilityMode: true,
              name: true,
              type: true,
              managedStockQuantity: true,
              reservedStock: true,
            },
          });
          const outOfStock = newProducts.find(
            (p) => p.availabilityMode === 'ALWAYS_OUT_OF_STOCK',
          );
          if (outOfStock) {
            throw new BadRequestException(
              `Product "${outOfStock.name}" is out of stock and cannot be ordered`,
            );
          }
          // Managed-stock gate for direct product/variant lines (combos are
          // validated component-by-component in the reserve loop below).
          const newVariantIds = Array.from(
            new Set(
              dto.items
                .filter((i) => i.variantId && !i.comboId)
                .map((i) => i.variantId!),
            ),
          );
          const newVariants =
            newVariantIds.length > 0
              ? await tx.productVariant.findMany({
                  where: { id: { in: newVariantIds } },
                  select: {
                    id: true,
                    managedStockQuantity: true,
                    reservedStock: true,
                  },
                })
              : [];
          const newVariantMap = new Map(newVariants.map((v) => [v.id, v]));
          const newProductMap = new Map(newProducts.map((p) => [p.id, p]));
          // Cumulative per product/variant, like create: duplicate lines
          // for the same product must be judged on their SUM — per-line
          // checks each pass against the same pool while the sum oversells
          // (live-proven on staging 2026-11-03). The old lines were already
          // released above, so the counters are the right baseline.
          const managedDemand = new Map<string, number>();
          for (const item of dto.items) {
            if (item.comboId) continue;
            const p = newProductMap.get(item.productId ?? '');
            if (!p) continue;
            if (item.variantId) {
              const v = newVariantMap.get(item.variantId);
              const total =
                (managedDemand.get(`v:${item.variantId}`) ?? 0) + item.quantity;
              managedDemand.set(`v:${item.variantId}`, total);
              this.assertManagedAvailability({
                name: p.name,
                availabilityMode: p.availabilityMode,
                managedStockQuantity: v?.managedStockQuantity ?? 0,
                reservedStock: v?.reservedStock ?? 0,
                quantity: total,
              });
            } else {
              const total =
                (managedDemand.get(`p:${item.productId}`) ?? 0) + item.quantity;
              managedDemand.set(`p:${item.productId}`, total);
              this.assertManagedAvailability({
                name: p.name,
                availabilityMode: p.availabilityMode,
                managedStockQuantity: p.managedStockQuantity ?? 0,
                reservedStock: p.reservedStock ?? 0,
                quantity: total,
              });
            }
          }
        }

        // Reserve stock for new items via router. Each submitted line is
        // paired with a DISTINCT recreated row (queue per product/variant/
        // combo key): a plain find() returns the first match every time, so
        // duplicate lines used to share one row's id — the second line's
        // reserve was swallowed by the orderItemId-keyed reservation while
        // a later release (which iterates the real rows) released both,
        // drifting the reserved counter (live-proven 2026-11-03).
        const newItemQueues = new Map<string, typeof newItems>();
        for (const ni of newItems) {
          const key = ni.comboId
            ? `c:${ni.comboId}`
            : `p:${ni.productId}|${ni.variantId ?? ''}`;
          const queue = newItemQueues.get(key);
          if (queue) queue.push(ni);
          else newItemQueues.set(key, [ni]);
        }
        for (const item of dto.items) {
          // Manual lines SKIP stock reservation (Workstream C).
          if (item.isManual) continue;
          const key = item.comboId
            ? `c:${item.comboId}`
            : `p:${item.productId}|${item.variantId ?? ''}`;
          const newItem = newItemQueues.get(key)?.shift();

          if (item.comboId && newItem) {
            const combo = await tx.combo.findFirst({
              where: { id: item.comboId },
              include: { items: true },
            });
            if (combo) {
              for (const ci of combo.items) {
                const resolvedVariantId =
                  ci.variantId ||
                  (item.comboSelection as Record<string, string> | null)?.[
                    ci.productId
                  ] ||
                  null;
                const unitQty = ci.quantity;
                const totalQty = unitQty * item.quantity;

                const snapshot = await tx.orderItemComboComponent.create({
                  data: {
                    orderItemId: newItem.id,
                    comboItemId: ci.id,
                    productId: ci.productId,
                    variantId: resolvedVariantId,
                    unitQuantity: unitQty,
                    totalQuantity: totalQty,
                    managedStockReserved: false,
                    managedStockDeducted: false,
                  },
                  include: { product: true },
                });

                // variantId on combo components is a plain string (not an FK),
                // so fetch the resolved variant for the managed-stock gate.
                const compVariant = snapshot.variantId
                  ? await tx.productVariant.findFirst({
                      where: { id: snapshot.variantId },
                      select: {
                        managedStockQuantity: true,
                        reservedStock: true,
                      },
                    })
                  : null;

                if (
                  snapshot.product.availabilityMode === 'MANAGED_STOCK' &&
                  snapshot.product.manageStock
                ) {
                  // Managed-stock gate BEFORE reserving, so a zero/negative
                  // stock component fails the whole edit atomically.
                  this.assertManagedAvailability({
                    name: snapshot.product.name,
                    availabilityMode: 'MANAGED_STOCK',
                    managedStockQuantity:
                      compVariant?.managedStockQuantity ??
                      snapshot.product.managedStockQuantity ??
                      0,
                    reservedStock:
                      compVariant?.reservedStock ??
                      snapshot.product.reservedStock ??
                      0,
                    quantity: snapshot.totalQuantity,
                  });
                  await this.stockService.operate('reserve', {
                    productId: snapshot.productId,
                    variantId: snapshot.variantId ?? undefined,
                    quantity: snapshot.totalQuantity,
                    reference: `Order update reserve: ${order.displayId}`,
                    performedBy: 'system',
                    tx,
                  });
                  await tx.orderItemComboComponent.update({
                    where: { id: snapshot.id },
                    data: { managedStockReserved: true },
                  });
                }

                // Physical reservation for INVENTORY_CONTROLLED combo components at order update
                if (
                  snapshot.product.availabilityMode === 'INVENTORY_CONTROLLED'
                ) {
                  const imEnabled =
                    await this.stockRouter.isInventoryManagementEnabled();
                  if (imEnabled) {
                    const decision = this.stockRouter.resolve(
                      snapshot.product.availabilityMode,
                      'reserve',
                      imEnabled,
                      snapshot.product.syncManagedStock ?? undefined,
                    );
                    if (decision.pi === 'allocate') {
                      let cycle = await tx.orderStockCycle.findFirst({
                        where: { orderId: id, status: 'ACTIVE' },
                      });
                      if (!cycle) {
                        cycle = await tx.orderStockCycle.create({
                          data: { orderId: id, status: 'ACTIVE' },
                        });
                      }

                      // Availability SUMMED across bin rows per warehouse,
                      // candidates in preference order (product warehouse
                      // first) — same shape as the create site and the
                      // allocate branch of resolveAndApplyStock. The old
                      // pinned single-row check read split stock as
                      // unavailable and silently skipped the reservation
                      // when the pinned warehouse had no row.
                      const availability =
                        await this.physicalAvailabilityByWarehouse(
                          tx,
                          snapshot.productId,
                          snapshot.variantId,
                        );
                      const chosenWh = this.choosePhysicalWarehouse(
                        availability.byWarehouse,
                        snapshot.product.warehouseId,
                        snapshot.totalQuantity,
                      );
                      if (!chosenWh) {
                        throw new BadRequestException(
                          `Insufficient physical stock for "${snapshot.product.name}" in combo. Available: ${availability.totalAvailable}, needed: ${snapshot.totalQuantity}.`,
                        );
                      }
                      await this.stockService.reservePhysicalAllocated({
                        orderId: id,
                        cycleId: cycle.id,
                        comboComponentId: snapshot.id,
                        productId: snapshot.productId,
                        variantId: snapshot.variantId ?? undefined,
                        warehouseId: chosenWh,
                        quantity: snapshot.totalQuantity,
                        tx,
                      });
                    }
                  }
                }
              }
            }
          } else if (newItem) {
            await this.resolveAndApplyStock(
              'reserve',
              item.productId,
              item.variantId,
              item.quantity,
              order.displayId,
              tx,
              {
                orderId: id,
                orderItemId: newItem.id,
              },
            );
          }
        }
      }

      if (dto.customerInfo) {
        // TWO SEPARATE OWNERSHIP OPERATIONS, deliberately independent:
        //
        //  1. The ORDER's own historical snapshot — always corrected. This is
        //     order-owned data; staff correcting an order is a sanctioned
        //     mutation of the order record, not a rewrite of history.
        //  2. The CANONICAL customer profile — only when staff explicitly opt
        //     in with `updateCustomerProfile: true`. This is customer-owned.
        //
        // Previously one blanket `customerProfile.update` did both, so
        // correcting a single order silently rewrote the real person's
        // canonical identity. The two are now separable and the profile write
        // is strictly partial.

        // IMPORTANT: `order.customerId` references a CustomerProfile row, NOT a
        // UserProfile. Editing order customer info must only ever touch
        // CustomerProfile (what Order.customer relation reads) — never
        // UserProfile, which would accidentally overwrite a logged-in staff
        // member's own identity when ids collide across the two tables.
        const firstName = dto.customerInfo.firstName;
        const lastName = dto.customerInfo.lastName;
        const nameProvided = firstName !== undefined || lastName !== undefined;
        const nextFirstName = nameProvided
          ? String(firstName ?? '').trim()
          : undefined;
        const nextLastName = nameProvided
          ? String(lastName ?? '').trim()
          : undefined;

        // ---- Operation 2: canonical profile, opt-in only, strictly partial ----
        // Requires an existing profile link. A guest order has no
        // CustomerProfile row, and editing one order must never fabricate one —
        // that would silently merge two identities. Guests keep their edit on
        // the order-owned snapshot below and nothing more.
        if (order.customerId && dto.updateCustomerProfile) {
          const customerData: Record<string, string> = {};
          // Only an explicitly supplied name pair writes a name. Omitting the
          // field preserves the stored value rather than blanking it.
          if (nameProvided) {
            const full = [nextFirstName, nextLastName]
              .filter(Boolean)
              .join(' ');
            if (full) customerData.name = full;
          }
          if (dto.customerInfo.phoneNumber !== undefined) {
            const normalized = normalizePhone(dto.customerInfo.phoneNumber);
            if (!normalized) {
              throw new BadRequestException('Invalid phone number');
            }
            const phoneOwner = await tx.customerProfile.findFirst({
              where: { phone: normalized, id: { not: order.customerId } },
              select: { id: true },
            });
            if (phoneOwner) {
              throw new ConflictException(
                'This phone number is already registered to another customer.',
              );
            }
            customerData.phone = normalized;
          }
          if (dto.customerInfo.email !== undefined) {
            const email = String(dto.customerInfo.email).trim();
            if (email) customerData.email = email;
          }
          if (Object.keys(customerData).length > 0) {
            await tx.customerProfile.update({
              where: { id: order.customerId },
              data: customerData,
            });
          }
        }

        // ---- Operation 1: the order's own snapshot, always corrected ----
        const snapshotUpdate: Record<string, string | null> = {};
        if (nameProvided) {
          snapshotUpdate.customerFirstName = nextFirstName || null;
          snapshotUpdate.customerLastName = nextLastName || null;
        }
        if (dto.customerInfo.email !== undefined) {
          snapshotUpdate.customerEmail =
            String(dto.customerInfo.email).trim() || null;
        }
        if (dto.customerInfo.phoneNumber !== undefined) {
          snapshotUpdate.customerPhone =
            normalizePhone(dto.customerInfo.phoneNumber) || null;
        }
        if (dto.customerInfo.secondaryPhone !== undefined) {
          // Secondary contact number (staff-entered, optional): normalized,
          // stored on the order snapshot and linked via CustomerPhone.
          // Owned by ANOTHER customer → 409 refuse (never merge). Null/blank
          // clears it. A secondary equal to the primary is redundant.
          const rawInput = dto.customerInfo.secondaryPhone;
          const rawSecondary = rawInput == null ? '' : String(rawInput).trim();
          const normalizedSecondary = rawSecondary
            ? normalizePhone(rawSecondary)
            : null;
          if (rawSecondary && !normalizedSecondary) {
            throw new BadRequestException(
              'Invalid secondary phone number format. Use 01XXXXXXXXX or +8801XXXXXXXXX.',
            );
          }
          const primaryPhone =
            (dto.customerInfo.phoneNumber !== undefined
              ? normalizePhone(dto.customerInfo.phoneNumber)
              : null) ||
            order.customerPhone ||
            (!order.customerId ? order.guestPhone : null);
          if (normalizedSecondary && normalizedSecondary === primaryPhone) {
            data.secondaryPhone = null;
          } else {
            data.secondaryPhone = normalizedSecondary;
          }
          if (normalizedSecondary && order.customerId) {
            const owner = await tx.customerPhone.findFirst({
              where: { phone: normalizedSecondary },
              select: { customerProfileId: true },
            });
            if (owner && owner.customerProfileId !== order.customerId) {
              throw new ConflictException(
                'This phone number is already linked to another customer.',
              );
            }
            if (!owner) {
              await tx.customerPhone.create({
                data: {
                  customerProfileId: order.customerId,
                  phone: normalizedSecondary,
                  source: 'secondary',
                },
              });
            }
          }
        }
        // Written directly (not via `?? undefined`, which silently dropped an
        // intentional blank) so an explicit correction is always persisted.
        if (Object.keys(snapshotUpdate).length > 0) {
          Object.assign(data, snapshotUpdate);
        }

        // Guest orders carry no CustomerProfile, so several readers still fall back
        // to the legacy guest* columns. Correct them alongside the snapshot or
        // the same correction would read differently depending on which column
        // the caller looks at. NOTE: Order has no `guestEmail` — email lives
        // only in `customerEmail`, which the snapshot block above already sets.
        if (!order.customerId) {
          if (nameProvided) {
            const full = [nextFirstName, nextLastName]
              .filter(Boolean)
              .join(' ');
            data.guestName = full || null;
          }
          if (dto.customerInfo.phoneNumber !== undefined) {
            const normalized = normalizePhone(dto.customerInfo.phoneNumber);
            data.guestPhone = normalized || null;
          }
        }
      }

      // Payment editing — mirrors create() semantics so staff can switch
      // COD ↔ full online payment ↔ partial payment and pick the gateway.
      // Money already collected is a FACT: PAID rows are never rewritten.
      // The editable surface is the outstanding balance row only.
      // (Test doubles predate the aggregate call — the optional chain keeps
      // them green; production Prisma always has aggregate.)
      const paidAgg =
        typeof tx.payment?.aggregate === 'function'
          ? await tx.payment.aggregate({
              _sum: { amount: true },
              where: { orderId: id, status: PaymentStatus.PAID },
            })
          : null;
      const collectedPaid = Number(paidAgg?._sum?.amount || 0);
      const orderTotal = Number(data.total ?? order.total);
      if (dto.paymentOptionType) {
        // Effective advance for PARTIAL edits: an untouched amount field
        // keeps the stored advance (a no-op save must not move money).
        const advance =
          dto.paymentOptionType === 'PARTIAL_PAYMENT'
            ? dto.partialAmount !== undefined
              ? Number(dto.partialAmount)
              : Number(order.partialAmount || 0)
            : 0;
        if (dto.paymentOptionType === 'PARTIAL_PAYMENT') {
          if (
            dto.partialAmount !== undefined &&
            (dto.partialAmount <= 0 || dto.partialAmount > orderTotal)
          ) {
            throw new BadRequestException(
              'Partial payment amount must be greater than 0 and not exceed the order total',
            );
          }
          if (advance < collectedPaid) {
            throw new BadRequestException(
              `৳${collectedPaid} is already collected on this order — record a refund to lower the advance below it.`,
            );
          }
          data.partialAmount =
            dto.partialAmount !== undefined
              ? dto.partialAmount
              : order.partialAmount;
        } else if (
          collectedPaid > 0 &&
          dto.paymentOptionType !== order.paymentOptionType
        ) {
          // Leaving PARTIAL (or any mode) with collected money would strand
          // the PAID rows against a contradictory status — refund first.
          throw new BadRequestException(
            `৳${collectedPaid} is already collected on this order — record a refund before changing the payment mode.`,
          );
        } else {
          // Non-partial mode (and we got past the collected-money guard):
          // no advance lives on the order.
          data.partialAmount = null;
        }
        data.paymentOptionType = dto.paymentOptionType;
        if (dto.paymentOptionType === 'PARTIAL_PAYMENT' && collectedPaid > 0) {
          // Collected money stays collected: status follows the rows, not
          // the mode switch.
          data.paymentStatus =
            collectedPaid >= orderTotal
              ? PaymentStatus.PAID
              : PaymentStatus.PARTIAL_PAID;
        } else {
          data.paymentStatus =
            dto.paymentOptionType === 'CASH_ON_DELIVERY'
              ? PaymentStatus.UNPAID
              : PaymentStatus.PAYMENT_PENDING;
        }
        // data.partialAmount preserved above for untouched partial edits.
        data.timeline = [
          ...timeline,
          {
            type: 'payment',
            visibility: 'public',
            timestamp: now,
            ...actorStamp,
            note: `Payment updated to ${dto.paymentOptionType.replace(/_/g, ' ').toLowerCase()}${dto.gatewayCode ? ` via ${dto.gatewayCode}` : ''}${dto.paymentOptionType === 'PARTIAL_PAYMENT' && dto.partialAmount ? ` (৳${dto.partialAmount})` : ''}.`,
          },
        ];

        // The editable row is the OUTSTANDING balance (total − advance),
        // never the advance itself: collected money is already a fact.
        const paymentAmount =
          dto.paymentOptionType === 'PARTIAL_PAYMENT'
            ? Math.max(0, orderTotal - advance)
            : Number(data.total ?? order.total);
        const gatewayCode =
          dto.gatewayCode ||
          (dto.paymentOptionType === 'CASH_ON_DELIVERY' ? 'cash' : undefined);
        if (gatewayCode) {
          // Part 3: staff order edit is a staff payment write path. Validate
          // a supplied code against config and resolve the account to stamp
          // (explicit id wins; otherwise the gateway mapping).
          const gateway = dto.gatewayCode
            ? await requireConfiguredGateway(tx as any, dto.gatewayCode)
            : await findConfiguredGateway(tx as any, gatewayCode);
          const nextAccountId = await resolvePaymentAccountId(tx as any, {
            accountId: dto.accountId,
            gatewayAccountId: gateway?.accountId,
          });
          // Update the earliest non-finalized payment row rather than piling
          // up duplicates; only create when the order has no payment row yet.
          const existing = await tx.payment.findFirst({
            where: {
              orderId: id,
              status: {
                notIn: [
                  PaymentStatus.PAID,
                  PaymentStatus.PARTIAL_PAID,
                  PaymentStatus.REFUNDED,
                  PaymentStatus.PARTIAL_REFUNDED,
                  PaymentStatus.CANCELLED,
                  // D-C: legacy cash/UNPAID placeholders are VOID-marked, never
                  // money — skip them like every other terminal row.
                  PaymentStatus.VOID,
                ],
              },
            },
            orderBy: { createdAt: 'asc' },
          });
          if (existing) {
            if (paymentAmount <= 0) {
              // Append-only ledger: NEVER delete. The lingering balance row
              // is neutralized by a full-reversal correction row (negative of
              // the original) with a reason — an INSERT, so no S2 gate.
              const actor =
                opts?.userId != null ? `staff:${opts.userId}` : null;
              await tx.payment.create({
                data: {
                  orderId: id,
                  gatewayCode: existing.gatewayCode,
                  amount: -Number(existing.amount),
                  accountId: existing.accountId,
                  status: existing.status,
                  notes: `Reversal of payment ${existing.id}: advance covers the full bill — auto-reversal entry, original row retained.`,
                  recordedBy: actor,
                  submittedBy: actor,
                  recordedAt: new Date(),
                },
              });
            } else {
              const amountChanged = Number(existing.amount) !== paymentAmount;
              const gatewayChanged = existing.gatewayCode !== gatewayCode;
              const accountChanged =
                dto.accountId !== undefined &&
                (dto.accountId ?? null) !== (existing.accountId ?? null);
              if (amountChanged || gatewayChanged || accountChanged) {
                // S2 gate (default OFF): direct amount/account edits are
                // forbidden — staff record a correction entry instead.
                // D (owner-locked): resolve for the row's gateway — a
                // per-gateway tri-state override wins over the global default.
                const paymentSettings = await resolveEffectivePaymentSettings(
                  tx as any,
                  existing.gatewayCode,
                );
                if (!paymentSettings.editAllowed) {
                  throw new ForbiddenException(
                    'Payment editing is disabled — record a correction entry instead',
                  );
                }
                const oldRow = {
                  gatewayCode: existing.gatewayCode,
                  amount: Number(existing.amount),
                  status: existing.status,
                  accountId: existing.accountId ?? null,
                };
                const newStatus =
                  gatewayCode === 'cash'
                    ? PaymentStatus.UNPAID
                    : PaymentStatus.PENDING;
                await tx.payment.update({
                  where: { id: existing.id },
                  data: {
                    gatewayCode,
                    amount: paymentAmount,
                    status: newStatus,
                    ...(gatewayChanged || dto.accountId !== undefined
                      ? { accountId: nextAccountId }
                      : {}),
                  },
                });
                // S2-ON direct edits stay auditable: append old → new + by.
                // The actor is the staff EMAIL (the timeline convention);
                // the note no longer embeds the raw actor value — the
                // entry's performedBy/by fields carry it and the admin
                // renders the name badge from them.
                const editedBy = opts?.performedBy ?? opts?.userId ?? 'staff';
                data.timeline = [
                  ...((data.timeline as any[]) ?? timeline),
                  {
                    type: 'payment',
                    visibility: 'internal',
                    timestamp: now,
                    performedBy: editedBy,
                    note: `Payment row edited ৳${oldRow.amount} → ৳${paymentAmount} (${oldRow.gatewayCode} → ${gatewayCode}).`,
                    old: oldRow,
                    new: {
                      gatewayCode,
                      amount: paymentAmount,
                      status: newStatus,
                      accountId: nextAccountId,
                    },
                    by: editedBy,
                    at: now,
                  },
                ];
              }
              // No-op save (identical amount + gateway): leave the row
              // untouched — no write, no audit, no 403.
            }
          } else {
            const paidRows = await tx.payment.count({
              where: { orderId: id, status: PaymentStatus.PAID },
            });
            if (paidRows > 0) {
              throw new BadRequestException(
                'Payment was already completed — change the gateway via a refund instead of editing the order',
              );
            }
            // D-C actuals-only ledger: switching the method with no money
            // received records nothing — no UNPAID/PENDING placeholder. The
            // due stays derived (total − ΣPAID); real money enters via the
            // payment endpoints.
          }
        }
      }

      return tx.order.update({
        where: { id },
        data,
        include: {
          customer: {
            select: {
              id: true,
              name: true,
              email: true,
              phone: true,
            },
          },
          status: true,
          shipment: true,
          assignee: { select: { id: true, firstName: true, lastName: true } },
          items: {
            include: {
              product: {
                select: { id: true, name: true, images: true, slug: true },
              },
            },
          },
          payments: true,
          dispatches: { orderBy: { createdAt: 'desc' } },
        },
      });
    });
    await this.invalidateAnalytics();
    // Order edit changes the collectable (total/shipping/discount) — refresh
    // the post-dispatch COD alert (Feature A, resilient no-op if no dispatch).
    await this.refreshCodAlert(id);
    // Phase 2: an edit may record or neutralize a payment row — reconcile its
    // journal (post for PAID, compensate for anything that stopped being PAID).
    await this.postJournalForOrderPayments(id);
    return updated;
  }

  async addNote(
    orderId: string,
    note: string,
    visibility: 'public' | 'private',
    userId: string,
    performedBy?: string,
  ) {
    const dw = this.drizzleWrite();
    if (dw) {
      const updated = await dw.repository.addOrderNote(dw.tenantId, orderId, {
        type: 'note',
        visibility,
        timestamp: new Date().toISOString(),
        note,
        performedBy: performedBy || userId,
      });
      if (!updated) throw new NotFoundException('Order not found');
      return updated;
    }
    const order = await this.prisma.order.findFirst({
      where: { id: orderId },
    });
    if (!order || order.trashedAt)
      throw new NotFoundException('Order not found');

    const timeline = [
      ...this.parseTimeline(order.timeline),
      {
        type: 'note',
        visibility,
        timestamp: new Date().toISOString(),
        note,
        performedBy: performedBy || userId,
      },
    ];

    return this.prisma.order.update({
      where: { id: orderId },
      data: { timeline: timeline as any },
      include: {
        status: true,
        customer: { select: { id: true, name: true } },
      },
    });
  }

  /**
   * Optional `tx` lets a caller compose this status change into a larger
   * transaction (the packing workspace couples it with releasing the order's
   * packing lock, which must not be left behind if the status write fails).
   * When omitted the method runs in its own transaction, as before.
   */
  /**
   * Task 9 (D5) cancel/refund gate — single source of truth, shared with
   * refunds.service: outstanding = netPaid − legacyRefunded, where netPaid is
   * Σ signed PAID payment rows (Task 5 negative corrections included) and
   * legacyRefunded is Σ approved/completed Refund rows with method NULL
   * (recorded before ledger mirroring; every new-flow refund carries method
   * + a matching negative payment row, so counting new rows here would
   * double-count — they are counted via the ledger instead).
   */
  private async outstandingRefundableBalance(
    orderId: string,
    client?: Prisma.TransactionClient,
  ): Promise<number> {
    const db = client ?? this.prisma;
    const [paidAgg, legacyAgg] = await Promise.all([
      db.payment.aggregate({
        where: { orderId, status: 'PAID' },
        _sum: { amount: true },
      }),
      db.refund.aggregate({
        where: {
          orderId,
          status: { in: ['approved', 'completed'] },
          method: null,
        },
        _sum: { amount: true },
      }),
    ]);
    const netPaid = Number((paidAgg as any)?._sum?.amount || 0);
    const legacyRefunded = Number((legacyAgg as any)?._sum?.amount || 0);
    return netPaid - legacyRefunded;
  }

  /**
   * Stable client contract: the admin matches `code` — never the message
   * text — to deep-link into the refund flow (see $id.tsx statusMut.onError).
   */
  static readonly CANCEL_REQUIRES_REFUND_CODE = 'CANCEL_REQUIRES_REFUND';

  private cancelBlockedMessage(outstanding: number): string {
    return (
      `This order has an outstanding paid balance of ${outstanding}. ` +
      `Record a refund first (the refund flow can cancel atomically via its ` +
      `cancel option), then cancel.`
    );
  }

  private async assertNoOutstandingForCancel(orderId: string): Promise<void> {
    const outstanding = await this.outstandingRefundableBalance(orderId);
    if (outstanding > 0) {
      throw new BadRequestException({
        message: this.cancelBlockedMessage(outstanding),
        code: OrdersService.CANCEL_REQUIRES_REFUND_CODE,
      });
    }
  }

  async updateStatus(
    id: string,
    dto: UpdateOrderStatusDto,
    userId: string,
    performedBy?: string,
    tx?: Prisma.TransactionClient,
    internalOpts?: { allowStaffPartialToDelivered?: boolean; courier?: string },
  ) {
    const order = await this.prisma.order.findFirst({
      where: { id },
      include: { status: true },
    });
    if (!order || order.trashedAt)
      throw new NotFoundException('Order not found');

    const newStatus = await this.prisma.orderStatus.findFirst({
      where: { id: dto.statusId },
    });
    if (!newStatus) throw new NotFoundException('Status not found');

    // Task 5 (Fix 9, owner-locked Rule 15.4): the ONLY automated Partial →
    // Delivered path. confirmStaffPartialDelivered() verifies the open
    // staff-created PARTIAL Return fail-closed BEFORE setting this flag, so a
    // direct updateStatus caller can never smuggle it in via the DTO (the flag
    // is a method parameter, not request input).
    const staffPartialBypass =
      internalOpts?.allowStaffPartialToDelivered === true &&
      order.status.name === 'Partial' &&
      newStatus.name === 'Delivered';

    // AUTHORITATIVE RULE: 'Partial' is an automation-stopped state. Once an
    // order is Partial, only manual staff action may change its status —
    // courier webhooks, webhook replays, the manual courier sync and
    // reconciliation must never transition it. Manual staff members pass a
    // real user id and are unaffected.
    if (
      order.status.name === 'Partial' &&
      isAutomatedActor(userId) &&
      !staffPartialBypass
    ) {
      throw new BadRequestException(
        'Order is Partial: automated processes cannot change its status. It must be changed manually.',
      );
    }

    const allowed = ORDER_TRANSITIONS[order.status.name] || [];
    // A dispatched order is cancelled by STAFF only (the directive's flow: the
    // dispatch is cancelled with the courier, then the order). An automated
    // actor (courier webhook, reconcile) must never cancel a shipped order.
    const dispatchedCancelByAutomation =
      newStatus.name === 'Cancelled' &&
      order.status.name === 'Shipping' &&
      isAutomatedActor(userId);
    if (
      !allowed.includes(newStatus.name) &&
      !staffPartialBypass &&
      !dispatchedCancelByAutomation
    ) {
      throw new BadRequestException(
        `Cannot transition from "${order.status.name}" to "${newStatus.name}". Allowed: ${allowed.join(', ') || 'none'}`,
      );
    }
    if (dispatchedCancelByAutomation) {
      throw new BadRequestException(
        'A dispatched order cannot be cancelled by an automated process — ' +
          'it must be cancelled by staff, which cancels the dispatch with the courier first.',
      );
    }

    // Task 9 (D5): cancel blocked while money is still out — refund first.
    // Owner spec 2026-10-30: the dispatched-cancel dialog may explicitly
    // choose "cancel without refunding" (refundChoice: 'none') after being
    // shown the paid amount. The choice is honored ONLY when the order has
    // a live dispatch (that dialog is the dispatched one); every other
    // caller keeps the refund-first gate exactly as before.
    if (newStatus.name === 'Cancelled') {
      const skipMoneyGate =
        dto.refundChoice === 'none' &&
        (await this.prisma.dispatch.count({
          where: { orderId: id, status: { not: 'CANCELLED' } },
        })) > 0;
      if (!skipMoneyGate) {
        await this.assertNoOutstandingForCancel(id);
      }
    }

    // Cancel a DISPATCHED order (owner directive, 2026-10-21): the dispatch
    // is cancelled WITH THE COURIER first. The eligibility check + the
    // courier push happen BEFORE the transaction (an external, irreversible
    // call must never sit inside one); a courier failure aborts everything,
    // so the order and its dispatch stay exactly as they were. The dispatch
    // rows are flipped inside the order's own transaction (apply()).
    let dispatchPlan: DispatchCancelPlan | null = null;
    if (newStatus.name === 'Cancelled' && this.dispatchCancel) {
      dispatchPlan = await this.dispatchCancel.prepare(
        id,
        performedBy || userId,
      );
    }

    // 'Returned' is a manual-confirmation-only status: it restores stock via
    // handleReturnedSideEffects, so automated actors (courier webhooks) must
    // never be able to reach it. Webhooks stop at 'Return Pending'.
    if (newStatus.name === 'Returned' && isAutomatedActor(userId)) {
      throw new BadRequestException(
        'Order cannot be marked Returned by an automated process — it must be manually confirmed from the order detail page.',
      );
    }

    // Owner directive (2026-10-23): an automated actor must NEVER mark an
    // order Delivered while a Return exists for it that is not CLOSED. The
    // parcel's story already includes a return (requested, in transit back,
    // delivered to us, received or restocked) — a late or duplicated courier
    // delivery signal (delivered / paid / exchanged) says nothing about the
    // kept goods and must not rewrite the order. Deterministic: keyed on
    // the Return record itself, never on timestamps or inference. Staff
    // actors are unaffected (they decide), and the Rule 15.4 staff-partial
    // promotion passes through its verified bypass flag above.
    if (
      newStatus.name === 'Delivered' &&
      isAutomatedActor(userId) &&
      !staffPartialBypass
    ) {
      const db = this.prisma as any;
      const openReturn =
        typeof db?.return?.findFirst === 'function'
          ? await db.return.findFirst({
              where: { orderId: id, status: { not: 'CLOSED' } },
              select: { id: true },
            })
          : null;
      if (openReturn) {
        throw new BadRequestException(
          'Order has a return in progress or completed — automated processes cannot mark it Delivered. It must be resolved manually.',
        );
      }
    }

    // Task 4 (Fix 8): an exchange-linked original confirms Returned ONLY on
    // BOTH signals — its exchange order(s) delivered AND its Return(EXCHANGE)
    // leg(s) arrived. NEVER auto from an exchange event alone (automated
    // actors are already blocked above; this gates the staff path too).
    if (newStatus.name === 'Returned') {
      await this.assertExchangeReturnReady(id);
    }

    const timeline = [
      ...this.parseTimeline(order.timeline),
      {
        status: newStatus.name,
        oldStatus: order.status.name,
        timestamp: new Date().toISOString(),
        note: dto.note || '',
        performedBy: performedBy || userId,
        // Courier attribution (timeline-courier-actor): a courier-driven
        // status change carries the courier slug so read-time attribution
        // (deriveTimelineSource) classifies it 'courier' instead of the
        // generic 'system' the admin renders as "Auto". performedBy
        // semantics are unchanged ('system' for courier-driven changes).
        ...(internalOpts?.courier ? { courier: internalOpts.courier } : {}),
      },
    ];

    // Runs inside either this method's own transaction or a caller-supplied one.
    let capturedTransitionId: string | null = null;
    const statusChange = async (client: Prisma.TransactionClient) => {
      // The DB trigger writes the OrderStatusTransition row in this same
      // transaction; stamp the actor first so it is attributed, then read
      // back its id for the commission engine (post-commit qualification).
      await setTransitionActorContext(client, {
        actorUserId: userId ?? null,
        actorType: transitionActorTypeFor(userId, internalOpts?.courier),
        note: dto.note || null,
        source: 'orders.updateStatus',
      });
      const u = await client.order.update({
        where: { id },
        data: {
          statusId: dto.statusId,
          timeline: timeline as any,
          // Chunk 1, Piece A: stamp the recognition columns in the SAME
          // transaction as the timeline write. The patch is {} when the new
          // timeline has no Delivered entry, so a dispatch-fallback value
          // is never clobbered by a non-delivery status change.
          ...recognitionPatchFromTimeline(timeline),
          // First manual mutation takes ownership; an existing assignment is preserved.
          ...(shouldAutoAssign(userId, order.assignedToId)
            ? { assignedToId: userId, assignedAt: new Date() }
            : {}),
        },
        include: {
          status: true,
          customer: { select: { id: true, name: true } },
          payments: true,
        },
      });

      capturedTransitionId = await latestTransitionId(
        client,
        id,
        newStatus.name,
      );

      if (this.staffPerformance && (performedBy || userId)) {
        const actor = performedBy || userId;
        const action =
          newStatus.name === 'Confirmed'
            ? 'confirmed'
            : newStatus.name === 'Delivered'
              ? 'delivered'
              : newStatus.name === 'Returned'
                ? 'returned'
                : newStatus.name === 'Cancelled'
                  ? 'cancelled'
                  : 'status_change';
        await this.staffPerformance.recordStaffEvent(
          {
            orderId: id,
            userId: actor,
            action,
            fromStatus: order.status.name,
            toStatus: newStatus.name,
            note: dto.note || '',
          },
          client,
        );
      }

      if (newStatus.name === 'Confirmed') {
        await this.takeCostSnapshot(id, client);
        await this.verifyStockForOrder(id, client);
      }

      // A cancelled order released its reservation; a Confirmed order's
      // reservation may no longer be fully available. Hold must hold stock
      // again (throws when stock is no longer available). Idempotent: only
      // unreserved items are reserved, so a re-hold is a validation pass.
      if (
        newStatus.name === 'Hold' &&
        (order.status.name === 'Cancelled' || order.status.name === 'Confirmed')
      ) {
        await this.verifyStockForOrder(id, client);
      }

      if (newStatus.name === 'Cancelled') {
        await this.handleCancelledSideEffects(client, id, performedBy);
        // The dispatch is cancelled with the courier in the SAME transaction
        // as the order cancel (the courier push already succeeded above).
        if (dispatchPlan) {
          await this.dispatchCancel!.apply(
            client,
            dispatchPlan,
            performedBy || userId,
          );
        }
      }

      if (newStatus.name === 'Delivered') {
        await this.handleDeliveredSideEffects(client, u, performedBy || userId);
      }

      if (newStatus.name === 'Returned') {
        await this.handleReturnedSideEffects(client, id, performedBy);
      }

      if (newStatus.name === 'Return Pending') {
        // Business rule: 'Return Pending' never restores/releases stock and
        // HOLDS the reservation/deduction. Re-establish the reservation hold
        // consumed by the deduction (idempotent, RETURN_HOLD-ledged).
        await this.cancelReturnStock.holdReservationForReturnPending(id);
      }

      // Capture purchase/refund snapshots inside the same transaction as the
      // status update. firePurchaseValidated/fireRefundEvent self-gate on
      // settings; the block is wrapped so a capture-side failure can never roll
      // back the status change.
      try {
        const withItems = await client.order.findFirst({
          where: { id },
          include: {
            items: {
              include: {
                product: {
                  select: {
                    id: true,
                    name: true,
                    sku: true,
                    category: { select: { name: true } },
                  },
                },
                combo: { select: { id: true, name: true } },
                variant: { select: { id: true, sku: true } },
              },
            },
            customer: true,
            payments: true,
          },
        });
        if (withItems) {
          await this.firePurchaseValidated(
            newStatus.name,
            withItems as any,
            client,
          );
          // Order-lifecycle custom event for the genuine transition
          // (prev != new is guaranteed by the transition map above; the fire
          // method re-checks defensively). Unmapped statuses emit nothing.
          await this.fireOrderStatusLifecycleEvent(
            withItems as any,
            order.status.name,
            newStatus.name,
            client,
          );
          if (
            ['Cancelled', 'Returned', 'Return Pending'].includes(newStatus.name)
          ) {
            await this.fireRefundEvent(withItems as any, client);
          }
        }
      } catch (err) {
        this.logger.error(
          `Failed to capture tracking snapshot for order ${id}:`,
          err,
        );
      }

      return u;
    };

    // Packet23-B 'orders.status-transition': targets with no
    // stock side effect only, never a caller Prisma tx.
    // Confirmed/Cancelled/Delivered/Returned/Return Pending
    // and Hold-from-Cancelled/Confirmed carry stock legs
    // (verify/release/deduct/hold) and stay Prisma-pinned.
    const stockTarget =
      [
        'Confirmed',
        'Cancelled',
        'Delivered',
        'Returned',
        'Return Pending',
      ].includes(newStatus.name) ||
      (newStatus.name === 'Hold' &&
        ['Cancelled', 'Confirmed'].includes(order.status.name));
    const drizzleStatus =
      !tx && !stockTarget
        ? this.drizzleHarder('orders.status-transition')
        : null;
    let updated: any;
    if (drizzleStatus) {
      const actor = performedBy || userId;
      const result = await drizzleStatus.repository.statusTransition(
        drizzleStatus.tenantId,
        {
          orderId: id,
          fromStatusId: order.statusId,
          toStatusId: dto.statusId,
          toStatusName: newStatus.name,
          timeline,
          recognition: recognitionPatchFromTimeline(timeline),
          assign: shouldAutoAssign(userId, order.assignedToId)
            ? { assignedToId: userId, assignedAt: new Date() }
            : null,
          actor: {
            userId: userId ?? null,
            actorType: transitionActorTypeFor(userId, internalOpts?.courier),
            note: dto.note || null,
            source: 'orders.updateStatus',
          },
          staffEvent:
            this.staffPerformance && actor
              ? {
                  userId: actor,
                  action: 'status_change',
                  fromStatus: order.status.name,
                  toStatus: newStatus.name,
                  note: dto.note || '',
                }
              : null,
          include: 'status',
        },
      );
      if (!result)
        throw new ConflictException(
          'Order status changed concurrently — reload and retry',
        );
      updated = result.order;
      capturedTransitionId = result.transitionId;
      // Tracking capture post-commit (pinned atomicity
      // window; lifecycle unmapped for admitted targets,
      // validated-Purchase self-gates on tenant config).
      try {
        await this.firePurchaseValidated(
          newStatus.name,
          result.withItems as any,
        );
        await this.fireOrderStatusLifecycleEvent(
          result.withItems as any,
          order.status.name,
          newStatus.name,
        );
      } catch (err) {
        this.logger.error(
          `Failed to capture tracking snapshot for order ${id}:`,
          err,
        );
      }
    } else {
      updated = tx
        ? await statusChange(tx)
        : await this.prisma.$transaction(statusChange);
    }

    this.events.emit({
      type: 'order.status_changed',
      data: {
        id: updated.id,
        displayId: updated.displayId,
        statusId: dto.statusId,
        statusName: newStatus.name,
      },
    });

    // Transactional order SMS. capturedTransitionId anchors dedupe and
    // lets the processor prove the transition committed (this method can
    // run inside a caller transaction, e.g. packing).
    this.notifyOrderSms({
      orderId: updated.id,
      fromStatus: order.status.name,
      toStatus: newStatus.name,
      transitionId: capturedTransitionId,
    });

    // Commission Engine v2.
    //
    // Recorded for EVERY status transition, not just Confirmed: "first actor
    // wins" is only meaningful if the ledger holds every transition, because a
    // later transition into a status must be able to tell that it was not the
    // first. The engine decides whether this particular transition earns
    // anything; this call only supplies the event.
    //
    // Resilient — a commission failure must never roll back an order update.
    if (this.commissionEngine) {
      try {
        await this.commissionEngine.recordTransition({
          orderId: updated.id,
          fromStatus: order.status.name,
          toStatus: newStatus.name,
          actorUserId: userId ?? null,
          note: dto.note || null,
          // Row already written transactionally by the DB trigger; the
          // engine only qualifies it (and inserts only as a fallback).
          transitionId: capturedTransitionId,
        });
      } catch (err) {
        this.logger.error(
          `Commission v2 evaluation failed for order ${updated.id} → ${newStatus.name}:`,
          err,
        );
      }
    }

    // Commission hook (decision #5): when an order reaches the Confirmed
    // status, evaluate its active commission rules. Resilient — never breaks
    // the order update on failure.
    if (updated.status.name === 'Confirmed') {
      try {
        await this.commissionsService.processOrderCommissions(updated.id);
      } catch (err) {
        this.logger.error(
          `Commission hook failed for confirmed order ${updated.id}:`,
          err,
        );
      }
    }

    // Commission reversal hook (G-01, decision D1): an order leaving the
    // pipeline as cancelled/returned reverses any approved earnings earned on
    // it (full reversal — the order is gone). Resilient — never breaks the
    // order update on failure.
    if (['Cancelled', 'Returned'].includes(updated.status.name)) {
      try {
        await this.commissionsService.reverseForOrder(
          updated.id,
          undefined,
          `Order ${updated.status.name.toLowerCase()}`,
        );
      } catch (err) {
        this.logger.warn(
          `Commission reversal hook failed for ${updated.status.name} order ${updated.id}:`,
          err,
        );
      }
    }

    // P7 §8.6: post-commit status-push enqueue for mapped store orders
    // (confirm/cancel/return/Delivered hooks — Boss 2026-11-24: a confirm
    // holds the remote order). Non-propagating; the worker re-reads
    // live state and no-ops for non-mapped orders.
    if (
      ['Cancelled', 'Confirmed', 'Delivered', 'Returned'].includes(
        updated.status.name,
      )
    ) {
      this.notifyStoreOrderPush(updated.id);
    }

    // Referral reward on delivery (default trigger). Skipped when the
    // caller supplied the transaction: that transaction has not committed
    // yet, and a coupon must never mint for a status change that may
    // still roll back. (The only tx caller is packing -> Packed/Hold,
    // never Delivered, so no delivery path loses the hook.)
    if (updated.status.name === 'Delivered' && !tx) {
      await this.maybeConvertReferralForOrder(updated.id, 'delivered');
    }

    await this.invalidateAnalytics();
    return updated;
  }

  /**
   * Task 5 (Fix 9, owner-locked Rule 15): staff-partial creation.
   *
   * Button 'Create Partial Return Order' on Shipping AND Partial orders →
   * creates Return(PARTIAL, items=marked products, source STAFF) → order →
   * Partial, DISPATCH UNCHANGED. There is deliberately NO dispatch write
   * anywhere in this method: a staff action never rewrites the dispatch
   * (locked by test — dispatch.update/updateMany/upsert/create uncalled).
   *
   * T4 rows adopted: the Return shape here is exactly ReturnsService.create's
   * standalone shape (RTN-YYMMDD-NNNN via the shared ReturnCounter), so rows
   * created by the T4 menu entry need no migration.
   *
   * - Shipping (no instantDelivery) → order → Partial via updateStatus.
   * - Already Partial (no instantDelivery) → Return created, status kept.
   * - instantDelivery → the kept remainder is already delivered: Shipping →
   *   Delivered via updateStatus (legal transition), Partial → Delivered via
   *   confirmStaffPartialDelivered (the Return created above satisfies its
   *   staff-Return check). A later courier partial webhook is then a no-op.
   */
  async createStaffPartialReturn(
    orderId: string,
    dto: { items: unknown; reason?: string; instantDelivery?: boolean },
    actor: { userId: string; email?: string },
  ) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId },
      include: {
        status: true,
        items: {
          select: {
            productId: true,
            variantId: true,
            quantity: true,
            customization: true,
            isManual: true,
            manualName: true,
            product: { select: { name: true } },
          },
        },
      },
    });
    if (!order || (order as any).trashedAt) {
      throw new NotFoundException('Order not found');
    }
    if ((order as any).kind === 'RETURN') {
      throw new BadRequestException(
        'A partial return cannot be created from a Return Order.',
      );
    }
    const statusName = (order as any)?.status?.name as string | undefined;
    if (!STAFF_PARTIAL_ALLOWED_STATUSES.includes(statusName as string)) {
      throw new BadRequestException(
        'A partial return can only be created from an order in Shipping or ' +
          `Partial status (current: ${statusName ?? 'unknown'}).`,
      );
    }
    // Workstream C (decision 6): a manual-flagged returning line is refused
    // with the manual reason BEFORE shape validation (it has no productId,
    // so the shape check would otherwise mask the real reason).
    if (Array.isArray(dto.items)) {
      assertNoManualLines([], dto.items as any[]);
    }
    const items = this.validateStaffPartialItems(
      dto.items,
      ((order as any).items ?? []) as {
        productId: string | null;
        variantId: string | null;
        quantity: number;
      }[],
    );

    // Q17: customized lines are non-returnable — the staff-partial path
    // is a customer-return decision, so the same guard applies here.
    assertNoCustomizedLines(
      ((order as any).items ?? []) as any[],
      items as any[],
      hasCustomization,
    );

    // Workstream C (decision 6): manual lines are non-returnable too —
    // the same gate pattern as the customized check above.
    assertNoManualLines(((order as any).items ?? []) as any[], items as any[]);

    // Hardening (1): the shared eligibility guard — an active FULL blocks a
    // second partial, and requested lines are capped at ordered − returned
    // (not just ordered). Courier-driven creation skips this on purpose (see
    // COURIER_GUARD_SKIP_REASON); staff creation never does.
    await assertReturnEligible(this.prisma, orderId, {
      type: 'PARTIAL',
      items,
    });
    await assertNoDuplicateReturn(this.prisma, orderId, 'PARTIAL', items);

    const displayId = await this.generateStaffPartialDisplayId();
    const ret = await (this.prisma as any).return.create({
      data: {
        orderId,
        displayId,
        type: 'PARTIAL',
        status: 'REQUESTED',
        source: 'STAFF',
        items: items as unknown as Prisma.InputJsonValue,
        reason: dto.reason?.trim() ? dto.reason.trim() : null,
      },
    });
    this.logger.log(
      `Staff partial return ${displayId} created for order ${(order as any).displayId ?? orderId} ` +
        `by=${actor.email ?? actor.userId} (dispatch unchanged)`,
    );

    const performedBy = actor.email ?? actor.userId;
    if (dto.instantDelivery) {
      if (statusName === 'Shipping') {
        const delivered = await this.prisma.orderStatus.findFirst({
          where: { name: 'Delivered' },
        });
        if (!delivered) {
          throw new BadRequestException(
            'Order status configuration is incomplete',
          );
        }
        const updated = await this.updateStatus(
          orderId,
          {
            statusId: delivered.id,
            note:
              `Staff partial return ${displayId} created — remaining items ` +
              `marked instantly delivered.`,
          },
          actor.userId,
          performedBy,
        );
        return { return: ret, order: updated };
      }
      const updated = await this.confirmStaffPartialDelivered(
        orderId,
        actor.userId,
        `Staff partial return ${displayId} created — remaining items marked ` +
          `instantly delivered.`,
        performedBy,
      );
      return { return: ret, order: updated };
    }

    if (statusName === 'Shipping') {
      const partial = await this.prisma.orderStatus.findFirst({
        where: { name: 'Partial' },
      });
      if (!partial) {
        throw new BadRequestException(
          'Order status configuration is incomplete',
        );
      }
      const updated = await this.updateStatus(
        orderId,
        {
          statusId: partial.id,
          note:
            `Staff partial return ${displayId} created — ` +
            `order moved to Partial; dispatch unchanged.`,
        },
        actor.userId,
        performedBy,
      );
      return { return: ret, order: updated };
    }

    // Already Partial: the Return is the record; the status stays. Leave a
    // staff-visible timeline note so the creation is auditable.
    const timeline = [
      ...this.parseTimeline((order as any).timeline),
      {
        status: 'Partial',
        oldStatus: 'Partial',
        timestamp: new Date().toISOString(),
        note: `Staff partial return ${displayId} created — order stays Partial; dispatch unchanged.`,
        performedBy,
      },
    ];
    const updated = await this.prisma.order.update({
      where: { id: orderId },
      data: { timeline: timeline as any },
      include: { status: true },
    });
    return { return: ret, order: updated };
  }

  /**
   * Task 5 (Fix 9, owner-locked Rule 15.4): the ONLY automated Partial →
   * Delivered path — an explicit exception to the flow-index block in
   * CourierWebhookService.tryAdvanceOrderStatus AND to the updateStatus
   * automation-stop / transition locks (via the internal bypass flag, which
   * is set ONLY here after the fail-closed checks below — never from request
   * input).
   *
   * Fail-closed: throws unless the order is Partial AND an OPEN
   * staff-created PARTIAL Return exists (CLOSED legs never qualify).
   * Approval-pending partials never reach this method (the webhook passes
   * confirmedPartial=false for them); instant-delivery orders never reach it
   * either (they are already Delivered — the webhook is a no-op there).
   */
  async confirmStaffPartialDelivered(
    orderId: string,
    performedBy?: string,
    note?: string,
    performedByEmail?: string,
    internalOpts?: { courier?: string },
  ) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId },
      include: { status: true },
    });
    if (!order || (order as any).trashedAt) {
      throw new NotFoundException('Order not found');
    }
    if ((order as any)?.status?.name !== 'Partial') {
      throw new BadRequestException(
        'Only a Partial order can be confirmed Delivered through a staff partial return.',
      );
    }
    const db = this.prisma as any;
    const staffReturn =
      typeof db?.return?.findFirst === 'function'
        ? await db.return.findFirst({
            where: {
              orderId,
              source: 'STAFF',
              type: 'PARTIAL',
              status: { not: 'CLOSED' },
            },
          })
        : null;
    if (!staffReturn) {
      throw new BadRequestException(
        'Partial → Delivered requires an open staff-created partial return.',
      );
    }
    const delivered = await this.prisma.orderStatus.findFirst({
      where: { name: 'Delivered' },
    });
    if (!delivered) {
      throw new BadRequestException('Order status configuration is incomplete');
    }
    return this.updateStatus(
      orderId,
      {
        statusId: delivered.id,
        note:
          note ??
          `Staff partial return ${(staffReturn as any)?.displayId ?? (staffReturn as any)?.id} ` +
            `confirmed — kept remainder delivered (Rule 15.4).`,
      },
      'system',
      performedByEmail ?? performedBy ?? 'system',
      undefined,
      {
        allowStaffPartialToDelivered: true,
        // Courier attribution (timeline-courier-actor): the Rule 15.4
        // promotion is courier-triggered (webhook tryAdvanceOrderStatus),
        // so the status-change entry carries the courier slug.
        ...(internalOpts?.courier ? { courier: internalOpts.courier } : {}),
      },
    );
  }

  /**
   * Staff-partial item validation: ReturnsService shape rules (productId
   * required, quantity a positive integer, no duplicate lines) PLUS the
   * exchange qty-cap rules (each line must belong to the original order and
   * never exceed its ordered quantity — direct-POST inflation guard).
   */
  private validateStaffPartialItems(
    items: unknown,
    orderLines: {
      productId: string | null;
      variantId: string | null;
      quantity: number;
    }[],
  ): { productId: string; variantId: string | null; quantity: number }[] {
    if (!Array.isArray(items) || items.length === 0) {
      throw new BadRequestException('Select at least one product to return.');
    }
    const orderedQtyByKey = new Map<string, number>();
    const inOriginal = new Set<string>();
    for (const line of orderLines ?? []) {
      if (!line?.productId) continue;
      const key = `${line.productId}::${line.variantId ?? ''}`;
      inOriginal.add(key);
      orderedQtyByKey.set(
        key,
        (orderedQtyByKey.get(key) ?? 0) + Number(line.quantity ?? 0),
      );
    }
    const seen = new Set<string>();
    return (items as any[]).map((it, i) => {
      const productId = String((it as any)?.productId ?? '').trim();
      const variantId = (it as any)?.variantId
        ? String((it as any).variantId)
        : null;
      const quantity = Number((it as any)?.quantity);
      if (!productId) {
        throw new BadRequestException(
          `Return items[${i}].productId is required`,
        );
      }
      if (!Number.isInteger(quantity) || quantity <= 0) {
        throw new BadRequestException(
          `Return items[${i}].quantity must be a positive integer`,
        );
      }
      const key = `${productId}::${variantId ?? ''}`;
      if (seen.has(key)) {
        throw new BadRequestException(`Duplicate return line: ${productId}`);
      }
      seen.add(key);
      if (inOriginal.size > 0 && !inOriginal.has(key)) {
        throw new BadRequestException(
          'A returning item is not part of the original order.',
        );
      }
      const ordered = orderedQtyByKey.get(key);
      if (ordered !== undefined && quantity > ordered) {
        throw new BadRequestException(
          `Returning quantity (${quantity}) exceeds the ordered quantity (${ordered}).`,
        );
      }
      return { productId, variantId, quantity };
    });
  }

  /**
   * RTN-YYMMDD-NNNN — mirrors ReturnsService.generateDisplayId (shared
   * ReturnCounter, so T4-created and T5-created rows number in one sequence).
   */
  private async generateStaffPartialDisplayId(): Promise<string> {
    const { year, month, day } = dhakaDateParts();
    const yy = String(year).slice(2);
    const mm = String(month).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    const dateStr = `${yy}${mm}${dd}`;
    const prefix = `RTN-${dateStr}`;

    return this.prisma.$transaction(async (tx) => {
      const counter = await tx.returnCounter.upsert({
        where: { tenantId_date: tenantCompound({ date: dateStr }) },
        create: { date: dateStr, seq: 1 },
        update: { seq: { increment: 1 } },
      });
      return `${prefix}-${String(counter.seq).padStart(4, '0')}`;
    });
  }

  async submitPaymentProof(
    orderId: string,
    proofData: { transactionId?: string; screenshot?: string },
    opts?: { userId?: string; token?: string },
  ) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId },
      include: { status: true },
    });
    if (!order || order.trashedAt)
      throw new NotFoundException('Order not found');

    // Ownership gate: user must own the order (by customerId) or present a valid viewToken
    const ownsOrder = opts?.userId && order.customerId === opts.userId;
    const hasValidToken = opts?.token && order.viewToken === opts.token;
    if (!ownsOrder && !hasValidToken) {
      throw new NotFoundException('Order not found');
    }

    if (
      order.status?.name !== 'Payment Pending' &&
      order.status?.name !== 'Payment Verifying'
    ) {
      throw new BadRequestException(
        'Order is not in Payment Pending or Payment Verifying status',
      );
    }

    const paymentVerifyingStatus = await this.prisma.orderStatus.findFirst({
      where: { name: 'Payment Verifying' },
    });

    // Packet23-B 'orders.status-transition' (no stock leg).
    const drizzleProof = paymentVerifyingStatus
      ? this.drizzleHarder('orders.status-transition')
      : null;
    if (drizzleProof && paymentVerifyingStatus) {
      const result = await drizzleProof.repository.statusTransition(
        drizzleProof.tenantId,
        {
          orderId,
          fromStatusId: order.statusId,
          toStatusId: paymentVerifyingStatus.id,
          toStatusName: 'Payment Verifying',
          paymentStatus: 'PAYMENT_VERIFYING',
          paymentProof: proofData,
          actor: {
            userId: opts?.userId ?? null,
            actorType: 'customer',
            note: null,
            source: 'orders.submitPaymentProof',
          },
          staffEvent: null,
          include: 'proof',
        },
      );
      if (!result)
        throw new ConflictException(
          'Order status changed concurrently — reload and retry',
        );
      await this.invalidateAnalytics();
      return result.order;
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      await setTransitionActorContext(tx, {
        actorUserId: opts?.userId ?? null,
        actorType: 'customer',
        source: 'orders.submitPaymentProof',
      });
      return tx.order.update({
        where: { id: orderId },
        data: {
          statusId: paymentVerifyingStatus!.id,
          paymentStatus: 'PAYMENT_VERIFYING',
          paymentProof: proofData,
        },
        include: {
          status: true,
          payments: true,
        },
      });
    });
    await this.invalidateAnalytics();
    return updated;
  }

  /**
   * Writes a verification-time gateway fee onto the order's single PENDING
   * payment row (same tx). F3-safe by construction: with zero or several
   * PENDING rows the fee is ambiguous, so it 400s and points at the per-row
   * PUT /payments/:id/verify endpoint instead of guessing.
   */
  private async applyVerificationFee(
    tx: any,
    orderId: string,
    feeAmount: number,
  ) {
    const pending = await tx.payment.findMany({
      where: { orderId, status: 'PENDING' },
      orderBy: { createdAt: 'asc' },
    });
    if (pending.length !== 1) {
      throw new BadRequestException(
        `Cannot record the fee on this order: found ${pending.length} PENDING payment rows. Record the fee per payment row via PUT /payments/:id/verify instead.`,
      );
    }
    await tx.payment.update({
      where: { id: pending[0].id },
      data: { feeAmount },
    });
  }

  async verifyPayment(
    orderId: string,
    verified: boolean,
    note?: string,
    feeAmount?: number,
    userId?: string,
  ) {
    const updated = await this.prisma.$transaction(async (tx) => {
      const order = await tx.order.findFirst({
        where: { id: orderId },
        include: { status: true },
      });
      if (!order || order.trashedAt)
        throw new NotFoundException('Order not found');
      if (order.paymentStatus !== 'PAYMENT_VERIFYING') {
        throw new BadRequestException(
          'Order is not awaiting payment verification',
        );
      }

      // Self-approve block (Task 6): the order-level verify approves every
      // PENDING row at once, so a verifier who recorded ANY of them is
      // refused — per-row PUT /payments/:id/verify stays the granular path.
      // userId is optional (pre-Task-6 callers omit it) — without an actor
      // there is nobody to compare against, so the check is skipped.
      if (userId) {
        const pending = await tx.payment.findMany({
          where: { orderId, status: 'PENDING' },
          select: { recordedBy: true },
        });
        if (pending.some((p: any) => p.recordedBy === `staff:${userId}`)) {
          throw new ForbiddenException('Staff cannot approve their own entry');
        }
      }

      const targetStatusName = verified ? 'Confirmed' : 'Payment Pending';
      const targetStatus = await tx.orderStatus.findFirst({
        where: { name: targetStatusName },
      });

      await setTransitionActorContext(tx, {
        actorUserId: userId ?? null,
        actorType: transitionActorTypeFor(userId),
        note: note || null,
        source: 'orders.verifyPayment',
      });
      const updated = await tx.order.update({
        where: { id: orderId },
        data: {
          paymentStatus: verified ? 'PAID' : 'PAYMENT_PENDING',
          statusId: targetStatus!.id,
        },
        include: {
          status: true,
          payments: true,
        },
      });

      // Analytics cost capture (P2 §3.2/§3.4): an optional gateway fee rides
      // the verification. F3-safe: it attaches to the single PENDING payment
      // row — never spread across rows. Several/no PENDING rows ⇒ 400 with a
      // pointer to the per-row PUT /payments/:id/verify endpoint.
      if (feeAmount !== undefined) {
        if (!verified) {
          throw new BadRequestException(
            'feeAmount can only be recorded when verifying (verified=true)',
          );
        }
        if (!(feeAmount >= 0)) {
          throw new BadRequestException(
            'feeAmount must be a non-negative number',
          );
        }
        await this.applyVerificationFee(tx, orderId, feeAmount);
      }

      if (verified) {
        await this.handleConfirmedSideEffects(tx, orderId);

        // Payment-verification path: the transition lands this order on
        // `targetStatus.name`; the validated Purchase capture keeps the same
        // canonical configuration-driven gate as updateStatus() (self-gates on
        // `tracking_meta_validated_status`), so the event fires only when the
        // configured validated status matches the status actually reached.
        try {
          const withItems = await tx.order.findFirst({
            where: { id: orderId },
            include: {
              items: {
                include: {
                  product: {
                    select: {
                      id: true,
                      name: true,
                      sku: true,
                      category: { select: { name: true } },
                    },
                  },
                  combo: { select: { id: true, name: true } },
                  variant: { select: { id: true, sku: true } },
                },
              },
              customer: true,
              payments: true,
            },
          });
          if (withItems) {
            await this.firePurchaseValidated(
              targetStatus!.name,
              withItems as any,
              tx,
            );
            // Verified-payment landing on Confirmed is a genuine transition.
            await this.fireOrderStatusLifecycleEvent(
              withItems as any,
              order.status?.name,
              targetStatus!.name,
              tx,
            );
          }
        } catch (err) {
          this.logger.error(
            `Failed to capture tracking snapshot for order ${orderId}:`,
            err,
          );
        }
      }

      // SECURITY (2026-10-25, F24): order-level verify used to set only
      // order.paymentStatus='PAID' while the PENDING rows stayed PENDING —
      // due math, journaling (postJournalForOrderPayments below reads PAID
      // rows) and the verification lists all disagreed with the header.
      // Flip the rows in the SAME transaction and return the fresh
      // snapshot. Rejection (verified=false) leaves rows PENDING: the
      // order returns to 'Payment Pending' for re-verification, and the
      // per-row FAILED path stays the granular reject.
      if (verified) {
        await tx.payment.updateMany({
          where: { orderId, status: 'PENDING' },
          data: {
            status: 'PAID',
            verifiedBy: userId ?? null,
            verifiedAt: new Date(),
            verificationSource: 'manual',
          },
        });
        return tx.order.findFirst({
          where: { id: orderId },
          include: { status: true, payments: true },
        });
      }

      return updated;
    });

    await this.invalidateAnalytics();
    // Verification flips PAID status — the collectable changed (Feature A).
    await this.refreshCodAlert(orderId);

    // Commission hook (decision #5): verified payment lands the order on
    // 'Confirmed'; evaluate active commission rules. Resilient.
    if (verified) {
      try {
        await this.commissionsService.processOrderCommissions(orderId);
      } catch (err) {
        this.logger.error(
          `Commission hook failed for verified order ${orderId}:`,
          err,
        );
      }
    }

    // Phase 2: order-level verification is a RECORDING event for whatever rows
    // it ends up approving — each paid row posts its own receipt.
    await this.postJournalForOrderPayments(orderId);

    return updated;
  }

  async addItem(
    orderId: string,
    dto: UpdateOrderItemDto,
    userId?: string,
    performedBy?: string,
  ) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId },
      include: { items: true, status: { select: { name: true } } },
    });
    if (!order || order.trashedAt)
      throw new NotFoundException('Order not found');
    this.assertItemsEditable(order.status?.name);

    // Manual line (Workstream C): addItem is a staff-only route, so the
    // Admin-only gate is the route itself. No product lookup, no stock
    // reservation — the line is written with its frozen manual cost.
    if (dto.isManual) {
      const manualName = this.assertValidManualItem(dto);
      const cost = this.manualCostFields(dto);
      // Packet23-B 'orders.update': manual line, no stock leg.
      const drizzleManual = this.drizzleHarder('orders.update');
      if (drizzleManual) {
        const timeline = [
          ...this.parseTimeline(order.timeline),
          {
            type: 'item_added',
            visibility: 'public',
            timestamp: new Date().toISOString(),
            ...(performedBy ? { performedBy } : {}),
            note: `Manual item added: ${manualName} (${dto.quantity}x @ ৳${dto.price})`,
          },
        ];
        const addedManual = await drizzleManual.repository.addManualItem(
          drizzleManual.tenantId,
          orderId,
          {
            manualName,
            quantity: dto.quantity,
            price: String(dto.price),
            costSnapshot: String(cost.costSnapshot),
            costType: cost.costType,
          },
          timeline,
          shouldAutoAssign(userId, order.assignedToId)
            ? { assignedToId: userId!, assignedAt: new Date() }
            : null,
        );
        await this.invalidateAnalytics();
        await this.refreshCodAlert(orderId);
        return addedManual;
      }
      const addedManual = await this.prisma.$transaction(async (tx) => {
        await tx.orderItem.create({
          data: {
            orderId,
            productId: null,
            variantId: null,
            quantity: dto.quantity,
            price: dto.price,
            isManual: true,
            manualName,
            costSnapshot: cost.costSnapshot,
            costType: cost.costType,
          },
        });
        const items = [
          ...order.items.map((i) => ({
            price: Number(i.price),
            quantity: i.quantity,
            addonAmount: Number(i.addonAmount ?? 0),
          })),
          { price: dto.price, quantity: dto.quantity, addonAmount: 0 },
        ];
        const { subtotal, total } = this.recalculate(
          items,
          Number(order.shippingCharge),
          Number(order.discount),
          order.discountType || 'flat',
        );
        const timeline = [
          ...this.parseTimeline(order.timeline),
          {
            type: 'item_added',
            visibility: 'public',
            timestamp: new Date().toISOString(),
            ...(performedBy ? { performedBy } : {}),
            note: `Manual item added: ${manualName} (${dto.quantity}x @ ৳${dto.price})`,
          },
        ];
        return tx.order.update({
          where: { id: orderId },
          data: {
            subtotal,
            total,
            timeline: timeline as any,
            ...(shouldAutoAssign(userId, order.assignedToId)
              ? { assignedToId: userId, assignedAt: new Date() }
              : {}),
          },
          include: {
            items: {
              include: {
                product: {
                  select: { id: true, name: true, images: true, slug: true },
                },
              },
            },
          },
        });
      });
      await this.invalidateAnalytics();
      await this.refreshCodAlert(orderId);
      return addedManual;
    }

    if (!dto.productId) {
      throw new BadRequestException(
        'An item must reference a product, or be a manual item (isManual).',
      );
    }

    let addedProduct: {
      availabilityMode: string;
      name: string;
      customizations?: unknown;
      managedStockQuantity?: number | null;
      reservedStock?: number | null;
    } | null = null;
    if (dto.productId) {
      addedProduct = await this.prisma.product.findFirst({
        where: { id: dto.productId },
        select: {
          availabilityMode: true,
          name: true,
          customizations: true,
          managedStockQuantity: true,
          reservedStock: true,
        },
      });
      if (addedProduct?.availabilityMode === 'ALWAYS_OUT_OF_STOCK') {
        throw new BadRequestException(
          `Product "${addedProduct.name}" is out of stock and cannot be ordered`,
        );
      }
      // Managed availability gate BEFORE reserving (same check order create
      // runs): without it addItem reserved against a counter that was
      // already exhausted — a live oversell path, since the managed reserve
      // engine itself does not refuse an over-reservation. Variant lines
      // check the variant's counters, mirroring create.
      if (dto.variantId) {
        const variant = await this.prisma.productVariant.findFirst({
          where: { id: dto.variantId },
          select: { managedStockQuantity: true, reservedStock: true },
        });
        this.assertManagedAvailability({
          name: addedProduct?.name ?? dto.productId,
          availabilityMode: addedProduct?.availabilityMode,
          managedStockQuantity: variant?.managedStockQuantity ?? 0,
          reservedStock: variant?.reservedStock ?? 0,
          quantity: dto.quantity,
        });
      } else {
        this.assertManagedAvailability({
          name: addedProduct?.name ?? dto.productId,
          availabilityMode: addedProduct?.availabilityMode,
          managedStockQuantity: addedProduct?.managedStockQuantity ?? 0,
          reservedStock: addedProduct?.reservedStock ?? 0,
          quantity: dto.quantity,
        });
      }
    }

    // A newly added CUSTOMIZED line is a customization change (Q19):
    // same Packed lock + plan feature gate + server-side resolution as create.
    let addedCustomization: {
      snapshot: CustomizationSnapshot | null;
      addonAmount: number;
      addonCostAmount: number;
    } | null = null;
    if (dto.customization) {
      this.assertCustomizationEditable(order.status?.name);
      this.customizationService.assertEnabled();
      addedCustomization = this.customizationService.resolveSelection({
        definition: addedProduct?.customizations ?? null,
        selection: dto.customization,
        quantity: dto.quantity,
        productName: addedProduct?.name ?? dto.productId,
      });
    }

    const added = await this.prisma.$transaction(async (tx) => {
      const orderItem = await tx.orderItem.create({
        data: {
          orderId,
          productId: dto.productId,
          variantId: dto.variantId,
          quantity: dto.quantity,
          price: dto.price,
          customization: (addedCustomization?.snapshot ?? undefined) as
            Prisma.InputJsonValue | undefined,
          addonAmount: addedCustomization?.addonAmount ?? undefined,
          addonCostAmount: addedCustomization?.addonCostAmount ?? undefined,
        },
      });

      await this.resolveAndApplyStock(
        'reserve',
        dto.productId,
        dto.variantId,
        dto.quantity,
        order.displayId,
        tx,
        {
          orderId,
          orderItemId: orderItem.id,
        },
      );

      this.events.emit({
        type: 'order.status_changed',
        data: { id: orderId, displayId: order.displayId, note: 'Item added' },
      });

      const items = [
        ...order.items.map((i) => ({
          price: Number(i.price),
          quantity: i.quantity,
          addonAmount: Number(i.addonAmount ?? 0),
        })),
        {
          price: dto.price,
          quantity: dto.quantity,
          addonAmount: addedCustomization?.addonAmount ?? 0,
        },
      ];
      const { subtotal, total } = this.recalculate(
        items,
        Number(order.shippingCharge),
        Number(order.discount),
        order.discountType || 'flat',
      );

      const timeline = [
        ...this.parseTimeline(order.timeline),
        {
          type: 'item_added',
          visibility: 'public',
          timestamp: new Date().toISOString(),
          ...(performedBy ? { performedBy } : {}),
          note: `Item added: ${dto.quantity}x @ ৳${dto.price}`,
        },
      ];

      return tx.order.update({
        where: { id: orderId },
        data: {
          subtotal,
          total,
          timeline: timeline as any,
          // First manual mutation takes ownership; an existing assignment is preserved.
          ...(shouldAutoAssign(userId, order.assignedToId)
            ? { assignedToId: userId, assignedAt: new Date() }
            : {}),
        },
        include: {
          items: {
            include: {
              product: {
                select: { id: true, name: true, images: true, slug: true },
              },
            },
          },
        },
      });
    });
    await this.invalidateAnalytics();
    await this.refreshCodAlert(orderId);
    return added;
  }

  async removeItem(
    orderId: string,
    itemId: string,
    userId?: string,
    performedBy?: string,
  ) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId },
      include: { items: true, status: { select: { name: true } } },
    });
    if (!order || order.trashedAt)
      throw new NotFoundException('Order not found');
    this.assertItemsEditable(order.status?.name);

    const removedItem = order.items.find((i) => i.id === itemId);
    if (!removedItem) throw new NotFoundException('Order item not found');

    // Packet23-B 'orders.update': manual line removal — the
    // stock release is a proven no-op (productId null early-
    // return in resolveAndApplyStock); product lines pinned.
    if ((removedItem as any).isManual && !removedItem.productId) {
      const drizzleManual = this.drizzleHarder('orders.update');
      if (drizzleManual) {
        const timeline = [
          ...this.parseTimeline(order.timeline),
          {
            type: 'item_removed',
            visibility: 'public',
            timestamp: new Date().toISOString(),
            ...(performedBy ? { performedBy } : {}),
            note: `Item removed: ${(removedItem as any).manualName} (${removedItem.quantity}x @ ৳${Number(removedItem.price)})`,
          },
        ];
        const removed = await drizzleManual.repository.removeManualItem(
          drizzleManual.tenantId,
          orderId,
          itemId,
          timeline,
          shouldAutoAssign(userId, order.assignedToId)
            ? { assignedToId: userId!, assignedAt: new Date() }
            : null,
        );
        if (!removed) throw new NotFoundException('Order item not found');
        await this.invalidateAnalytics();
        await this.refreshCodAlert(orderId);
        return removed;
      }
    }

    const removed = await this.prisma.$transaction(async (tx) => {
      const itemAny = removedItem as any;
      // Only release stock if not already deducted (avoids double-decrement of reservedStock)
      if (!itemAny.managedStockDeducted) {
        await this.resolveAndApplyStock(
          'release',
          removedItem.productId,
          removedItem.variantId,
          removedItem.quantity,
          order.displayId,
          tx,
          {
            comboId: removedItem.comboId || undefined,
            comboSelection:
              (removedItem.comboSelection as Record<string, string>) ||
              undefined,
            orderId,
            orderItemId: removedItem.id,
          },
        );
      }

      await tx.orderItem.delete({ where: { id: itemId } });

      const remaining = order.items
        .filter((i) => i.id !== itemId)
        .map((i) => ({
          price: Number(i.price),
          quantity: i.quantity,
          addonAmount: Number(i.addonAmount ?? 0),
        }));
      const { subtotal, total } = this.recalculate(
        remaining,
        Number(order.shippingCharge),
        Number(order.discount),
        order.discountType || 'flat',
      );

      const timeline = [
        ...this.parseTimeline(order.timeline),
        {
          type: 'item_removed',
          visibility: 'public',
          timestamp: new Date().toISOString(),
          ...(performedBy ? { performedBy } : {}),
          note: `Item removed: ${(removedItem as any).isManual ? (removedItem as any).manualName : removedItem.productId?.slice(0, 8)} (${removedItem.quantity}x @ ৳${Number(removedItem.price)})`,
        },
      ];

      return tx.order.update({
        where: { id: orderId },
        data: {
          subtotal,
          total,
          timeline: timeline as any,
          // First manual mutation takes ownership; an existing assignment is preserved.
          ...(shouldAutoAssign(userId, order.assignedToId)
            ? { assignedToId: userId, assignedAt: new Date() }
            : {}),
        },
        include: {
          items: {
            include: {
              product: {
                select: { id: true, name: true, images: true, slug: true },
              },
            },
          },
        },
      });
    });
    await this.invalidateAnalytics();
    await this.refreshCodAlert(orderId);
    return removed;
  }

  async bulkOrders(ids: string[]) {
    if (!ids?.length || ids.length > 500) return [];
    const drizzle = this.drizzleRead();
    if (drizzle) {
      const orders = await drizzle.repository.bulkOrders(drizzle.tenantId, ids);
      return orders.map((o: any) => this.transformOrder(o));
    }
    const orders = await this.prisma.order.findMany({
      where: { id: { in: ids } },
      include: {
        customer: {
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
          },
        },
        status: true,
        items: {
          include: {
            product: {
              select: { id: true, name: true, images: true, sku: true },
            },
            variant: {
              include: {
                attributeValues: {
                  include: {
                    attributeValue: {
                      include: {
                        attribute: { select: { name: true } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        payments: true,
        dispatches: { orderBy: { createdAt: 'desc' } },
      },
      orderBy: { createdAt: 'desc' },
    });
    return orders.map((o: any) => this.transformOrder(o));
  }

  async bulkStatusChange(ids: string[], statusId: string, userId = 'system') {
    const targetStatus = await this.prisma.orderStatus.findFirst({
      where: { id: statusId },
    });
    if (!targetStatus) throw new BadRequestException('Status not found');

    // 'Returned' restores stock — automated/system callers must never bulk-apply it.
    if (targetStatus.name === 'Returned' && isAutomatedActor(userId)) {
      throw new BadRequestException(
        'Orders cannot be bulk-marked Returned by an automated process — return confirmation is manual.',
      );
    }

    const orders = await this.prisma.order.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        displayId: true,
        timeline: true,
        statusId: true,
        assignedToId: true,
        status: { select: { name: true } },
      },
    });

    const foundIds = new Set(orders.map((o) => o.id));
    const missing = ids.filter((id) => !foundIds.has(id));

    const validIds: string[] = [];
    const failedDetails: { id: string; reason: string }[] = [];
    for (const order of orders) {
      const allowed = ORDER_TRANSITIONS[order.status.name] || [];
      if (allowed.includes(targetStatus.name)) {
        validIds.push(order.id);
      } else {
        failedDetails.push({
          id: order.id,
          reason: `Cannot transition from "${order.status.name}" to "${targetStatus.name}"`,
        });
      }
    }
    for (const missingId of missing) {
      failedDetails.push({ id: missingId, reason: 'Order not found' });
    }

    // Task 4 (Fix 8): bulk Returned collects per-order failures like the
    // cancel gate above — an exchange-linked original whose exchange is not
    // delivered + return not arrived lands in the failed list; the rest
    // still confirm.
    if (targetStatus.name === 'Returned') {
      const stillValid: string[] = [];
      for (const orderId of validIds) {
        try {
          await this.assertExchangeReturnReady(orderId);
          stillValid.push(orderId);
        } catch (e) {
          failedDetails.push({
            id: orderId,
            reason: (e as Error)?.message ?? 'Exchange return not ready',
          });
        }
      }
      validIds.length = 0;
      validIds.push(...stillValid);
    }

    // Task 9 (D5): bulk cancel collects per-order failures instead of
    // throwing the whole batch — an order with money still out lands in the
    // failed list with the gate message; the rest still cancel.
    if (targetStatus.name === 'Cancelled') {
      // Same gate math as outstandingRefundableBalance, batched: two
      // grouped aggregates for the whole batch instead of two aggregate
      // queries per order (500-order bulk = 1,000 queries -> 2).
      const [paidGroups, legacyGroups] = await Promise.all([
        this.prisma.payment.groupBy({
          by: ['orderId'],
          where: { orderId: { in: validIds }, status: 'PAID' },
          _sum: { amount: true },
        }),
        this.prisma.refund.groupBy({
          by: ['orderId'],
          where: {
            orderId: { in: validIds },
            status: { in: ['approved', 'completed'] },
            method: null,
          },
          _sum: { amount: true },
        }),
      ]);
      const paidByOrder = new Map(
        paidGroups.map((g) => [g.orderId, Number(g._sum.amount || 0)]),
      );
      const legacyByOrder = new Map(
        legacyGroups.map((g) => [g.orderId, Number(g._sum.amount || 0)]),
      );
      const stillValid: string[] = [];
      for (const orderId of validIds) {
        const outstanding =
          (paidByOrder.get(orderId) ?? 0) - (legacyByOrder.get(orderId) ?? 0);
        if (outstanding > 0) {
          failedDetails.push({
            id: orderId,
            reason: this.cancelBlockedMessage(outstanding),
          });
        } else {
          stillValid.push(orderId);
        }
      }
      validIds.length = 0;
      validIds.push(...stillValid);
    }

    // Bulk cancel of DISPATCHED orders: each order's dispatch is cancelled
    // with its courier first (the eligibility check + the courier push run
    // BEFORE the transaction). A blocked order lands in the failed list with
    // its reason — like the money gate — the rest still cancel.
    const bulkDispatchPlans = new Map<string, DispatchCancelPlan>();
    if (targetStatus.name === 'Cancelled' && this.dispatchCancel) {
      const stillValid: string[] = [];
      for (const orderId of validIds) {
        try {
          bulkDispatchPlans.set(
            orderId,
            await this.dispatchCancel.prepare(orderId, userId),
          );
          stillValid.push(orderId);
        } catch (e) {
          failedDetails.push({
            id: orderId,
            reason:
              (e as Error)?.message ??
              'The dispatch could not be cancelled with the courier',
          });
        }
      }
      validIds.length = 0;
      validIds.push(...stillValid);
    }

    if (validIds.length > 0) {
      await this.prisma.$transaction(async (tx) => {
        // Trigger writes one transition row per order actually changed
        // (same-status rows are skipped by its distinct-status guard).
        await setTransitionActorContext(tx, {
          actorUserId: userId ?? null,
          actorType: transitionActorTypeFor(userId),
          source: 'orders.bulkStatusChange',
        });
        await tx.order.updateMany({
          where: { id: { in: validIds } },
          data: { statusId },
        });

        // First-mutation ownership: a bulk status change may ASSIGN only orders
        // that are currently unassigned — an existing assignment is preserved.
        const assignableIds = !isAutomatedActor(userId)
          ? validIds.filter(
              (id) => orders.find((o) => o.id === id)?.assignedToId == null,
            )
          : [];
        if (assignableIds.length > 0) {
          await tx.order.updateMany({
            where: { id: { in: assignableIds } },
            data: { assignedToId: userId, assignedAt: new Date() },
          });
        }

        if (targetStatus.name === 'Cancelled') {
          for (const cancelOrderId of validIds) {
            await this.handleCancelledSideEffects(tx, cancelOrderId, userId);
            const plan = bulkDispatchPlans.get(cancelOrderId);
            if (plan) {
              await this.dispatchCancel!.apply(tx, plan, userId);
            }
          }
        }

        if (targetStatus.name === 'Confirmed') {
          for (const confirmOrderId of validIds) {
            await this.handleConfirmedSideEffects(tx, confirmOrderId, userId);
          }
        }

        if (targetStatus.name === 'Returned') {
          for (const returnOrderId of validIds) {
            await this.handleReturnedSideEffects(tx, returnOrderId, userId);
          }
        }

        if (targetStatus.name === 'Delivered') {
          for (const deliveredOrder of orders.filter((o) =>
            validIds.includes(o.id),
          )) {
            await this.handleDeliveredSideEffects(
              tx,
              deliveredOrder as any,
              userId,
            );
          }
        }

        const staffEventGroups = new Map<string, string[]>();
        for (const order of orders) {
          if (!validIds.includes(order.id)) continue;
          const tl = [
            ...this.parseTimeline(order.timeline),
            {
              status: targetStatus.name,
              timestamp: new Date().toISOString(),
              note: `Bulk status changed to ${targetStatus.name}`,
              performedBy: userId,
            },
          ];
          await tx.order.update({
            where: { id: order.id },
            data: {
              timeline: tl as any,
              // Chunk 1, Piece A: same-transaction recognition stamp (see
              // updateStatus). {} when the bulk target is not Delivered.
              ...recognitionPatchFromTimeline(tl),
            },
          });

          if (this.staffPerformance && userId) {
            // Collected and written below with the batched writer:
            // per-order recordStaffEvent resolves the actor's employee
            // (up to 4 lookups) for every order in the batch.
            const fromStatus = order.status?.name ?? '';
            const group = staffEventGroups.get(fromStatus) ?? [];
            group.push(order.id);
            staffEventGroups.set(fromStatus, group);
          }
        }

        if (this.staffPerformance && userId) {
          const action =
            targetStatus.name === 'Confirmed'
              ? 'confirmed'
              : targetStatus.name === 'Delivered'
                ? 'delivered'
                : targetStatus.name === 'Returned'
                  ? 'returned'
                  : targetStatus.name === 'Cancelled'
                    ? 'cancelled'
                    : 'status_change';
          for (const [fromStatus, orderIds] of staffEventGroups) {
            await this.staffPerformance.recordStaffEventsBulk(
              {
                userId,
                orderIds,
                action,
                fromStatus: fromStatus || null,
                toStatus: targetStatus.name,
                note: `Bulk status changed to ${targetStatus.name}`,
              },
              tx,
            );
          }
        }

        // Capture tracking snapshots for every order the bulk change touched.
        // firePurchaseValidated/fireRefundEvent self-gate on settings; each
        // order is isolated so one order's capture failure can never skip the
        // remaining orders' Purchases, and never rolls back the statuses.
        for (const order of orders) {
          if (!validIds.includes(order.id)) continue;
          try {
            const withItems = await tx.order.findFirst({
              where: { id: order.id },
              include: {
                items: {
                  include: {
                    product: {
                      select: {
                        id: true,
                        name: true,
                        sku: true,
                        category: { select: { name: true } },
                      },
                    },
                    combo: { select: { id: true, name: true } },
                    variant: { select: { id: true, sku: true } },
                  },
                },
                customer: true,
                payments: true,
              },
            });
            if (!withItems) continue;
            await this.firePurchaseValidated(
              targetStatus.name,
              withItems as any,
              tx,
            );
            // Same lifecycle coverage as updateStatus(); old status comes from
            // the pre-loaded order row in scope.
            await this.fireOrderStatusLifecycleEvent(
              withItems as any,
              order.status?.name,
              targetStatus.name,
              tx,
            );
            if (
              ['Cancelled', 'Returned', 'Return Pending'].includes(
                targetStatus.name,
              )
            ) {
              await this.fireRefundEvent(withItems as any, tx);
            }
          } catch (err) {
            this.logger.error(
              `Failed to capture tracking snapshot for order ${order.id} in bulk status change:`,
              err,
            );
          }
        }
      });
    }

    // Commission reversal hook (G-01): bulk-cancelled / bulk-returned orders
    // reverse approved earnings. Resilient — never breaks the bulk operation.
    if (['Cancelled', 'Returned'].includes(targetStatus.name)) {
      const reason = `Order ${targetStatus.name.toLowerCase()}`;
      try {
        for (const reversedId of validIds) {
          await this.commissionsService.reverseForOrder(
            reversedId,
            undefined,
            reason,
          );
        }
      } catch (err) {
        this.logger.warn(
          `Commission reversal hook failed for bulk ${targetStatus.name} change:`,
          err,
        );
      }
    }

    // P7 §8.6: bulk confirm/cancel/return/Delivered hook — post-commit
    // enqueue per transitioned order, non-propagating.
    if (
      ['Cancelled', 'Confirmed', 'Delivered', 'Returned'].includes(
        targetStatus.name,
      )
    ) {
      for (const bulkPushedId of validIds)
        this.notifyStoreOrderPush(bulkPushedId);
    }

    // Transactional order SMS per bulk-transitioned order (post-commit;
    // from-status from the pre-loaded rows, transition row resolved by
    // the SMS service for dedupe).
    {
      const fromById = new Map(orders.map((o) => [o.id, o.status.name]));
      for (const smsOrderId of validIds) {
        this.notifyOrderSms({
          orderId: smsOrderId,
          fromStatus: fromById.get(smsOrderId) ?? null,
          toStatus: targetStatus.name,
        });
      }
    }

    // Referral reward on bulk delivery — same idempotent hook per order.
    if (targetStatus.name === 'Delivered') {
      for (const deliveredId of validIds) {
        await this.maybeConvertReferralForOrder(deliveredId, 'delivered');
      }
    }

    await this.invalidateAnalytics();
    return {
      updated: validIds.length,
      skipped: failedDetails.length,
      failed: failedDetails.length,
      failedDetails,
      status: targetStatus.name,
    };
  }

  async bulkDispatch(courier: string, ids: string[], _userId: string) {
    const { CourierManagerService } =
      await import('../courier-manager/courier-manager.service.js');
    const { CourierTokenService } =
      await import('../courier-manager/courier-token.service.js');
    const { CacheService } = await import('../cache/cache.service.js');
    const mgr = new CourierManagerService(
      this.prisma,
      new CourierTokenService(this.prisma, new CacheService()),
    );
    return mgr.dispatch(courier, ids);
  }

  async bulkAssign(ids: string[], assignedToId: string | null) {
    // Slice C (2026-12-07): defence in depth for the DTO cap — an unbounded
    // id list here used to mean an unbounded findMany plus up to 5 queries
    // per order for the staff-event ledger (see recordStaffEventsBulk).
    if (ids.length > 500) {
      throw new BadRequestException(
        'At most 500 orders can be assigned at once.',
      );
    }
    const dw = this.drizzleWrite();
    let foundIds: string[];
    let res: { count: number };
    if (dw) {
      const assignedAt = assignedToId ? new Date() : null;
      const out = await dw.repository.bulkAssignOrders(
        dw.tenantId,
        ids,
        assignedToId,
        assignedAt,
      );
      foundIds = out.foundIds;
      res = { count: out.count };
    } else {
      const orders = await this.prisma.order.findMany({
        where: { id: { in: ids }, trashedAt: null },
        select: { id: true },
      });
      foundIds = orders.map((o) => o.id);
      const data: any = { assignedToId };
      if (assignedToId) data.assignedAt = new Date();
      else data.assignedAt = null;
      res =
        foundIds.length > 0
          ? await this.prisma.order.updateMany({
              where: { id: { in: foundIds } },
              data,
            })
          : { count: 0 };
    }

    if (this.staffPerformance && assignedToId && foundIds.length > 0) {
      // Slice C: one batched ledger write (actor resolved once) instead of
      // up to 5 queries per order. Falls back to the per-order path only if
      // the injected service predates the bulk method (stale test doubles).
      const bulk = (this.staffPerformance as any).recordStaffEventsBulk;
      if (typeof bulk === 'function') {
        await bulk.call(this.staffPerformance, {
          userId: assignedToId,
          orderIds: foundIds,
          action: 'assigned',
          note: 'Assigned to staff',
        });
      } else {
        for (const orderId of foundIds) {
          await this.staffPerformance.recordStaffEvent({
            orderId,
            userId: assignedToId,
            action: 'assigned',
            note: 'Assigned to staff',
          });
        }
      }
    }

    return { updated: res.count, total: ids.length };
  }

  async getStaff() {
    // Identity collapse (2026-12-07): the profile stores no role — staff
    // are the active profiles that hold a staff org membership (one bulk
    // internal call). Customers (non-members) never appear here.
    if (!this.centralAuth) {
      throw new ServiceUnavailableException(
        'Central auth client is not configured',
      );
    }
    const client = this.centralAuth;
    const drizzle = this.drizzleRead();
    const [profiles, members] = await Promise.all([
      drizzle
        ? (drizzle.repository.staffProfiles(drizzle.tenantId) as Promise<any[]>)
        : this.prisma.userProfile.findMany({
            where: { status: 'active' },
            select: {
              id: true,
              firstName: true,
              lastName: true,
              betterAuthUserId: true,
            },
            orderBy: { firstName: 'asc' },
          }),
      client.listOrganizationMembersInternal(client.resolveTenantIdForOrg()),
    ]);
    const roleByCentralId = new Map(
      members.map((m) => [m.userId, mapOrgRoleToUserRole(m.role)] as const),
    );
    return profiles.flatMap((p) => {
      const role = p.betterAuthUserId
        ? roleByCentralId.get(p.betterAuthUserId)
        : undefined;
      // Unknown org roles map to null — never surface them as staff.
      if (!role) return [];
      return [{ id: p.id, firstName: p.firstName, lastName: p.lastName, role }];
    });
  }

  /**
   * Public tracking DTO for displayId / phone-number lookups.
   *
   * No customer name, no street address, no phone, no payment/staff/internal
   * fields. The timeline is reduced to what a status tracker needs: the
   * status, when it happened, and the customer-facing note. `performedBy` is
   * dropped because it is a staff email address, and entries explicitly
   * marked private are excluded.
   *
   * Ordered oldest → newest so the storefront can draw its rail top-to-bottom
   * with the current step last.
   * Type: PublicDisplayOrder.
   */
  private toPublicDisplayDto(order: any): PublicDisplayOrder {
    return {
      id: order.id,
      displayId: order.displayId,
      createdAt: order.createdAt,
      status: order.status
        ? { name: order.status.name, color: order.status.color }
        : null,
      items: (order.items || []).map((i: any) => ({
        id: i.id,
        quantity: i.quantity,
        price: i.price,
        product: i.product
          ? {
              name: i.product.name,
              slug: i.product.slug,
              images: i.product.images,
            }
          : i.isManual && i.manualName
            ? // Manual line (Workstream C): no product relation — the name
              // snapshot is the only name the line has.
              { name: i.manualName, slug: null, images: [] }
            : null,
      })),
      total: order.total,
      trackingUrl:
        order.dispatches?.[0]?.trackingUrl ||
        buildTrackingUrl(
          order.courierService,
          order.courierTrackingCode,
          order.courierConsignmentId,
        ),
      timeline: this.toPublicTimeline(order.timeline),
      shipment:
        order.courierService || order.courierTrackingCode
          ? {
              courier: order.courierService || null,
              trackingCode: order.courierTrackingCode || null,
            }
          : null,
      shippingAddress:
        order.shippingAddress && typeof order.shippingAddress === 'object'
          ? {
              city: order.shippingAddress.city || null,
              district: order.shippingAddress.district || null,
            }
          : null,
    };
  }

  /**
   * Reduce the stored order timeline to its public entries.
   *
   * The column is Json and is written by many code paths with differing
   * shapes, so anything unrecognised is skipped rather than passed through.
   * Only `status`, `timestamp` and `note` survive; `performedBy`, `oldValue`,
   * `newValue` and any other internal field are dropped. Status-change rows
   * carry no `visibility` field and are public by default, whereas notes a
   * staff member explicitly marked private are not.
   */
  private toPublicTimeline(timeline: unknown): PublicTimelineEntry[] {
    if (!Array.isArray(timeline)) return [];

    return timeline
      .filter(
        (t: any) => t && typeof t === 'object' && t.visibility !== 'private',
      )
      .map((t: any) => ({
        status: typeof t.status === 'string' ? t.status : '',
        timestamp:
          t.timestamp instanceof Date
            ? t.timestamp.toISOString()
            : typeof t.timestamp === 'string'
              ? t.timestamp
              : '',
        ...(typeof t.note === 'string' && t.note.trim()
          ? { note: t.note }
          : {}),
      }))
      .filter((t) => t.status || t.note)
      .sort((a, b) => {
        // Unparseable timestamps sort last rather than corrupting the order.
        const at = Date.parse(a.timestamp);
        const bt = Date.parse(b.timestamp);
        if (Number.isNaN(at)) return 1;
        if (Number.isNaN(bt)) return -1;
        return at - bt;
      });
  }

  /**
   * Slightly richer DTO for view-token-authenticated guest tracking.
   * Still no payment/staff/internal fields; allows customer name and
   * city-level shipping info for order confirmation.
   * Type: PublicTokenOrder.
   */
  private toPublicTokenDto(order: any): PublicTokenOrder {
    return {
      ...this.toPublicDisplayDto(order),
      customer: order.customer ? { name: order.customer.name || '' } : null,
      shippingAddress:
        order.shippingAddress && typeof order.shippingAddress === 'object'
          ? {
              city: order.shippingAddress.city || '',
              zone: order.shippingAddress.zone || '',
              district: order.shippingAddress.district || '',
            }
          : null,
      // Same redaction as the display DTO: a token is a bearer secret found in
      // a customer's own order link, not a licence to expose staff identities.
      timeline: this.toPublicTimeline(order.timeline).map((t) => ({
        status: t.status,
        timestamp: t.timestamp,
        ...(t.note ? { note: t.note } : {}),
      })),
    };
  }

  /** Public order lookup by phone — bounded to 10 most recent, minimal fields only. */
  async findByPhone(phone: string) {
    const normalized = normalizePhone(phone);
    if (!normalized) {
      throw new BadRequestException(
        'Invalid Bangladeshi phone number format. Use 01XXXXXXXXX or +8801XXXXXXXXX.',
      );
    }

    if (normalized.length > 20) {
      throw new BadRequestException('Invalid phone number');
    }

    const drizzle = this.drizzleRead();
    if (drizzle) {
      const orders = await drizzle.repository.findByPhone(
        drizzle.tenantId,
        normalized,
      );
      return orders.map((o) => this.toPublicDisplayDto(o));
    }
    const orders = await this.prisma.order.findMany({
      where: {
        trashedAt: null,
        kind: 'SALE',
        OR: [{ guestPhone: normalized }, { customer: { phone: normalized } }],
      },
      select: PUBLIC_DISPLAY_SELECT,
      orderBy: { createdAt: 'desc' },
      take: 10,
    });

    return orders.map((o) => this.toPublicDisplayDto(o));
  }

  /** Public order-number (displayId) lookup — strictly no-PII DTO, viewToken never accepted. */
  async findByDisplayId(displayId: string) {
    let queryStr = displayId.trim();
    if (queryStr.length > 100) {
      throw new BadRequestException('Invalid order reference');
    }
    if (queryStr.startsWith('#')) {
      queryStr = queryStr.substring(1).trim();
    }

    const drizzle = this.drizzleRead();
    if (drizzle) {
      const order = await drizzle.repository.findByDisplayId(
        drizzle.tenantId,
        queryStr,
      );
      if (!order) throw new NotFoundException('Order not found');
      return this.toPublicDisplayDto(order);
    }
    const order = await this.prisma.order.findFirst({
      where: {
        trashedAt: null,
        kind: 'SALE',
        displayId: { equals: queryStr, mode: 'insensitive' },
      },
      select: PUBLIC_DISPLAY_SELECT,
    });
    if (!order) throw new NotFoundException('Order not found');
    return this.toPublicDisplayDto(order);
  }

  /** Guest tracking lookup by secret viewToken — never treated as displayId. */
  async findByViewToken(viewToken: string) {
    const queryStr = viewToken.trim();
    if (queryStr.length > 100) {
      throw new BadRequestException('Invalid token');
    }

    const drizzle = this.drizzleRead();
    if (drizzle) {
      const order = await drizzle.repository.findByViewToken(
        drizzle.tenantId,
        queryStr,
      );
      if (!order) throw new NotFoundException('Order not found');
      return this.toPublicTokenDto(order);
    }
    const order = await this.prisma.order.findFirst({
      where: { trashedAt: null, viewToken: queryStr },
      select: PUBLIC_TOKEN_SELECT,
    });
    if (!order) throw new NotFoundException('Order not found');
    return this.toPublicTokenDto(order);
  }

  async rotateViewToken(orderId: string) {
    const dw = this.drizzleWrite();
    if (dw) {
      const updated = await dw.repository.rotateViewToken(
        dw.tenantId,
        orderId,
        randomUUID(),
      );
      if (!updated) throw new NotFoundException('Order not found');
      return updated;
    }
    const order = await this.prisma.order.findFirst({
      where: { id: orderId },
    });
    if (!order || order.trashedAt)
      throw new NotFoundException('Order not found');
    const viewToken = randomUUID();
    const updated = await this.prisma.order.update({
      where: { id: orderId },
      data: { viewToken },
      select: { id: true, viewToken: true, displayId: true },
    });
    return updated;
  }

  async cancelByCustomer(orderId: string, token: string) {
    if (!token) throw new ForbiddenException('View token is required');
    const order = await this.prisma.order.findFirst({
      where: { id: orderId },
      include: { status: true },
    });
    if (!order || order.trashedAt || order.viewToken !== token) {
      throw new NotFoundException('Order not found');
    }
    const cancelled = await this.prisma.orderStatus.findFirst({
      where: { name: 'Cancelled' },
    });
    if (!cancelled) {
      throw new BadRequestException('Cancelled status not configured');
    }
    const allowed = ORDER_TRANSITIONS[order.status.name] || [];
    if (!allowed.includes('Cancelled')) {
      throw new BadRequestException(
        `Order in "${order.status.name}" status cannot be cancelled`,
      );
    }
    // Task 9 (D5): customer cancel blocked while money is still out — the
    // customer must contact support for a refund first.
    await this.assertNoOutstandingForCancel(orderId);
    const timeline = [
      ...this.parseTimeline(order.timeline),
      {
        status: cancelled.name,
        timestamp: new Date().toISOString(),
        note: 'Cancelled by customer',
      },
    ];
    const updated = await this.prisma.$transaction(async (tx) => {
      await setTransitionActorContext(tx, {
        actorUserId: null,
        actorType: 'customer',
        note: 'Cancelled by customer',
        source: 'orders.cancelByCustomer',
      });
      const u = await tx.order.update({
        where: { id: orderId },
        data: { statusId: cancelled.id, timeline: timeline as any },
        include: { status: true },
      });

      await this.handleCancelledSideEffects(tx, orderId, 'customer');

      // Capture the refund snapshot inside the same transaction as the cancel.
      // fireRefundEvent self-gates on settings; the block is wrapped so a
      // capture-side failure can never roll back the cancellation.
      try {
        const refundOrder = await tx.order.findFirst({
          where: { id: orderId },
          include: {
            items: {
              include: {
                product: {
                  select: {
                    id: true,
                    name: true,
                    sku: true,
                    category: { select: { name: true } },
                  },
                },
                combo: { select: { id: true, name: true } },
                variant: { select: { id: true, sku: true } },
              },
            },
            customer: true,
          },
        });
        if (refundOrder) {
          await this.fireRefundEvent(refundOrder as any, tx);
          // Customer-initiated cancellation is a genuine Cancelled transition.
          await this.fireOrderStatusLifecycleEvent(
            refundOrder as any,
            order.status?.name,
            'Cancelled',
            tx,
          );
        }
      } catch (err) {
        this.logger.error(
          `Failed to capture refund snapshot for order ${orderId}:`,
          err,
        );
      }

      return u;
    });

    this.events.emit({
      type: 'order.status_changed',
      data: {
        id: updated.id,
        displayId: updated.displayId,
        statusId: cancelled.id,
        statusName: cancelled.name,
      },
    });

    this.notifyOrderSms({
      orderId: updated.id,
      fromStatus: order.status?.name ?? null,
      toStatus: cancelled.name,
    });

    // Commission reversal hook (G-01): customer cancellation reverses approved
    // earnings on the order. Resilient — never breaks the cancel flow.
    try {
      await this.commissionsService.reverseForOrder(
        orderId,
        undefined,
        'Order cancelled',
      );
    } catch (err) {
      this.logger.warn(
        `Commission reversal hook failed for customer-cancelled order ${orderId}:`,
        err,
      );
    }

    // P7 §8.6: customer-cancel hook — post-commit enqueue, non-propagating.
    this.notifyStoreOrderPush(orderId);

    await this.invalidateAnalytics();
    return updated;
  }

  async trash(orderId: string, performedBy?: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId },
      include: { status: true },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.trashedAt)
      throw new BadRequestException('Order is already trashed');

    // Trash is a soft delete, NOT a cancellation. Once physical units have
    // left the warehouse (Shipping/Delivered/Partial/return lifecycle) the
    // stock ledger must stay exactly as it is: running the cancel release
    // would add back units that were really sold or returned and inflate
    // on-hand stock. Pre-dispatch orders still hold a reservation, so their
    // hold is released as before.
    const goodsAlreadyLeft = ITEM_EDIT_BLOCKED_STATUSES.has(order.status.name);

    const timeline = [
      ...this.parseTimeline(order.timeline),
      {
        type: 'trash',
        status: order.status.name,
        timestamp: new Date().toISOString(),
        note: 'Order moved to trash',
        performedBy: performedBy || 'system',
      },
    ];

    const dwTrash = goodsAlreadyLeft ? this.drizzleWrite() : null;
    const dwCancelReturn = goodsAlreadyLeft
      ? null
      : this.drizzleCancelReturnSelection();
    if (dwCancelReturn) {
      // Packet28-A whole tx: trashedAt claim + timeline/
      // recognition + restoreForOrder leaf, one pool.
      await dwCancelReturn.repository.trashOrderCancelReturn(
        dwCancelReturn.tenantId,
        {
          orderId,
          timeline,
          recognition: recognitionPatchFromTimeline(timeline),
          performedBy,
        },
      );
      // Post-commit (Prisma invalidated inside the tx).
      await this.cache?.invalidateByPrefix('product:');
    } else if (dwTrash) {
      // Goods-left branch: single order update, no stock
      // release (pre-dispatch branch below stays Prisma).
      await dwTrash.repository.trashOrderWrite(
        dwTrash.tenantId,
        orderId,
        new Date(),
        timeline,
        recognitionPatchFromTimeline(timeline),
      );
    } else
      await this.prisma.$transaction(async (tx) => {
        await tx.order.update({
          where: { id: orderId },
          data: {
            trashedAt: new Date(),
            timeline: timeline as any,
            // Chunk 1, Piece A: the trash entry carries status=current status
            // — on a Delivered order that entry IS a Delivered transition
            // under the contract (latest wins), so re-derive in the same tx.
            ...recognitionPatchFromTimeline(timeline),
          },
        });

        if (!goodsAlreadyLeft) {
          await this.handleCancelledSideEffects(tx, orderId, performedBy);
        }
      });

    this.events.emit({
      type: 'order.trashed',
      data: { id: order.id, displayId: order.displayId },
    });

    await this.invalidateAnalytics();
    return { success: true, message: 'Order moved to trash' };
  }

  async restore(orderId: string, performedBy?: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId },
      include: { status: true },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (!order.trashedAt) throw new BadRequestException('Order is not trashed');

    const timeline = [
      ...this.parseTimeline(order.timeline),
      {
        type: 'restore',
        timestamp: new Date().toISOString(),
        ...(performedBy ? { performedBy } : {}),
        note: 'Order restored from trash',
      },
    ];

    // Mirror of trash() (stock audit #2, owner 2026-10-23): trash RELEASED
    // the stock hold of every pre-dispatch order, so a restore must
    // re-establish it — otherwise the revived order sits in Confirmed/
    // Pending holding nothing and its units can be sold twice.
    // verifyStockForOrder restores the invariant and THROWS when the stock
    // is no longer available, failing the restore loudly instead of
    // reviving an unfulfillable order. Skipped exactly where trash also
    // skipped the release: goods-already-left statuses (their ledger must
    // not move) and Cancelled (a cancelled order must hold no stock; its
    // Hold/Confirmed revival re-verifies through the status path).
    const goodsAlreadyLeft = ITEM_EDIT_BLOCKED_STATUSES.has(order.status.name);
    const mustReReserve =
      !goodsAlreadyLeft && order.status.name !== 'Cancelled';

    const dwRestore = !mustReReserve ? this.drizzleWrite() : null;
    if (dwRestore) {
      // No-re-reserve branch: single order update, no stock
      // verification (re-reserve branch below stays Prisma).
      await dwRestore.repository.restoreOrderWrite(
        dwRestore.tenantId,
        orderId,
        timeline,
      );
    } else
      await this.prisma.$transaction(async (tx) => {
        await tx.order.update({
          where: { id: orderId },
          data: {
            trashedAt: null,
            timeline: timeline as any,
          },
        });

        if (mustReReserve) {
          await this.verifyStockForOrder(orderId, tx);
        }
      });

    this.events.emit({
      type: 'order.restored',
      data: { id: order.id, displayId: order.displayId },
    });

    await this.invalidateAnalytics();
    return { success: true, message: 'Order restored from trash' };
  }

  async backfillViewTokens() {
    // Slice C (2026-12-07): the old code loaded EVERY token-less order into
    // memory and updated it with one query per row — an unbounded read plus
    // N+1 writes on a table that grows daily. The backfill now walks the set
    // in bounded id-ordered batches of 500 (the `viewToken IS NULL` leg can
    // use the existing unique btree on viewToken). Each row still needs its
    // own update — every row mints a distinct random token, so a single
    // updateMany cannot do this — but memory is O(batch) and the endpoint
    // can no longer snapshot the whole table. Same { updated, total } shape.
    const BATCH = 500;
    let updated = 0;
    let cursor: string | undefined;
    const dw = this.drizzleWrite();
    if (dw) {
      for (;;) {
        const out = await dw.repository.backfillViewTokensBatch(
          dw.tenantId,
          cursor ?? null,
          BATCH,
        );
        if (out.ids.length === 0) break;
        updated += out.updated;
        if (out.ids.length < BATCH) break;
        cursor = out.ids[out.ids.length - 1];
      }
      return { updated, total: updated };
    }
    for (;;) {
      const batch = await this.prisma.order.findMany({
        where: {
          viewToken: null,
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        select: { id: true },
        orderBy: { id: 'asc' },
        take: BATCH,
      });
      if (batch.length === 0) break;
      for (const o of batch) {
        await this.prisma.order.update({
          where: { id: o.id },
          data: { viewToken: randomUUID() },
        });
        updated += 1;
      }
      if (batch.length < BATCH) break;
      cursor = batch[batch.length - 1].id;
    }
    return { updated, total: updated };
  }

  async transitionOrderStatus(
    orderId: string,
    newStatus: string,
    performedBy?: string,
  ) {
    // Packet23-B 'orders.status-transition': non-stock
    // targets only (lifecycle event unmapped for them, no
    // timeline write on this path). Stock targets and
    // Hold-from-Cancelled stay on the Prisma tx below.
    const drizzleTransition = [
      'Confirmed',
      'Cancelled',
      'Delivered',
      'Returned',
    ].includes(newStatus)
      ? null
      : this.drizzleHarder('orders.status-transition');
    if (drizzleTransition) {
      const order = await this.prisma.order.findFirst({
        where: { id: orderId },
        include: { status: true },
      });
      if (!order || order.trashedAt)
        throw new NotFoundException(`Order ${orderId} not found`);
      if (order.status.name === 'Partial' && isAutomatedActor(performedBy)) {
        throw new BadRequestException(
          'Order is Partial: automated processes cannot change its status. It must be changed manually.',
        );
      }
      const currentStatus = order.status.name;
      const allowed = ORDER_TRANSITIONS[currentStatus];
      if (!allowed || !allowed.includes(newStatus)) {
        throw new BadRequestException(
          `Cannot transition from "${currentStatus}" to "${newStatus}". Allowed: ${allowed?.join(', ') || 'none'}`,
        );
      }
      if (!(newStatus === 'Hold' && currentStatus === 'Cancelled')) {
        const targetStatus = await this.prisma.orderStatus.findFirst({
          where: { name: newStatus },
        });
        if (!targetStatus)
          throw new NotFoundException(`Status "${newStatus}" not found`);
        const transitioned =
          await drizzleTransition.repository.statusTransition(
            drizzleTransition.tenantId,
            {
              orderId,
              fromStatusId: order.statusId,
              toStatusId: targetStatus.id,
              toStatusName: newStatus,
              actor: {
                userId: performedBy ?? null,
                actorType: transitionActorTypeFor(performedBy),
                note: null,
                source: 'orders.transitionOrderStatus',
              },
              staffEvent: null,
              include: 'none',
            },
          );
        if (!transitioned)
          throw new ConflictException(
            'Order status changed concurrently — reload and retry',
          );
        await this.invalidateAnalytics();
        return { success: true, from: currentStatus, to: newStatus };
      }
      // Hold-from-Cancelled: stock re-hold, Prisma-pinned below.
    }
    const result = await this.prisma.$transaction(async (tx) => {
      const order = await tx.order.findFirst({
        where: { id: orderId },
        include: {
          status: true,
          items: { include: { product: true, variant: true } },
        },
      });
      if (!order || order.trashedAt)
        throw new NotFoundException(`Order ${orderId} not found`);

      // AUTHORITATIVE RULE: 'Partial' is an automation-stopped order state.
      // Only manual staff action may move it (see updateStatus for details).
      if (order.status.name === 'Partial' && isAutomatedActor(performedBy)) {
        throw new BadRequestException(
          'Order is Partial: automated processes cannot change its status. It must be changed manually.',
        );
      }

      const currentStatus = order.status.name;
      const allowed = ORDER_TRANSITIONS[currentStatus];
      if (!allowed || !allowed.includes(newStatus)) {
        throw new BadRequestException(
          `Cannot transition from "${currentStatus}" to "${newStatus}". Allowed: ${allowed?.join(', ') || 'none'}`,
        );
      }

      // 'Returned' restores stock — automated/system actors must never set it.
      if (newStatus === 'Returned' && isAutomatedActor(performedBy)) {
        throw new BadRequestException(
          'Order cannot be marked Returned by an automated process — it must be manually confirmed from the order detail page.',
        );
      }

      const targetStatus = await tx.orderStatus.findFirst({
        where: { name: newStatus },
      });
      if (!targetStatus)
        throw new NotFoundException(`Status "${newStatus}" not found`);

      await setTransitionActorContext(tx, {
        actorUserId: performedBy ?? null,
        actorType: transitionActorTypeFor(performedBy),
        source: 'orders.transitionOrderStatus',
      });
      await tx.order.update({
        where: { id: orderId },
        data: { statusId: targetStatus.id },
      });

      // Lifecycle coverage for this (currently unused) transition path, so a
      // future caller gets the same events as updateStatus().
      await this.fireOrderStatusLifecycleEvent(
        order as any,
        currentStatus,
        newStatus,
        tx,
      );

      await this.executeTransitionSideEffects(
        tx,
        order,
        currentStatus,
        newStatus,
        performedBy,
      );

      return { success: true, from: currentStatus, to: newStatus };
    });

    // Commission reversal hook (G-01): a transition into cancelled/returned
    // reverses approved earnings on the order. Resilient — never breaks the
    // transition result.
    if (['Cancelled', 'Returned'].includes(newStatus)) {
      try {
        await this.commissionsService.reverseForOrder(
          orderId,
          undefined,
          `Order ${newStatus.toLowerCase()}`,
        );
      } catch (err) {
        this.logger.warn(
          `Commission reversal hook failed on transition to ${newStatus} for ${orderId}:`,
          err,
        );
      }
    }

    // P7 §8.6: transition hook — post-commit enqueue, non-propagating
    // (confirm included: a confirm holds the remote order, Boss 2026-11-24).
    if (
      ['Cancelled', 'Confirmed', 'Delivered', 'Returned'].includes(newStatus)
    ) {
      this.notifyStoreOrderPush(orderId);
    }

    // Recognition input changed (statusId drives delivered-only revenue) —
    // drop cached analytics like updateStatus/cancelByCustomer do.
    await this.invalidateAnalytics();

    return result;
  }

  private async executeTransitionSideEffects(
    tx: Prisma.TransactionClient,
    order: any,
    fromStatus: string,
    toStatus: string,
    performedBy?: string,
  ) {
    switch (toStatus) {
      case 'Confirmed':
        await this.handleConfirmedSideEffects(tx, order.id, performedBy);
        break;
      case 'Hold':
        // Cancelled orders released their reservation; a Hold must hold stock.
        // Restore the invariant (throws when stock is no longer available).
        if (fromStatus === 'Cancelled') {
          await this.verifyStockForOrder(order.id, tx);
        }
        break;
      case 'Cancelled':
        await this.handleCancelledSideEffects(tx, order.id, performedBy);
        break;
      case 'Returned':
        await this.handleReturnedSideEffects(tx, order.id, performedBy);
        break;
      case 'Delivered':
        await this.handleDeliveredSideEffects(tx, order, performedBy);
        break;
    }
  }

  private async handleConfirmedSideEffects(
    tx: Prisma.TransactionClient,
    orderId: string,
    performedBy?: string,
  ) {
    await this.takeCostSnapshot(orderId, tx);
    await this.verifyStockForOrder(orderId, tx);
  }

  private async handleCancelledSideEffects(
    tx: Prisma.TransactionClient,
    orderId: string,
    performedBy?: string,
  ) {
    await this.cancelReturnStock.releaseForCancellation({
      orderId,
      performedBy,
      tx,
    });
  }

  private async handleReturnedSideEffects(
    tx: Prisma.TransactionClient,
    orderId: string,
    performedBy?: string,
  ) {
    // Hardening (2) STOCK AUTHORITY: a status change NEVER writes stock
    // directly. Manual mark-Returned goes find-or-create linked Return →
    // guarded receive (restoreStockForReturnTx — flag + status in the SAME
    // tx as the movement; reconciled rows are no-ops, so an already-received
    // full return moves to Returned with ZERO stock writes here).
    const db = tx as any;
    const all = ((await db.return.findMany({
      where: { orderId },
      orderBy: { createdAt: 'asc' },
    })) ?? []) as any[];
    const active = all.filter((r) => r?.status !== 'CLOSED');
    const arrived = (r: any) =>
      r?.status === 'RECEIVED' ||
      r?.status === 'RESTOCKED' ||
      !!r?.stockReconciled;
    const unarrived = active.filter((r) => !arrived(r));
    if (unarrived.length > 0) {
      const first = unarrived[0];
      throw new BadRequestException(
        `Cannot mark Returned yet — return ${first.displayId ?? first.id} ` +
          `has not arrived (needs RECEIVED or RESTOCKED).`,
      );
    }
    const reconciledHistory = all.some(
      (r) => r?.status === 'RESTOCKED' || !!r?.stockReconciled,
    );
    let targets = active.filter(
      (r) => !r?.stockReconciled && r?.status !== 'RESTOCKED',
    );
    if (targets.length === 0 && active.length === 0 && !reconciledHistory) {
      // Find-or-create: no linked return and nothing ever reconciled — the
      // legacy manual path. Auto-create ONE FULL return scoped to the order's
      // items, then receive it through the guarded path below.
      const snapshot = await orderItemsSnapshotForClient(tx, orderId);
      if (snapshot.length > 0) {
        // Q17 (owner 2026-10-23): customized lines are non-returnable. The
        // dedicated Create-return flow enforces this, but this legacy
        // auto-create branch skipped the check — marking a customized
        // order "Returned" silently created + received a FULL return and
        // applied the received-returns deduction (staging ORD-261024-0005,
        // 2026-10-24). Guard ONLY this branch: returns that already exist
        // came through the guarded staff flow or the exempt courier flow
        // (an external fulfillment fact), and an arrived linked return
        // must still let the status proceed.
        const originalItems = (db as any).orderItem?.findMany
          ? await (db as any).orderItem.findMany({
              where: { orderId },
              select: {
                productId: true,
                variantId: true,
                customization: true,
                product: { select: { name: true } },
              },
            })
          : [];
        assertNoCustomizedLines(
          (originalItems ?? []) as any[],
          snapshot as any[],
          hasCustomization,
        );
        const created = await db.return.create({
          data: {
            orderId,
            displayId: await generateReturnDisplayId(tx),
            type: 'FULL',
            status: 'REQUESTED',
            source: 'STAFF',
            items: snapshot,
            reason: 'Auto-created on manual Returned confirmation',
          },
        });
        targets = [created];
        this.logger.log(
          `Order ${orderId} manually marked Returned with no linked return — ` +
            `auto-created ${(created as any)?.displayId ?? (created as any)?.id} ` +
            `(type=FULL, source=STAFF).`,
        );
      }
    }
    for (const target of targets) {
      const rowItems = Array.isArray(target?.items) ? target.items : [];
      if (rowItems.length === 0 && target?.type !== 'FULL') {
        // Unknown split on a partial leg — staff confirm exact quantities via
        // mark-received. Never fabricate a full-order snapshot for a PARTIAL.
        this.logger.warn(
          `Order ${orderId} marked Returned with an item-less ${target?.type} return ` +
            `${target?.displayId ?? target?.id} — stock held for staff confirmation.`,
        );
        continue;
      }
      const items =
        rowItems.length > 0
          ? rowItems
          : await orderItemsSnapshotForClient(tx, orderId);
      if (items.length === 0) continue;
      await restoreStockForReturnTx(
        { db: tx, cancelReturnStock: this.cancelReturnStock },
        target.id,
        { items, performedBy },
      );
    }
  }

  /**
   * Task 4 (Fix 8): BOTH-signals gate for confirming an exchange-linked
   * original Returned — every exchange order DELIVERED (dispatch) AND every
   * Return(EXCHANGE) leg RECEIVED/RESTOCKED.
   *
   * Unlinked orders pass straight through. Legacy exchanges (pre-Feature, no
   * Return record) gate on delivery only. Fail-CLOSED when exchange children
   * are known but the delivery state is unknown (dispatch surface missing or
   * query throws): the gate blocks with an explicit error rather than
   * allowing Returned on no evidence. Zero-exchange orders keep the lenient
   * path — a return-leg query failure with nothing to gate on still passes.
   */
  private async assertExchangeReturnReady(id: string): Promise<void> {
    const db = this.prisma as any;
    if (typeof db?.order?.findMany !== 'function') return;
    let children: any[];
    try {
      children =
        (await db.order.findMany({
          where: { exchangeOfOrderId: id, trashedAt: null },
          select: { id: true, displayId: true },
        })) ?? [];
    } catch {
      return;
    }
    // An order is never its own exchange child (also keeps arg-insensitive
    // test doubles from false-positiving on the order row itself).
    const exchanges = (children ?? []).filter((e) => e?.id !== id);
    let exReturns: any[] = [];
    if (typeof db?.return?.findMany === 'function') {
      try {
        exReturns =
          (await db.return.findMany({
            where: { orderId: id, type: 'EXCHANGE' },
            select: { id: true, displayId: true, status: true },
          })) ?? [];
      } catch {
        exReturns = [];
      }
    }
    if (exchanges.length === 0 && exReturns.length === 0) return;

    if (exchanges.length > 0) {
      // Fail-CLOSED: with known exchange children, an unknown delivery state
      // must block — never silently allow Returned. (Zero-exchange orders
      // keep the lenient path: nothing to gate on.)
      if (typeof db?.dispatch?.findMany !== 'function') {
        throw new BadRequestException(
          'Cannot mark Returned yet — exchange delivery state is unknown. ' +
            'Verify the exchange order delivery before confirming.',
        );
      }
      let dispatches: any[];
      try {
        dispatches =
          (await db.dispatch.findMany({
            where: { orderId: { in: exchanges.map((e) => e.id) } },
            select: { orderId: true, status: true },
          })) ?? [];
      } catch {
        throw new BadRequestException(
          'Cannot mark Returned yet — exchange delivery state is unknown. ' +
            'Verify the exchange order delivery before confirming.',
        );
      }
      const delivered = new Set(
        (dispatches ?? [])
          .filter((d) => d?.status === 'DELIVERED')
          .map((d) => d.orderId),
      );
      const undelivered = exchanges.filter((e) => !delivered.has(e.id));
      if (undelivered.length > 0) {
        const first = undelivered[0];
        throw new BadRequestException(
          `Cannot mark Returned yet — exchange order ${first.displayId ?? first.id} ` +
            `has not been delivered.`,
        );
      }
    }

    if (exReturns.length > 0) {
      const unarrived = exReturns.filter(
        (r) => r?.status !== 'RECEIVED' && r?.status !== 'RESTOCKED',
      );
      if (unarrived.length > 0) {
        const first = unarrived[0];
        throw new BadRequestException(
          `Cannot mark Returned yet — return ${first.displayId ?? first.id} ` +
            `has not arrived (needs RECEIVED or RESTOCKED).`,
        );
      }
    }
  }

  private async handleDeliveredSideEffects(
    tx: Prisma.TransactionClient,
    order: any,
    performedBy?: string,
  ) {
    // COD cash payment verification on delivery — a single path for manual,
    // bulk, and courier-sync deliveries (idempotent: only UNPAID → PAID).
    //
    // verifiedBy is a FK to UserProfile(id), but the status endpoints receive
    // the acting staff member's EMAIL as performedBy (see
    // OrdersController.updateStatus) — writing it raw violates
    // Payment_verifiedBy_fkey. Resolve to the staff user id the way the
    // verify path does (PaymentsService.verify writes the user id, never an
    // email).
    //
    // Errors here MUST propagate: a failed statement swallowed inside this
    // Postgres transaction poisons it into a silent rollback — the API would
    // return the in-transaction Delivered object with HTTP 200 while the DB
    // still holds Shipping. Never catch around these writes.
    const codPayment = await tx.payment.findFirst({
      where: {
        orderId: order.id,
        gatewayCode: 'cash',
        status: PaymentStatus.UNPAID,
      },
    });
    if (codPayment) {
      const verifierId = await this.resolvePaymentVerifierId(tx, performedBy);
      await tx.payment.update({
        where: { id: codPayment.id },
        data: {
          status: PaymentStatus.PAID,
          verifiedBy: verifierId,
          verifiedAt: new Date(),
        },
      });
    }

    // Final stock deduction on delivery.
    // Idempotent: managed stock only deducts when managedStockDeducted === false;
    // physical reservation only when ACTIVE (already-CONSUMED exits cleanly).
    //
    // Owner decision 2026-10-23 (stock audit #1): a failed deduction must
    // NEVER be swallowed. The old try/catch + strict:false let an order show
    // Delivered while its stock was never deducted — a silent wrong figure
    // in every downstream report. Now strict, and errors propagate: the
    // status transaction rolls back, Delivered does not persist, and the
    // failure is loud (staff action / courier webhook retry) instead of
    // invisible. Same posture as the dispatch HANDED_OVER deduction.
    await this.orderStockDeduct.deductForOrder({
      orderId: order.id,
      reference: `Order Delivered: ${order.displayId || order.id}`,
      performedBy,
      tx,
      strict: true,
    });
  }

  /**
   * Resolve a status-actor string to a UserProfile id for Payment.verifiedBy.
   * Staff endpoints pass the user EMAIL as performedBy — look it up so the FK
   * holds. Automated actors ('system', webhooks, reconcile) and unknown emails
   * have no user row; the column is nullable so they resolve to null.
   * A raw user id passes through untouched (verify-path pattern).
   */
  private async resolvePaymentVerifierId(
    tx: Prisma.TransactionClient,
    actor?: string,
  ): Promise<string | null> {
    if (!actor || isAutomatedActor(actor)) return null;
    if (actor.includes('@')) {
      const user = await tx.userProfile.findFirst({
        where: { email: actor },
        select: { id: true },
      });
      return user?.id ?? null;
    }
    return actor;
  }

  private async takeCostSnapshot(
    orderId: string,
    tx?: Prisma.TransactionClient,
  ) {
    const order = await (tx || this.prisma).order.findFirst({
      where: { id: orderId },
      include: {
        items: {
          include: {
            product: { select: { standardCost: true, availabilityMode: true } },
            variant: { select: { standardCost: true } },
          },
        },
      },
    });

    if (!order) return;

    for (const item of order.items) {
      // Manual lines (Workstream C): their cost was frozen at creation from
      // the staff-entered cost (or price, 'not_set') and is NEVER
      // overwritten — no standardCost, no FIFO actual exists for them.
      if ((item as any).isManual) continue;
      const cost = item.variant?.standardCost ?? item.product?.standardCost;
      if (cost != null) {
        await (tx || this.prisma).orderItem.update({
          where: { id: item.id },
          data: {
            costSnapshot: cost,
            costType: 'estimated',
          },
        });
      }
    }
  }

  /**
   * Confirm-time stock verification + physical allocation. Public because
   * exchange orders are born Confirmed and must run the exact same pass —
   * previously they skipped it, so the physical allocation a normal order
   * gets at confirm never happened for an exchange and delivery-time
   * deduction had nothing allocated to deduct.
   */
  async verifyStockForOrder(orderId: string, tx: Prisma.TransactionClient) {
    const order = await tx.order.findFirst({
      where: { id: orderId },
      include: {
        items: {
          include: {
            product: {
              select: {
                id: true,
                availabilityMode: true,
                manageStock: true,
                type: true,
                warehouseId: true,
                name: true,
                syncManagedStock: true,
              },
            },
            variant: { select: { id: true } },
          },
        },
      },
    });

    if (!order) return;

    // Resolve or create ACTIVE cycle
    let cycle = await tx.orderStockCycle.findFirst({
      where: { orderId, status: 'ACTIVE' },
    });
    if (!cycle) {
      cycle = await tx.orderStockCycle.create({
        data: { orderId, status: 'ACTIVE' },
      });
    }
    const cycleId = cycle.id;

    const imEnabled = await this.stockRouter.isInventoryManagementEnabled(tx);

    for (const item of order.items) {
      // ── 1. Combo Items ───────────────────────────────────────────────────────
      if (item.comboId) {
        const components = await tx.orderItemComboComponent.findMany({
          where: { orderItemId: item.id },
          include: { product: true },
        });

        for (const comp of components) {
          const compProduct = comp.product;
          if (compProduct.availabilityMode === 'ALWAYS_OUT_OF_STOCK') {
            throw new BadRequestException(
              `Product "${compProduct.name}" in combo is out of stock and cannot be ordered`,
            );
          }

          // A. Managed Stock reserve if not already reserved
          if (
            compProduct.availabilityMode === 'MANAGED_STOCK' &&
            compProduct.manageStock
          ) {
            if (!comp.managedStockReserved) {
              const avail = await this.stockService.getAvailableStock(
                comp.productId,
                comp.variantId ?? undefined,
                tx,
              );
              if (avail.available < comp.totalQuantity) {
                throw new BadRequestException(
                  `Insufficient managed stock for combo component "${compProduct.name}". Available: ${avail.available}, needed: ${comp.totalQuantity}.`,
                );
              }
              await this.stockService.operate('reserve', {
                productId: comp.productId,
                variantId: comp.variantId ?? undefined,
                quantity: comp.totalQuantity,
                reference: `Order Confirm Reserve: ${order.displayId}`,
                performedBy: 'system',
                tx,
              });
              await tx.orderItemComboComponent.update({
                where: { id: comp.id },
                data: { managedStockReserved: true },
              });
            }
          }

          // B. Physical Stock reserve if applicable and IM is ON
          const decision = this.stockRouter.resolve(
            compProduct.availabilityMode,
            'allocate',
            imEnabled,
            compProduct.syncManagedStock ?? undefined,
          );

          if (decision.pi !== 'skip') {
            // Availability SUMMED across bin rows per warehouse, candidates
            // in preference order (product warehouse first) — the same
            // shape as resolveAndApplyStock's allocate branch. The old
            // pinned single-row check threw a false "insufficient" for
            // stock split across bins/warehouses.
            const availability = await this.physicalAvailabilityByWarehouse(
              tx,
              comp.productId,
              comp.variantId,
            );
            if (availability.rowCount === 0) {
              throw new BadRequestException(
                `"${compProduct.name}" in combo has no physical stock record. Cannot confirm order without physical stock when Inventory Management is active.`,
              );
            }

            const alreadyReserved =
              await this.stockService.hasExistingPhysicalReservation(
                orderId,
                undefined,
                comp.id,
                cycleId,
                tx,
              );

            if (!alreadyReserved) {
              const chosenWh = this.choosePhysicalWarehouse(
                availability.byWarehouse,
                compProduct.warehouseId,
                comp.totalQuantity,
              );
              if (!chosenWh) {
                throw new BadRequestException(
                  `Insufficient physical stock for combo component "${compProduct.name}". Available: ${availability.totalAvailable}, needed: ${comp.totalQuantity}.`,
                );
              }

              await this.stockService.reservePhysicalAllocated({
                orderId,
                cycleId,
                comboComponentId: comp.id,
                productId: comp.productId,
                variantId: comp.variantId ?? undefined,
                warehouseId: chosenWh,
                quantity: comp.totalQuantity,
                tx,
              });
            }
          }
        }
        continue;
      }

      // ── 2. Standalone Items ──────────────────────────────────────────────────
      // Manual lines (Workstream C) are explicitly SKIPPED: product-less by
      // construction, they must never block confirm or create stock work.
      if ((item as any).isManual || !item.productId) continue;
      const product = item.product;
      if (!product) continue;
      if (product.availabilityMode === 'ALWAYS_OUT_OF_STOCK') {
        throw new BadRequestException(
          `Product "${product.name}" is out of stock and cannot be ordered`,
        );
      }

      if (product.availabilityMode === 'MANAGED_STOCK') {
        if (product.manageStock) {
          if (!item.managedStockReserved) {
            const avail = await this.stockService.getAvailableStock(
              item.productId!,
              item.variantId ?? undefined,
              tx,
            );
            if (avail.available < item.quantity) {
              throw new BadRequestException(
                `Insufficient stock for "${product.name}". Available: ${avail.available}, needed: ${item.quantity}.`,
              );
            }

            await this.resolveAndApplyStock(
              'reserve',
              item.productId,
              item.variantId ?? undefined,
              item.quantity,
              order.displayId,
              tx,
              {
                orderId,
                orderItemId: item.id,
              },
            );
          }

          const decision = this.stockRouter.resolve(
            product.availabilityMode,
            'allocate',
            imEnabled,
            product.syncManagedStock ?? undefined,
          );

          if (decision.pi !== 'skip') {
            // Availability SUMMED across bin rows per warehouse, candidates
            // in preference order (product warehouse first) — the same
            // shape as resolveAndApplyStock's allocate branch. The old
            // pinned single-row check threw a false "insufficient" for
            // stock split across bins/warehouses.
            const availability = await this.physicalAvailabilityByWarehouse(
              tx,
              item.productId!,
              item.variantId,
            );
            if (availability.rowCount === 0) {
              throw new BadRequestException(
                `"${product.name}" এর Physical Inventory-তে কোনো Stock রেকর্ড নেই। ` +
                  `Inventory Management চালু থাকলে Physical Stock ছাড়া Order Confirm করা যাবে না।`,
              );
            }

            const alreadyReserved =
              await this.stockService.hasExistingPhysicalReservation(
                orderId,
                item.id,
                undefined,
                cycleId,
                tx,
              );
            if (!alreadyReserved) {
              const chosenWh = this.choosePhysicalWarehouse(
                availability.byWarehouse,
                product.warehouseId,
                item.quantity,
              );
              if (!chosenWh) {
                throw new BadRequestException(
                  `"${product.name}" এর Physical Stock অপর্যাপ্ত। ` +
                    `Available: ${availability.totalAvailable}, Needed: ${item.quantity}। ` +
                    `Inventory Management চালু থাকলে Physical Stock ছাড়া Order Confirm করা যাবে না।`,
                );
              }
              await this.stockService.reservePhysicalAllocated({
                orderId,
                cycleId,
                orderItemId: item.id,
                productId: item.productId!,
                variantId: item.variantId ?? undefined,
                warehouseId: chosenWh,
                quantity: item.quantity,
                tx,
              });
            }
          }
        }
      }

      if (product.availabilityMode === 'INVENTORY_CONTROLLED') {
        if (imEnabled) {
          const alreadyReserved =
            await this.stockService.hasExistingPhysicalReservation(
              orderId,
              item.id,
              undefined,
              cycleId,
              tx,
            );
          if (!alreadyReserved) {
            // Availability SUMMED across bin rows per warehouse, candidates
            // in preference order (product warehouse first) — the same
            // shape as resolveAndApplyStock's allocate branch. The old
            // pinned single-row check threw a false "insufficient" for
            // stock split across bins/warehouses, and the whole branch was
            // silently skipped when no warehouse was resolvable.
            const availability = await this.physicalAvailabilityByWarehouse(
              tx,
              item.productId!,
              item.variantId,
            );
            if (availability.rowCount === 0) {
              throw new BadRequestException(
                `Insufficient physical stock for "${product.name}". No physical inventory record found.`,
              );
            }
            const chosenWh = this.choosePhysicalWarehouse(
              availability.byWarehouse,
              product.warehouseId,
              item.quantity,
            );
            if (!chosenWh) {
              throw new BadRequestException(
                `Insufficient physical stock for "${product.name}". Available: ${availability.totalAvailable}, needed: ${item.quantity}.`,
              );
            }
            await this.stockService.reservePhysicalAllocated({
              orderId,
              cycleId,
              orderItemId: item.id,
              productId: item.productId!,
              variantId: item.variantId ?? undefined,
              warehouseId: chosenWh,
              quantity: item.quantity,
              tx,
            });
          } else {
            // Already reserved: the hold must still be BACKED by the line
            // quantity. availableStock at the reservation's warehouse
            // excludes this line's own hold (it sits inside
            // reservedQuantity), so the comparison is the warehouse's free
            // availability PLUS this line's own allocated quantity against
            // the line quantity. The old check (`availableStock < 0`) only
            // fired after reservations already exceeded on-hand — a
            // reservation whose allocations never landed (or whose stock
            // was later adjusted away) passed silently.
            const reservation = await tx.physicalReservation.findFirst({
              where: { orderId, orderItemId: item.id, cycleId },
              select: {
                warehouseId: true,
                allocations: { select: { quantity: true } },
              },
            });
            const ownAllocated = (reservation?.allocations ?? []).reduce(
              (s, a) => s + a.quantity,
              0,
            );
            const availability = await this.physicalAvailabilityByWarehouse(
              tx,
              item.productId!,
              item.variantId,
            );
            const availableStock = reservation?.warehouseId
              ? (availability.byWarehouse.get(reservation.warehouseId) ?? 0)
              : availability.totalAvailable;
            if (availableStock + ownAllocated < item.quantity) {
              throw new BadRequestException(
                `Insufficient physical stock for "${product.name}". Available: ${availableStock}, needed: ${item.quantity}.`,
              );
            }
          }
        }
      }
    }
  }

  /**
   * Fire the instant Purchase capture inside the order transaction. Settings
   * are pre-loaded outside the tx (see create()) to avoid non-transactional
   * reads. DB errors propagate to the caller → transaction rollback, ensuring
   * a committed order always has a durable Purchase intent.
   */
  private async firePurchaseInstant(
    order: any,
    tx?: Prisma.TransactionClient,
    preloadedSettings: Record<string, string> = {},
    precomputed?: PrecomputedOrderTracking,
  ) {
    const input = await this.purchaseCaptureInput(
      order,
      preloadedSettings,
      precomputed,
    );
    if (input) await this.trackingCapture.capture(input, tx);
  }

  /**
   * Instant-Purchase capture input (mode + eligibility gates,
   * canonical payload); null = do not fire. Shared by the Prisma
   * tx (firePurchaseInstant) and the packet26-D orders.create
   * SQL tx (captureTrackingInTx on the repository tx). With the
   * packet26-B precomputed bundle this makes no DB reads; a
   * captured config failure throws at this in-tx point.
   */
  private async purchaseCaptureInput(
    order: any,
    preloadedSettings: Record<string, string> = {},
    precomputed?: PrecomputedOrderTracking,
  ): Promise<TrackingCaptureInput | null> {
    const settingMap = preloadedSettings;
    const metaInstant =
      (settingMap['tracking_meta_purchase_mode'] || 'validated') === 'instant';
    const tiktokInstant =
      (settingMap['tracking_tiktok_purchase_mode'] || 'validated') ===
      'instant';

    if (!metaInstant && !tiktokInstant) return null;

    // Check order source eligibility before capturing. Create path
    // passes the pre-tx bundle (packet26-B, pinned always-eligible
    // quirk); post-commit callers (external-store) keep the live
    // gate read against the committed order.
    const eligibility =
      precomputed?.purchaseEligibility ??
      (await this.eligibilityGate.checkOrderEvent('Purchase', order.id));
    if (!eligibility.eligible) {
      this.logger.log(
        `Skipping instant Purchase for order ${order.id}: ${eligibility.reason}`,
      );
      return null;
    }

    const eventTimeSec = order.createdAt
      ? Math.floor(new Date(order.createdAt).getTime() / 1000)
      : Math.floor(Date.now() / 1000);
    const base = await this.buildCanonicalOrderTrackingData(order, {
      eventTimeSec,
      precomputed,
    });
    return {
      eventId: `purchase_${order.id}`,
      eventType: 'Purchase',
      orderId: base.orderIdColumn,
      ctxId: base.ctxId,
      eventTime: base.eventTime,
      actionSource: base.actionSource,
      payload: {
        triggerMode: 'instant',
        ...base.payload,
      } as never,
      configSnapshot: base.configSnapshot as never,
    };
  }

  /**
   * External-store Purchase (tracking model §2): EcoMate is the only
   * Purchase sender. Called by ingest AFTER the order commits (the
   * eligibility gate must see the committed row to apply the BR-24
   * external-store policy — inside create()'s tx it cannot). Instant
   * mode captures now; validated mode captures at the configured status
   * transition via firePurchaseValidated. Exactly-once is the canonical
   * purchase_{orderId} snapshot ledger. Never throws into ingest.
   */
  async fireExternalStorePurchase(orderId: string): Promise<void> {
    try {
      const settings = await this.prisma.systemSetting.findMany({
        where: {
          key: {
            in: [
              'tracking_meta_purchase_mode',
              'tracking_tiktok_purchase_mode',
            ],
          },
        },
      });
      const map = Object.fromEntries(
        settings.map((s: any) => [s.key, s.value]),
      );
      const order = await this.prisma.order.findFirst({
        where: { id: orderId },
        include: {
          items: {
            include: {
              product: {
                select: {
                  id: true,
                  name: true,
                  sku: true,
                  category: { select: { name: true } },
                },
              },
              combo: { select: { id: true, name: true } },
              variant: { select: { id: true, sku: true } },
            },
          },
          payments: true,
        },
      });
      if (!order) return;
      await this.firePurchaseInstant(order as any, undefined, map);
    } catch (err) {
      this.logger.error(
        `Failed to fire external-store Purchase for order ${orderId}:`,
        err,
      );
    }
  }

  private async firePurchaseValidated(
    statusName: string,
    order: any,
    tx?: Prisma.TransactionClient,
  ) {
    try {
      const settings = await this.prisma.systemSetting.findMany({
        where: {
          key: {
            in: [
              'tracking_meta_purchase_mode',
              'tracking_tiktok_purchase_mode',
              'tracking_meta_validated_status',
              'tracking_tiktok_validated_status',
            ],
          },
        },
      });
      const settingMap = Object.fromEntries(
        settings.map((s: any) => [s.key, s.value]),
      );
      const metaMode = settingMap['tracking_meta_purchase_mode'] || 'validated';
      const tiktokMode =
        settingMap['tracking_tiktok_purchase_mode'] || 'validated';
      const metaStatus =
        settingMap['tracking_meta_validated_status'] || 'Confirmed';
      const tiktokStatus =
        settingMap['tracking_tiktok_validated_status'] || 'Confirmed';

      // Canonical trigger: a validated Purchase fires only when the order
      // reaches the configured validated status AND the provider is in
      // validated mode. Gating on mode keeps the two trigger paths mutually
      // exclusive (one Purchase per order) so payment verification can never
      // add a second Purchase on top of an instant-mode capture.
      const metaFires = metaMode === 'validated' && metaStatus === statusName;
      const tiktokFires =
        tiktokMode === 'validated' && tiktokStatus === statusName;

      if (!metaFires && !tiktokFires) return;

      // Check order source eligibility before capturing
      const eligibility = await this.eligibilityGate.checkOrderEvent(
        'Purchase',
        order.id,
      );
      if (!eligibility.eligible) {
        this.logger.log(
          `Skipping validated Purchase for order ${order.id}: ${eligibility.reason}`,
        );
        return;
      }

      const result = await this.buildAndSendPurchaseEvent(
        order,
        'validated',
        tx,
      );
      // Instant capture already owns the canonical snapshot (same deterministic
      // eventId → DEDUPED): revive providers deferred at dispatch time so the
      // SAME event is now delivered to the validated-mode providers.
      if (result?.status === 'DEDUPED') {
        const providers = [
          ...(metaFires ? ['meta'] : []),
          ...(tiktokFires ? ['tiktok'] : []),
        ];
        await this.trackingCapture.ensureValidatedDispatch(
          `purchase_${order.id}`,
          providers,
        );
      }
    } catch (err) {
      this.logger.error('Failed to fire validated purchase event:', err);
    }
  }

  /**
   * Canonical order tracking data shared by Purchase and the five
   * order-lifecycle custom events (OrderPlaced/OrderConfirmed/OrderCancelled/
   * OrderDelivered/OrderReturned). Single source of truth for: customer
   * identity precedence, SKU chain, state/zip/division resolution, currency,
   * action source, and frozen capture-time tracking identity. Returns
   * everything EXCEPT eventId/eventType/triggerMode — callers stamp their own
   * deterministic identity on top. This is what keeps Purchase and custom
   * events from drifting apart field by field.
   */
  private async buildCanonicalOrderTrackingData(
    order: any,
    opts: {
      eventTimeSec: number;
      /** Packet26-B create-path bundle; absent = live reads (unchanged). */
      precomputed?: PrecomputedOrderTracking;
    },
  ): Promise<{
    businessOrderId: string;
    orderIdColumn: string;
    ctxId?: string;
    eventTime: number;
    actionSource: string;
    configSnapshot: Record<string, unknown>;
    payload: Record<string, unknown>;
  }> {
    let email = '';
    let phone = '';
    let firstName = '';
    let lastName = '';
    let city = '';
    let state = '';
    let zip = '';
    let country = 'BD';

    // Order-time customer snapshot (PREFERRED): immutable record of customer
    // data at order creation time. This is the authoritative source for Purchase
    // tracking events because it preserves what was known when the order was
    // placed, independent of later CustomerProfile mutations.
    email = order.customerEmail || '';
    phone = order.customerPhone || '';
    firstName = order.customerFirstName || '';
    lastName = order.customerLastName || '';
    city = order.customerCity || '';
    state = order.customerState || '';
    zip = order.customerZip || '';
    country = order.customerCountry || 'BD';

    // Fallback to shippingAddress JSON for fields not in the snapshot
    // (legacy orders created before the snapshot was added).
    const shippingAddr = order.shippingAddress || {};
    if (typeof shippingAddr === 'object') {
      if (!phone) phone = shippingAddr.phone || '';
      if (!firstName) firstName = shippingAddr.name || '';
      if (!city) city = shippingAddr.city || shippingAddr.district || '';
      if (!state)
        state =
          shippingAddr.state ||
          shippingAddr.division ||
          resolveDivision(shippingAddr.district) ||
          '';
      if (!zip)
        zip =
          shippingAddr.zip ||
          shippingAddr.zipCode ||
          shippingAddr.postalCode ||
          '';
      if (shippingAddr.country && !order.customerCountry)
        country = shippingAddr.country;
    }

    // Fallback to CustomerProfile for fields not in the snapshot
    // (legacy orders created before the snapshot was added).
    if (order.customer) {
      if (!email) email = order.customer.email || '';
      if (!phone) phone = order.customer.phone || '';
      if (!firstName) firstName = order.customer.name || '';
      if (!lastName) lastName = order.customer.lastName || '';
    }

    // Fallback to guest fields for legacy orders.
    if (!phone) phone = order.guestPhone || '';
    if (!firstName) firstName = order.guestName || '';

    const itemsList = (order.items as any[]) || [];
    const totalValue = Number(order.total || order.subtotal || 0);

    const contents = itemsList.map((i: any) => {
      // Number(undefined) is NaN (typeof NaN === 'number') — JSON turns it into
      // null and Meta rejects the row (2804008). Omit a non-finite price so the
      // content row survives on every provider.
      const price = Number(i.price);
      return {
        id:
          i.skuSnapshot ||
          i.variant?.sku ||
          i.product?.sku ||
          i.productId ||
          i.comboId ||
          '',
        quantity: i.quantity,
        ...(Number.isFinite(price) ? { item_price: price } : {}),
      };
    });

    // content_name/content_category drive Meta catalog matching. Single values
    // from the first line item keep both sides (browser + CAPI) in lockstep.
    const firstItem = itemsList[0];
    const contentName = firstItem
      ? firstItem.product?.name ||
        firstItem.combo?.name ||
        (firstItem.isManual ? firstItem.manualName : undefined) ||
        undefined
      : undefined;
    const contentCategory = firstItem?.product?.category?.name || undefined;

    // Business event time is caller-supplied: instant Purchase = order
    // creation, validated Purchase = the actual qualifying status transition
    // (now — a late validation must not backdate to checkout time), lifecycle
    // events = their transition moment.
    const createdAt = opts.eventTimeSec;

    const actionSource = resolveActionSource(order);

    // Packet26-B: create path consumes the pre-tx config snapshot;
    // a captured build failure rethrows HERE (the in-tx point where
    // it threw before) so instant Purchase still rolls the order
    // back and OrderPlaced still swallows it. Other callers read live.
    if (opts.precomputed && opts.precomputed.configError !== null) {
      throw opts.precomputed.configError;
    }
    const configSnapshot =
      opts.precomputed?.configSnapshot ??
      (await this.trackingSettings.buildConfigSnapshot());

    // orderId = human-readable displayId (Meta custom_data.order_id) for
    // business-order identification; event_id = purchase_{internal UUID} for
    // dedup — the two serve different purposes and must never be conflated.
    // The event_id reaches Meta unchanged so Pixel + CAPI dedup correctly.
    const businessOrderId = order.displayId || order.id;

    // Freeze the order-time tracking identity so the Purchase payload uses the
    // exact identity that existed at checkout — not a later-mutated live context.
    // The dispatcher reads this snapshot field instead of dereferencing ctxId
    // against the mutable TrackingContext table.
    let trackingIdentity:
      | import('../tracking/tracking-snapshot.types').FrozenTrackingIdentity
      | undefined;
    // External-site orders carry checkout attribution on the order itself
    // (no EcoMate journey context exists) — seed identity from it; a live
    // context below still wins field-by-field via the merge after.
    const storedClickIds = (order.attribution as any)?.clickIds ?? {};
    if (Object.keys(storedClickIds).length) {
      trackingIdentity = {
        ip: (order.attribution as any)?.ip || undefined,
        userAgent: (order.attribution as any)?.userAgent || undefined,
        referrer: (order.attribution as any)?.referrer || undefined,
        url: (order.attribution as any)?.landingUrl || undefined,
        fbp: storedClickIds.fbp,
        fbc:
          storedClickIds.fbc ||
          (storedClickIds.fbclid
            ? synthesizeFbc(storedClickIds.fbclid)
            : undefined),
        gclid: storedClickIds.gclid,
        ttclid: storedClickIds.ttclid,
      };
    }
    if (order.trackingSessionId) {
      try {
        // Packet26-B: create path uses the pre-tx frozen ctx row
        // (null = absent/failed precompute, no in-tx retry); other
        // callers keep the live lookup.
        const ctx = opts.precomputed
          ? opts.precomputed.trackingContext
          : await this.trackingContext.getByCtxId(order.trackingSessionId);
        if (ctx) {
          const identifiers = (ctx.identifiers ??
            {}) as unknown as StoredIdentifiers;
          trackingIdentity = {
            ...trackingIdentity,
            ip: ctx.ip || trackingIdentity?.ip,
            userAgent: ctx.userAgent || (trackingIdentity as any)?.userAgent,
            url: ctx.url || (trackingIdentity as any)?.url,
            referrer: ctx.referrer || (trackingIdentity as any)?.referrer,
            externalId: ctx.externalId || undefined,
            fbp: identifiers.meta?.fbp?.value || trackingIdentity?.fbp,
            fbc: identifiers.meta?.fbc?.value || trackingIdentity?.fbc,
            gclid: identifiers.google?.gclid?.value || trackingIdentity?.gclid,
            ttclid:
              identifiers.tiktok?.ttclid?.value || trackingIdentity?.ttclid,
          };
        }
      } catch {
        // Best-effort freeze — if context lookup fails, dispatcher falls back to live
      }
    }

    return {
      businessOrderId,
      orderIdColumn: businessOrderId,
      ctxId: order.trackingSessionId || undefined,
      eventTime: createdAt,
      actionSource,
      configSnapshot: configSnapshot as unknown as Record<string, unknown>,
      payload: {
        value: totalValue,
        currency: (configSnapshot as any).currency || 'BDT',
        content_ids: itemsList
          .map(
            (i: any) =>
              i.skuSnapshot ||
              i.variant?.sku ||
              i.product?.sku ||
              i.productId ||
              i.comboId ||
              '',
          )
          .filter(Boolean),
        content_type: 'product',
        content_name: contentName,
        content_category: contentCategory,
        contents,
        num_items: itemsList.reduce(
          (s: number, i: any) => s + (i.quantity || 0),
          0,
        ),
        customerId: order.customerId ?? undefined,
        orderId: businessOrderId,
        ...(trackingIdentity ? { trackingIdentity } : {}),
        customer: {
          email: email || undefined,
          phone: phone || undefined,
          firstName: firstName || undefined,
          lastName: lastName || undefined,
          city: city || undefined,
          state: state || undefined,
          zip: zip || undefined,
          country: country || undefined,
        },
      },
    };
  }

  private async buildAndSendPurchaseEvent(
    order: any,
    mode: 'instant' | 'validated',
    tx?: Prisma.TransactionClient,
    precomputed?: PrecomputedOrderTracking,
  ): Promise<
    { status: 'CAPTURED' | 'DEDUPED'; snapshotId?: string } | undefined
  > {
    // CRITICAL: The business event_time MUST always represent the original order
    // creation instant (T0), regardless of when the Purchase is triggered.
    // For validated mode, the Purchase is DISPATCHED at T1 (confirmation time)
    // but the event_time must still be T0 (order creation time).
    // Using Date.now() here would incorrectly backdate the event to T1.
    const eventTimeSec = order.createdAt
      ? Math.floor(new Date(order.createdAt).getTime() / 1000)
      : Math.floor(Date.now() / 1000);
    const base = await this.buildCanonicalOrderTrackingData(order, {
      eventTimeSec,
      precomputed,
    });
    return this.trackingCapture.capture(
      {
        eventId: `purchase_${order.id}`,
        eventType: 'Purchase',
        orderId: base.orderIdColumn,
        ctxId: base.ctxId,
        eventTime: base.eventTime,
        actionSource: base.actionSource,
        payload: {
          triggerMode: mode,
          ...base.payload,
        },
        configSnapshot: base.configSnapshot as any,
      },
      tx,
    );
  }

  /**
   * Order status → lifecycle custom event. Emits at most one logical event per
   * (order, target status): the deterministic `order_<stage>_<orderId>` id
   * collapses repeats, retries, and concurrent writers through the snapshot
   * eventId UNIQUE (second writer gets DEDUPED, no new snapshot/outbox).
   * Self-contained: never throws, never rolls back the caller's transaction.
   */
  /**
   * Public so DispatchService's courier-sync path (which writes statusId
   * directly, bypassing updateStatus) can emit the same lifecycle events.
   * Server-resolved order only — never accepts a client-supplied identity.
   */
  async fireOrderStatusLifecycleEvent(
    order: any,
    fromStatusName: string | null | undefined,
    toStatusName: string,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    try {
      const mapping =
        ORDER_STATUS_LIFECYCLE_EVENT[
          toStatusName as keyof typeof ORDER_STATUS_LIFECYCLE_EVENT
        ];
      // Unmapped statuses (Hold, Packed, Shipping, ...) emit nothing, and a
      // same-status rewrite (prev === new) is never a transition.
      if (!mapping) return;
      if (fromStatusName && fromStatusName === toStatusName) return;

      // Check order source eligibility before capturing lifecycle event
      const eligibility = await this.eligibilityGate.checkOrderEvent(
        mapping.eventType,
        order.id,
      );
      if (!eligibility.eligible) {
        this.logger.log(
          `Skipping ${mapping.eventType} for order ${order.id}: ${eligibility.reason}`,
        );
        return;
      }

      const base = await this.buildCanonicalOrderTrackingData(order, {
        eventTimeSec: Math.floor(Date.now() / 1000),
      });
      await this.trackingCapture.capture(
        {
          eventId: `order_${mapping.stage}_${order.id}`,
          eventType: mapping.eventType,
          orderId: base.orderIdColumn,
          ctxId: base.ctxId,
          eventTime: base.eventTime,
          actionSource: base.actionSource,
          payload: {
            lifecycleStage: mapping.stage,
            lifecycleFromStatus: fromStatusName || undefined,
            lifecycleToStatus: toStatusName,
            ...base.payload,
          },
          configSnapshot: base.configSnapshot as any,
        },
        tx,
      );
    } catch (err) {
      this.logger.error(
        `Failed to capture order lifecycle event for order ${order?.id} (${fromStatusName} → ${toStatusName}):`,
        err,
      );
    }
  }

  /**
   * Order receipt lifecycle event. Fires ONLY when no instant Purchase fired
   * at creation (instant Purchase already signals receipt). Validated-mode
   * orders therefore get OrderPlaced at birth and Purchase later at the
   * configured status. Idempotent via `order_placed_<orderId>`.
   */
  private async fireOrderPlacedEvent(
    order: any,
    tx?: Prisma.TransactionClient,
    precomputed?: PrecomputedOrderTracking,
  ): Promise<void> {
    try {
      const input = await this.orderPlacedCaptureInput(order, precomputed);
      if (input) await this.trackingCapture.capture(input, tx);
    } catch (err) {
      this.logger.error(
        `Failed to capture OrderPlaced event for order ${order?.id}:`,
        err,
      );
    }
  }

  /**
   * OrderPlaced capture input; null = do not fire. Shared by the
   * Prisma tx (fireOrderPlacedEvent, catch-isolated there) and
   * the packet26-D orders.create SQL tx (savepoint-isolated in
   * the repository). With the precomputed bundle: no DB reads.
   */
  private async orderPlacedCaptureInput(
    order: any,
    precomputed?: PrecomputedOrderTracking,
  ): Promise<TrackingCaptureInput | null> {
    // Check order source eligibility before capturing. Create
    // path passes the pre-tx bundle (packet26-B pinned quirk).
    const eligibility =
      precomputed?.orderPlacedEligibility ??
      (await this.eligibilityGate.checkOrderEvent('OrderPlaced', order.id));
    if (!eligibility.eligible) {
      this.logger.log(
        `Skipping OrderPlaced for order ${order.id}: ${eligibility.reason}`,
      );
      return null;
    }

    const base = await this.buildCanonicalOrderTrackingData(order, {
      eventTimeSec: order.createdAt
        ? Math.floor(new Date(order.createdAt).getTime() / 1000)
        : Math.floor(Date.now() / 1000),
      precomputed,
    });
    return {
      eventId: `order_placed_${order.id}`,
      eventType: 'OrderPlaced',
      orderId: base.orderIdColumn,
      ctxId: base.ctxId,
      eventTime: base.eventTime,
      actionSource: base.actionSource,
      payload: {
        lifecycleStage: 'placed',
        ...base.payload,
      } as never,
      configSnapshot: base.configSnapshot as never,
    };
  }

  private async fireRefundEvent(order: any, tx?: Prisma.TransactionClient) {
    try {
      // Check order source eligibility before capturing
      const eligibility = await this.eligibilityGate.checkOrderEvent(
        'Refund',
        order.id,
      );
      if (!eligibility.eligible) {
        this.logger.log(
          `Skipping Refund for order ${order.id}: ${eligibility.reason}`,
        );
        return;
      }

      const setting = await this.prisma.systemSetting.findFirst({
        where: { key: 'tracking_refund_enabled' },
      });
      if (setting?.value === 'false') return;

      const itemsList = (order.items as any[]) || [];
      const totalValue = Number(order.total || 0);
      if (totalValue <= 0) return;

      // Refund pairing gate: only emit a Refund for an order whose Purchase
      // event was captured AND either already delivered to providers (SENT) or
      // still deliverable (PENDING/CLAIMED/RETRY in-flight). Skip only when the
      // Purchase definitively never reached Meta/TikTok:
      //   - no Purchase capture at all (order never hit the configured trigger)
      //   - Purchase outbox DEAD (5 failed attempts — never delivered)
      //   - Purchase outbox missing (corrupted pipeline state)
      // An order that never produced a Purchase must not emit a standalone
      // refund — Meta/TikTok would record negative revenue with no matching
      // purchase. Same eventId contract as every Purchase path
      // (`purchase_{order.id}` in orders/POS/checkout-leads), so one lookup
      // covers instant, validated, and offline captures.
      const client = (tx ?? this.prisma) as Prisma.TransactionClient;
      const purchaseSnapshot = await client.trackingSnapshot.findFirst({
        where: { eventId: `purchase_${order.id}` },
        select: { id: true },
      });
      if (!purchaseSnapshot) {
        this.logger.log(
          `Skipping refund event for order ${order.id}: no Purchase capture exists (purchase never sent)`,
        );
        return;
      }
      const purchaseOutbox = await client.trackingOutbox.findFirst({
        where: { snapshotId: purchaseSnapshot.id },
        select: { status: true },
      });
      if (!purchaseOutbox || purchaseOutbox.status === 'DEAD') {
        this.logger.log(
          `Skipping refund event for order ${order.id}: Purchase never delivered to providers (outbox ${purchaseOutbox?.status ?? 'missing'})`,
        );
        return;
      }

      let phone = '';
      let firstName = '';
      const country = 'BD';
      if (order.customer) {
        phone = order.customer.phoneNumber || '';
        firstName = order.customer.firstName || '';
      }
      if (!phone) phone = order.guestPhone || '';
      if (!firstName) firstName = order.guestName || '';

      const actionSource = resolveActionSource(order);

      const configSnapshot = await this.trackingSettings.buildConfigSnapshot();

      const businessOrderId = order.displayId || order.id;

      await this.trackingCapture.capture(
        {
          eventId: `refund_${order.id}`,
          eventType: 'Refund',
          orderId: businessOrderId,
          ctxId: order.trackingSessionId || undefined,
          eventTime: Math.floor(Date.now() / 1000),
          actionSource,
          payload: {
            value: -totalValue,
            currency: (configSnapshot as any).currency || 'BDT',
            content_ids: itemsList
              .map(
                (i: any) =>
                  i.skuSnapshot ||
                  i.variant?.sku ||
                  i.product?.sku ||
                  i.productId ||
                  i.comboId ||
                  '',
              )
              .filter(Boolean),
            content_type: 'product',
            contents: itemsList.map((i: any) => {
              const price = Number(i.price);
              return {
                id:
                  i.skuSnapshot ||
                  i.variant?.sku ||
                  i.product?.sku ||
                  i.productId ||
                  i.comboId ||
                  '',
                quantity: i.quantity,
                ...(Number.isFinite(price) ? { item_price: price } : {}),
              };
            }),
            num_items: itemsList.reduce(
              (s: number, i: any) => s + (i.quantity || 0),
              0,
            ),
            customerId: order.customerId ?? undefined,
            orderId: businessOrderId,
            customer: {
              phone: phone || undefined,
              firstName: firstName || undefined,
              country,
            },
          },
          configSnapshot,
        },
        tx,
      );
    } catch (err) {
      this.logger.error('Failed to fire refund event:', err);
    }
  }
}
