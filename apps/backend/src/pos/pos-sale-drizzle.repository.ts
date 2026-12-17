import { BadRequestException, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  addMoney,
  money,
  moneyToString,
  mulMoney,
  roundMoney,
  subMoney,
  type MoneyValue,
} from '../common/finance/money';
import {
  operateManagedInTx,
  operatePhysicalInTx,
  type StockTx,
} from '../stock/stock-write-drizzle.repository';
import type { StockEngineDecision } from '../stock/stock-router.service';
import { resolveChannels } from '../orders/channels/channel-resolver';
import { SOURCE_PLATFORM_SEEDS } from '../sales-channel/sales-channel.constants';
import { validateSourceForChannel } from '../sales-channel/validate-source-for-channel';
import {
  addressFingerprint,
  readAddressBlob,
  type AddressInput,
} from '../customers/customer-address.util';
import { resolveActionSource } from '../tracking/meta-action-source';
import { SCHEMA_VERSION } from '../tracking/tracking.constants';
import type { CreatePosOrderDto } from './dto/create-pos-order.dto';

/**
 * Packet24-C — POS sale create OWNING closure, dual-path flag OFF
 * ('pos.sale-create', granular key, never coarse 'pos.writes').
 * The whole sale is ONE withTenant money tx: session row lock +
 * guards, gateway surface asserts, idempotency advisory lock +
 * replay check, display-id counter upsert, authoritative pricing,
 * availability gate, canonical attribution (incl. SourcePlatform
 * seed leg), order + items, customer telemetry + address-book
 * sync, stock legs (packet23 stock SQL leaf operateManagedInTx /
 * operatePhysicalInTx on THIS tx — never split across pools),
 * stock-cycle / reservation / combo-snapshot bookkeeping,
 * payments + gateway account resolution, offline-Purchase
 * tracking snapshot + outbox (SAVEPOINT leg). Prisma path in
 * PosOrdersService.create() is untouched and byte-identical when
 * the flag is OFF (fail-to-Prisma).
 *
 * Census of legs that cannot join the tx (handled, not split):
 *  - tracking config snapshot: Prisma reads it mid-tx on SEPARATE
 *    pool connections (buildConfigSnapshot: settings/destinations/
 *    feature entitlements, secret-adjacent), never inside the sale
 *    tx snapshot. The service precomputes it before the tx (same
 *    race class, pinned) and passes it in; a precompute failure
 *    skips the capture leg, exactly as the Prisma try/catch does.
 *    The snapshot+outbox WRITES join this tx under a SAVEPOINT so
 *    a capture failure cannot roll back the sale (the Prisma
 *    comment promises this; a PG error inside its tx actually
 *    aborts the whole sale — hardening divergence, pinned).
 *  - post-commit hooks (payment journal, commissions, product
 *    cache invalidation, stock-status notify) run in the service
 *    after commit on both paths. Prisma fires cache/notify from
 *    inside the uncommitted tx per stock leg; here they fire once
 *    post-commit with the same target/reason list (incl. the
 *    preserved 'managed:' reason prefix on physical legs).
 *
 * Money (DEC-13/#32): DB prices ::text exact, DTO numbers via
 * String(n), bignumber arithmetic unrounded through line/order
 * discounts, roundMoney HALF_UP 2dp ONCE per persisted field
 * (order subtotal/discount/total, item price, payment amount).
 * Pinned divergences vs Prisma float path: 1.005-class discount
 * (exact 1.01 vs float 1.00), exact price-mismatch/payment-sum
 * comparisons, DB-clock timestamps, counter not burned on
 * rollback (Prisma counter tx commits before the sale tx),
 * session FOR UPDATE serialises same-session sales, idempotency
 * advisory lock serialises same-key sales (Prisma check-then-
 * create raced into the unique index), cross-tenant ids read as
 * not-found via explicit tenant_id = $1 on every query/join
 * (defence-in-depth over withTenant RLS GUC), SourcePlatform seed
 * rolls back with a failed sale (Prisma seed autocommits; the
 * next sale re-seeds — net state identical).
 * Preserved quirks: slugSet read BEFORE ensureDefaults seed (a
 * first-ever sale's sourceSlug is cleared), trashed-order
 * idempotency replay excluded, combo with no components / missing
 * combo row in deduction loop skipped, physical consumption
 * record skipped when no bin-null PhysicalInventory row exists,
 * acquisition NULL for POS.
 */

type Row = Record<string, unknown>;
type Kind = 'v' | 'd' | 'D' | 't' | 'T' | 'j' | 'e';
type Col = readonly [field: string, column: string, kind: Kind];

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
    else if (kind === 't') out[field] = v instanceof Date ? v : new Date(v as string);
    else if (kind === 'T')
      out[field] = v == null ? null : v instanceof Date ? v : new Date(v as string);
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
  ['courierStatus', 'courierStatus', 'v'], ['assignedToId', 'assignedToId', 'v'],
  ['assignedAt', 'assignedAt', 'T'], ['timeline', 'timeline', 'j'],
  ['createdAt', 'createdAt', 't'], ['updatedAt', 'updatedAt', 't'],
  ['guestName', 'guestName', 'v'], ['guestPhone', 'guestPhone', 'v'],
  ['secondaryPhone', 'secondaryPhone', 'v'],
  ['customerEmail', 'customerEmail', 'v'],
  ['customerPhone', 'customerPhone', 'v'],
  ['customerFirstName', 'customerFirstName', 'v'],
  ['customerLastName', 'customerLastName', 'v'],
  ['customerCity', 'customerCity', 'v'], ['customerState', 'customerState', 'v'],
  ['customerZip', 'customerZip', 'v'], ['customerCountry', 'customerCountry', 'v'],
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
const CUSTOMER: Col[] = [
  ['tenantId', 'tenant_id', 'v'], ['id', 'id', 'v'],
  ['betterAuthUserId', 'betterAuthUserId', 'v'],
  ['externalId', 'externalId', 'v'], ['phone', 'phone', 'v'],
  ['email', 'email', 'v'], ['name', 'name', 'v'],
  ['dateOfBirth', 'dateOfBirth', 'T'], ['company', 'company', 'v'],
  ['createdAt', 'createdAt', 't'], ['updatedAt', 'updatedAt', 't'],
  ['lastOrderIp', 'lastOrderIp', 'v'], ['lastOrderAt', 'lastOrderAt', 'T'],
];

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;
const logger = new Logger('PosSaleDrizzleRepository');

export interface PosSaleNotify {
  productId: string;
  variantId: string | null;
  reason: string;
}
export interface PosSaleOutcome {
  order: Row;
  /** Idempotency replay: service must skip journal/commission hooks. */
  replayed: boolean;
  notify: PosSaleNotify[];
}
export interface PosSaleInput {
  dto: CreatePosOrderDto;
  sessionId: string;
  cashierId: string;
  idempotencyKey?: string;
  /** Dhaka YYMMDD for the POS display-id counter (service-computed). */
  dateStr: string;
  /** Precomputed tracking config snapshot; null = capture leg skipped. */
  trackingConfig: Record<string, unknown> | null;
  /** StockRouterService.resolve (pure) bound by the service. */
  resolveStock: (
    availabilityMode: string | null | undefined,
    opType: string,
    imEnabled: boolean,
  ) => StockEngineDecision;
}

interface AuthItem {
  productId?: string;
  variantId?: string;
  comboId?: string;
  comboSelection?: Record<string, string>;
  sourceWarehouseId?: string;
  quantity: number;
  price: MoneyValue;
  discount?: number;
  discountType?: string;
  availabilityMode?: string | null;
  manageStock?: boolean | null;
  managedAvailable?: number | null;
  productName?: string;
}

const exact = (n: number): MoneyValue => money(String(n));
const persist = (v: MoneyValue): string => moneyToString(roundMoney(v));

export class PosSaleDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async createSale(tenantId: string, input: PosSaleInput): Promise<PosSaleOutcome> {
    return this.database.withTenant(
      tenantId,
      (tx) => this.createInTx(tx, tenantId, input),
      { accessMode: 'read-write', operationClass: 'money' },
    );
  }

  private async createInTx(
    tx: StockTx,
    tenantId: string,
    input: PosSaleInput,
  ): Promise<PosSaleOutcome> {
    const { dto, sessionId, cashierId, idempotencyKey } = input;
    const notify: PosSaleNotify[] = [];

    // ── Session leg: lock + guards (Prisma read unlocked pre-tx) ──
    const sessions = await tx.query(
      `SELECT s.id, s."showroomId" AS "showroomId", s."cashierId" AS "cashierId",
              s.status::text AS status, w.name AS "showroomName"
       FROM "PosSession" s
       LEFT JOIN "Warehouse" w ON w.id = s."showroomId" AND w.tenant_id = $1
       WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1 FOR UPDATE OF s`,
      [tenantId, sessionId],
    );
    const session = sessions[0];
    if (!session) throw new BadRequestException('POS session not found');
    if (session.status !== 'open')
      throw new BadRequestException('POS session is not active');
    if (session.cashierId !== cashierId)
      throw new BadRequestException('Session does not belong to this cashier');
    const showroomId = session.showroomId as string;
    const showroomName = (session.showroomName as string | null) ?? null;

    // ── Gateway surface asserts (D6), before any write ──
    const methods = dto.payments?.length
      ? dto.payments.map((p) => p.method)
      : ['CASH'];
    for (const method of methods)
      await this.assertGatewayUsableOnPos(tx, tenantId, method);

    // ── Idempotency: advisory lock serialises same-key sales ──
    if (idempotencyKey) {
      await tx.query(
        `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
        [`pos-sale-idem:${tenantId}:${idempotencyKey}`],
      );
      const existing = await tx.query(
        `SELECT ${colsSql('o', ORDER)} FROM "Order" o
         WHERE o.tenant_id = $1 AND o."idempotencyKey" = $2
           AND o."trashedAt" IS NULL LIMIT 1`,
        [tenantId, idempotencyKey],
      );
      if (existing[0]) {
        logger.warn(
          `Idempotent request — returning existing order ${existing[0].displayId} (key: ${idempotencyKey})`,
        );
        return {
          order: await this.withIncludes(tx, tenantId, mapRow(existing[0], ORDER)),
          replayed: true,
          notify,
        };
      }
    }

    // ── Display-id counter inside the sale tx (not burned) ──
    const counters = await tx.query(
      `INSERT INTO "OrderCounter" AS c (tenant_id, date, family, seq)
       VALUES ($1, $2, 'POS', 1)
       ON CONFLICT (tenant_id, date, family)
       DO UPDATE SET seq = c.seq + 1 RETURNING c.seq`,
      [tenantId, input.dateStr],
    );
    const displayId = `POS-${input.dateStr}-${String(counters[0].seq).padStart(4, '0')}`;

    // ── Authoritative pricing + availability gate ──
    const authItems = await this.validateItems(tx, tenantId, dto);
    const imRows = await tx.query(
      `SELECT s.value FROM "SystemSetting" s
       WHERE s.tenant_id = $1 AND s.key = 'inventory_enabled' LIMIT 1`,
      [tenantId],
    );
    const imEnabled = imRows[0]?.value === 'true';
    await this.enforceAvailability(tx, tenantId, authItems, showroomId, imEnabled);

    const authSubtotal = authItems.reduce(
      (sum, i) => addMoney(sum, mulMoney(i.price, String(i.quantity))),
      money('0'),
    );
    this.validateDiscount(dto.discount, dto.discountType, authSubtotal);
    const { subtotal, total, discount } = this.recalculate(
      authItems,
      dto.discount || 0,
      dto.discountType || 'flat',
    );
    this.validatePaymentsExact(dto.payments, total);

    const deliveryMethod = dto.deliveryMethod || 'Counter Sale';
    const isInstantDelivery = ['Counter Sale', 'Takeaway'].includes(deliveryMethod);
    const statusName = isInstantDelivery ? 'delivered' : 'confirmed';
    const statuses = await tx.query(
      `SELECT st.id FROM "OrderStatus" st
       WHERE st.tenant_id = $1 AND lower(st.name) = $2
       ORDER BY st.id ASC LIMIT 1`,
      [tenantId, statusName],
    );
    if (!statuses[0])
      throw new BadRequestException(
        `Status "${statusName}" not found. Please create an order status named "${isInstantDelivery ? 'Delivered' : 'Confirmed'}" in settings.`,
      );

    const canonical = await this.resolveCanonical(tx, tenantId, dto, showroomName);
    const legacy = resolveChannels({
      salesChannel: dto.salesChannel || 'POS',
      source: 'POS',
      sourcePlatform: 'POS',
      sourceType: 'SHOWROOM',
      sourceEntity: showroomName,
    });
    const orderId = randomUUID();
    const timeline = [
      { type: 'created', by: cashierId, at: new Date().toISOString() },
      { type: 'payment', status: 'PAID', at: new Date().toISOString() },
    ];
    const inserted = await tx.query(
      `INSERT INTO "Order" AS o (tenant_id, id, "displayId", "idempotencyKey",
         "statusId", subtotal, "shippingCharge", discount, "discountType",
         total, source, "salesChannel", "sourcePlatform", "sourceType",
         "sourceEntity", "salesChannelType", "showroomId", "marketingChannel",
         "posSessionId", "customerId", "guestName", "guestPhone",
         "customerEmail", "customerPhone", "customerFirstName",
         "customerLastName", channel, "channelEntity", "sourceSlug",
         "acquisitionType", "channelMappedAt", "shippingAddress",
         "billingAddress", "customerNotes", "paymentStatus", timeline,
         "createdAt", "updatedAt")
       VALUES ($1,$2,$3,$4,$5,$6::numeric,0,$7::numeric,'flat',$8::numeric,
         'POS'::"OrderSource",$9::"SalesChannel",'POS','SHOWROOM',$10,
         $11::"SalesChannelType",$12,$13::"MarketingChannel",$14,$15,$16,$17,
         NULL,$18,$19,$20,$21::"SalesChannelV2",$22,$23,
         $24::"AcquisitionType",${NOW_UTC},$25::jsonb,$26::jsonb,$27,
         'PAID'::"PaymentStatus",$28::jsonb,${NOW_UTC},${NOW_UTC})
       RETURNING ${colsSql('o', ORDER)}`,
      [
        tenantId, orderId, displayId, idempotencyKey ?? null,
        statuses[0].id, persist(subtotal), persist(discount), persist(total),
        dto.salesChannel || 'POS', showroomName, legacy.salesChannelType,
        showroomId, legacy.marketingChannel, sessionId,
        dto.customerId ?? null, dto.guestName ?? null, dto.guestPhone ?? null,
        dto.guestPhone || null, dto.guestName?.split(' ')[0] || null,
        dto.guestName?.split(' ').slice(1).join(' ') || null,
        canonical.channel, canonical.channelEntity, canonical.sourceSlug,
        canonical.acquisitionType,
        JSON.stringify(
          typeof dto.shippingAddress === 'object' && dto.shippingAddress
            ? dto.shippingAddress : {},
        ),
        JSON.stringify(
          typeof dto.billingAddress === 'object' && dto.billingAddress
            ? dto.billingAddress : {},
        ),
        dto.notes ?? null, JSON.stringify(timeline),
      ],
    );
    const order = mapRow(inserted[0], ORDER);

    // ── Customer telemetry + address-book sync ──
    if (dto.customerId) {
      await tx.query(
        `UPDATE "CustomerProfile" AS c
         SET "lastOrderAt" = $3, "lastOrderIp" = NULL, "updatedAt" = ${NOW_UTC}
         WHERE c.tenant_id = $1 AND c.id = $2
           AND (c."lastOrderAt" IS NULL OR c."lastOrderAt" < $3)`,
        [tenantId, dto.customerId, order.createdAt],
      );
      await this.syncAddresses(tx, tenantId, dto, orderId);
    }

    // ── Items ──
    const createdItems: Row[] = [];
    for (const item of authItems) {
      const rows = await tx.query(
        `INSERT INTO "OrderItem" AS oi (tenant_id, id, "orderId", "productId",
           "variantId", "comboId", "comboSelection", "sourceWarehouseId",
           quantity, price, "createdAt")
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10::numeric,${NOW_UTC})
         RETURNING ${colsSql('oi', ORDER_ITEM)}`,
        [
          tenantId, randomUUID(), orderId, item.productId ?? null,
          item.variantId ?? null, item.comboId ?? null,
          item.comboSelection == null ? null : JSON.stringify(item.comboSelection),
          item.sourceWarehouseId || null, item.quantity, persist(item.price),
        ],
      );
      createdItems.push(mapRow(rows[0], ORDER_ITEM));
    }

    // ── Stock legs + bookkeeping ──
    await this.deductStock(tx, tenantId, {
      authItems, createdItems, orderId, displayId, cashierId,
      showroomId, imEnabled, resolveStock: input.resolveStock, notify,
    });

    // ── Payments ──
    const payments: Row[] = [];
    const paymentLegs = dto.payments?.length
      ? dto.payments.map((p) => ({ method: p.method, amount: exact(p.amount) }))
      : [{ method: 'CASH', amount: total }];
    for (const leg of paymentLegs) {
      const accountId = await this.resolveGatewayAccountId(tx, tenantId, leg.method);
      const rows = await tx.query(
        `INSERT INTO "Payment" AS p (tenant_id, id, "orderId", "gatewayCode",
           "accountId", amount, status, "verifiedBy", "verifiedAt",
           "recordedAt", "createdAt")
         VALUES ($1,$2,$3,$4,$5,$6::numeric,'PAID'::"PaymentStatus",$7,
           ${NOW_UTC},${NOW_UTC},${NOW_UTC})
         RETURNING ${colsSql('p', PAYMENT)}`,
        [tenantId, randomUUID(), orderId, leg.method, accountId,
         persist(leg.amount), cashierId],
      );
      payments.push(mapRow(rows[0], PAYMENT));
    }

    // ── Offline Purchase capture (savepoint; never rolls back sale) ──
    if (input.trackingConfig) {
      try {
        await tx.query(`SAVEPOINT pos_sale_tracking`);
        await this.captureOfflinePurchase(tx, tenantId, {
          order, authItems, createdItems, dto,
          config: input.trackingConfig,
        });
        await tx.query(`RELEASE SAVEPOINT pos_sale_tracking`);
      } catch (err) {
        await tx.query(`ROLLBACK TO SAVEPOINT pos_sale_tracking`);
        await tx.query(`RELEASE SAVEPOINT pos_sale_tracking`);
        logger.error(
          `Failed to capture offline purchase snapshot for order ${orderId}:`,
          err as Error,
        );
      }
    }

    // Re-read items (stock flags) in creation order + customer.
    const itemRows = await tx.query(
      `SELECT ${colsSql('oi', ORDER_ITEM)} FROM "OrderItem" oi
       WHERE oi.tenant_id = $1 AND oi."orderId" = $2 ORDER BY oi.id ASC`,
      [tenantId, orderId],
    );
    const byId = new Map(itemRows.map((r) => [r.id as string, mapRow(r, ORDER_ITEM)]));
    order.items = createdItems.map((i) => byId.get(i.id as string) ?? i);
    order.payments = payments;
    order.customer = dto.customerId
      ? await this.customerRow(tx, tenantId, dto.customerId)
      : null;
    return { order, replayed: false, notify };
  }

  private async withIncludes(tx: StockTx, tenantId: string, order: Row) {
    const items = await tx.query(
      `SELECT ${colsSql('oi', ORDER_ITEM)} FROM "OrderItem" oi
       WHERE oi.tenant_id = $1 AND oi."orderId" = $2
       ORDER BY oi."createdAt" ASC, oi.id ASC`,
      [tenantId, order.id],
    );
    const payments = await tx.query(
      `SELECT ${colsSql('p', PAYMENT)} FROM "Payment" p
       WHERE p.tenant_id = $1 AND p."orderId" = $2
       ORDER BY p."createdAt" ASC, p.id ASC`,
      [tenantId, order.id],
    );
    order.items = items.map((r) => mapRow(r, ORDER_ITEM));
    order.payments = payments.map((r) => mapRow(r, PAYMENT));
    order.customer = order.customerId
      ? await this.customerRow(tx, tenantId, order.customerId as string)
      : null;
    return order;
  }

  private async customerRow(tx: StockTx, tenantId: string, customerId: string) {
    const rows = await tx.query(
      `SELECT ${colsSql('c', CUSTOMER)} FROM "CustomerProfile" c
       WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
      [tenantId, customerId],
    );
    return rows[0] ? mapRow(rows[0], CUSTOMER) : null;
  }

  /** findConfiguredGateway + assertGatewayUsableOnSurface('pos') twin. */
  private async gateway(tx: StockTx, tenantId: string, code: string) {
    const exactRows = await tx.query(
      `SELECT g.id, g.code, g.name, g.enabled, g.type,
              g."accountId" AS "accountId", g."showOnPos" AS "showOnPos"
       FROM "PaymentGateway" g WHERE g.tenant_id = $1 AND g.code = $2 LIMIT 1`,
      [tenantId, code],
    );
    if (exactRows[0]) return exactRows[0];
    const ci = await tx.query(
      `SELECT g.id, g.code, g.name, g.enabled, g.type,
              g."accountId" AS "accountId", g."showOnPos" AS "showOnPos"
       FROM "PaymentGateway" g
       WHERE g.tenant_id = $1 AND lower(g.code) = lower($2)
       ORDER BY g.id ASC LIMIT 1`,
      [tenantId, code],
    );
    return ci[0] ?? null;
  }

  private async assertGatewayUsableOnPos(
    tx: StockTx, tenantId: string, code: string,
  ): Promise<void> {
    const gateway = await this.gateway(tx, tenantId, code);
    if (!gateway) return; // unknown legacy codes pass (preserved)
    if (gateway.enabled === false)
      throw new BadRequestException(`Payment gateway "${gateway.name}" is disabled.`);
    if (gateway.showOnPos === false)
      throw new BadRequestException(
        `Payment gateway "${gateway.name}" is not available on POS.`,
      );
  }

  /** resolveGatewayAccountId twin: exact code, then insensitive. */
  private async resolveGatewayAccountId(
    tx: StockTx, tenantId: string, code: string,
  ): Promise<string | null> {
    const exactRows = await tx.query(
      `SELECT g."accountId" AS "accountId" FROM "PaymentGateway" g
       WHERE g.tenant_id = $1 AND g.code = $2 LIMIT 1`,
      [tenantId, code],
    );
    if (exactRows[0]) return (exactRows[0].accountId as string | null) ?? null;
    if (!code) return null;
    const legacy = await tx.query(
      `SELECT g."accountId" AS "accountId" FROM "PaymentGateway" g
       WHERE g.tenant_id = $1 AND lower(g.code) = lower($2)
       ORDER BY g.id ASC LIMIT 1`,
      [tenantId, code],
    );
    return (legacy[0]?.accountId as string | null) ?? null;
  }

  private async validateItems(
    tx: StockTx, tenantId: string, dto: CreatePosOrderDto,
  ): Promise<AuthItem[]> {
    const productIds = [...new Set(dto.items
      .filter((i) => i.productId && !i.variantId && !i.comboId)
      .map((i) => i.productId!))];
    const variantIds = [...new Set(dto.items
      .filter((i) => i.variantId).map((i) => i.variantId!))];
    const comboIds = [...new Set(dto.items
      .filter((i) => i.comboId && !i.variantId).map((i) => i.comboId!))];
    const products = productIds.length
      ? await tx.query(
          `SELECT p.id, p."isActive" AS "isActive", p."basePrice"::text AS "basePrice",
                  p."salePrice"::text AS "salePrice", p.name,
                  p."availabilityMode"::text AS "availabilityMode",
                  p."manageStock" AS "manageStock", p.stock AS "managedStockQuantity",
                  p."reservedStock" AS "reservedStock"
           FROM "Product" p WHERE p.tenant_id = $1 AND p.id = ANY($2)`,
          [tenantId, productIds])
      : [];
    const variants = variantIds.length
      ? await tx.query(
          `SELECT v.id, v."isActive" AS "isActive", v.price::text AS price,
                  v."salePrice"::text AS "salePrice", v."productId" AS "productId",
                  v.stock AS "managedStockQuantity",
                  v."reservedStock" AS "reservedStock",
                  p."isActive" AS "prodIsActive", p.name AS "prodName",
                  p."availabilityMode"::text AS "prodMode",
                  p."manageStock" AS "prodManageStock"
           FROM "ProductVariant" v
           LEFT JOIN "Product" p ON p.id = v."productId" AND p.tenant_id = $1
           WHERE v.tenant_id = $1 AND v.id = ANY($2)`,
          [tenantId, variantIds])
      : [];
    const combos = comboIds.length
      ? await tx.query(
          `SELECT c.id, c."isActive" AS "isActive",
                  c."basePrice"::text AS "basePrice",
                  c."salePrice"::text AS "salePrice", c.name
           FROM "Combo" c WHERE c.tenant_id = $1 AND c.id = ANY($2)`,
          [tenantId, comboIds])
      : [];
    const productMap = new Map(products.map((p) => [p.id as string, p]));
    const variantMap = new Map(variants.map((v) => [v.id as string, v]));
    const comboMap = new Map(combos.map((c) => [c.id as string, c]));

    return dto.items.map((item) => {
      if (!item.productId && !item.variantId && !item.comboId)
        throw new BadRequestException(
          'Each item must have at least one of productId, variantId, or comboId',
        );
      if (item.quantity <= 0)
        throw new BadRequestException(`Invalid quantity ${item.quantity} for item`);
      let price: MoneyValue;
      const checkPrice = (dbPrice: string, label: string) => {
        const effective = money(dbPrice);
        if (subMoney(exact(item.price), effective).abs().gt('0.005'))
          throw new BadRequestException(
            `Price mismatch for ${label}: client ${Number(item.price)} vs DB ${Number(dbPrice)}`,
          );
        return effective;
      };
      let modeFacts: Partial<AuthItem> = { productId: item.productId };
      if (item.variantId) {
        const variant = variantMap.get(item.variantId);
        if (!variant)
          throw new BadRequestException(`Variant ${item.variantId} not found`);
        if (!variant.isActive)
          throw new BadRequestException(`Variant ${item.variantId} is inactive`);
        if (item.productId && item.productId !== variant.productId)
          throw new BadRequestException(
            `Variant ${item.variantId} does not belong to product ${item.productId}`,
          );
        if (!variant.prodIsActive)
          throw new BadRequestException(
            `Product ${variant.productId} for variant ${item.variantId} is inactive`,
          );
        price = checkPrice(
          (variant.salePrice as string | null) ?? (variant.price as string | null) ?? '0',
          `variant ${item.variantId}`,
        );
        modeFacts = {
          productId: variant.productId as string,
          availabilityMode: (variant.prodMode as string | null) ?? null,
          manageStock: (variant.prodManageStock as boolean | null) ?? null,
          managedAvailable:
            Number(variant.managedStockQuantity ?? 0) -
            Number(variant.reservedStock ?? 0),
          productName: variant.prodName as string,
        };
      } else if (item.productId) {
        const product = productMap.get(item.productId);
        if (!product)
          throw new BadRequestException(`Product ${item.productId} not found`);
        if (!product.isActive)
          throw new BadRequestException(`Product ${item.productId} is inactive`);
        price = checkPrice(
          (product.salePrice as string | null) ?? (product.basePrice as string),
          `product ${item.productId}`,
        );
        modeFacts = {
          productId: product.id as string,
          availabilityMode: (product.availabilityMode as string | null) ?? null,
          manageStock: (product.manageStock as boolean | null) ?? null,
          managedAvailable:
            Number(product.managedStockQuantity ?? 0) -
            Number(product.reservedStock ?? 0),
          productName: product.name as string,
        };
      } else {
        const combo = comboMap.get(item.comboId!);
        if (!combo)
          throw new BadRequestException(`Combo ${item.comboId} not found`);
        if (!combo.isActive)
          throw new BadRequestException(`Combo ${item.comboId} is inactive`);
        price = checkPrice(
          (combo.salePrice as string | null) ?? (combo.basePrice as string),
          `combo ${item.comboId}`,
        );
      }
      return {
        productId: modeFacts.productId,
        variantId: item.variantId,
        comboId: item.comboId,
        comboSelection: item.comboSelection,
        sourceWarehouseId: item.sourceWarehouseId,
        quantity: item.quantity,
        price,
        discount: item.discount,
        discountType: item.discountType,
        availabilityMode: modeFacts.availabilityMode,
        manageStock: modeFacts.manageStock,
        managedAvailable: modeFacts.managedAvailable,
        productName: modeFacts.productName,
      };
    });
  }

  private async comboWithItems(tx: StockTx, tenantId: string, comboId: string) {
    const combos = await tx.query(
      `SELECT c.id FROM "Combo" c WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
      [tenantId, comboId],
    );
    if (!combos[0]) return null;
    const items = await tx.query(
      `SELECT ci.id, ci."productId" AS "productId",
              ci."variantId" AS "variantId", ci.quantity
       FROM "ComboItem" ci WHERE ci.tenant_id = $1 AND ci."comboId" = $2
       ORDER BY ci.id ASC`,
      [tenantId, comboId],
    );
    return { id: comboId, items };
  }

  /** enforcePosAvailability twin (mode-aware gate, aggregated). */
  private async enforceAvailability(
    tx: StockTx, tenantId: string, authItems: AuthItem[],
    showroomId: string, imEnabled: boolean,
  ): Promise<void> {
    type GateLine = {
      productId: string; variantId: string | null; quantity: number;
      warehouseId: string; mode: string; manageStock: boolean | null;
      managedAvailable: number | null; name: string;
    };
    const lines: GateLine[] = [];
    for (const item of authItems) {
      const warehouseId = item.sourceWarehouseId || showroomId;
      if (item.comboId) {
        const combo = await this.comboWithItems(tx, tenantId, item.comboId);
        if (!combo) continue;
        const compProductIds = [...new Set(combo.items.map((ci) => ci.productId as string))];
        const compVariantIds = [...new Set(combo.items
          .map((ci) => (ci.variantId as string | null) ||
            item.comboSelection?.[ci.productId as string] || null)
          .filter(Boolean) as string[])];
        const compProducts = compProductIds.length
          ? await tx.query(
              `SELECT p.id, p.name, p."availabilityMode"::text AS "availabilityMode",
                      p."manageStock" AS "manageStock",
                      p.stock AS "managedStockQuantity",
                      p."reservedStock" AS "reservedStock"
               FROM "Product" p WHERE p.tenant_id = $1 AND p.id = ANY($2)`,
              [tenantId, compProductIds])
          : [];
        const compVariants = compVariantIds.length
          ? await tx.query(
              `SELECT v.id, v.stock AS "managedStockQuantity",
                      v."reservedStock" AS "reservedStock"
               FROM "ProductVariant" v
               WHERE v.tenant_id = $1 AND v.id = ANY($2)`,
              [tenantId, compVariantIds])
          : [];
        const cpMap = new Map(compProducts.map((p) => [p.id as string, p]));
        const cvMap = new Map(compVariants.map((v) => [v.id as string, v]));
        for (const ci of combo.items) {
          const compVariantId = (ci.variantId as string | null) ||
            item.comboSelection?.[ci.productId as string] || null;
          const cp = cpMap.get(ci.productId as string);
          if (!cp) continue;
          const cv = compVariantId ? cvMap.get(compVariantId) : undefined;
          lines.push({
            productId: ci.productId as string,
            variantId: compVariantId,
            quantity: Number(ci.quantity) * item.quantity,
            warehouseId,
            mode: (cp.availabilityMode as string | null) ?? 'MANAGED_STOCK',
            manageStock: (cp.manageStock as boolean | null) ?? null,
            managedAvailable: cv
              ? Number(cv.managedStockQuantity ?? 0) - Number(cv.reservedStock ?? 0)
              : Number(cp.managedStockQuantity ?? 0) - Number(cp.reservedStock ?? 0),
            name: cp.name as string,
          });
        }
        continue;
      }
      if (!item.productId) continue;
      lines.push({
        productId: item.productId,
        variantId: item.variantId ?? null,
        quantity: item.quantity,
        warehouseId,
        mode: item.availabilityMode ?? 'MANAGED_STOCK',
        manageStock: item.manageStock ?? null,
        managedAvailable: item.managedAvailable ?? null,
        name: item.productName ?? item.productId,
      });
    }
    const aggregated = new Map<string, GateLine>();
    for (const line of lines) {
      const key = `${line.productId}|${line.variantId ?? ''}|${line.warehouseId}|${line.mode}`;
      const existing = aggregated.get(key);
      if (existing) existing.quantity += line.quantity;
      else aggregated.set(key, { ...line });
    }
    const icLines = [...aggregated.values()]
      .filter((l) => l.mode === 'INVENTORY_CONTROLLED');
    const physicalAvailable = new Map<string, number>();
    if (imEnabled && icLines.length > 0) {
      const rows = await tx.query(
        `SELECT pi."productId" AS "productId", pi."variantId" AS "variantId",
                pi."warehouseId" AS "warehouseId", pi.quantity,
                pi."reservedQuantity" AS "reservedQuantity"
         FROM "PhysicalInventory" pi
         WHERE pi.tenant_id = $1 AND pi."productId" = ANY($2)`,
        [tenantId, [...new Set(icLines.map((l) => l.productId))]],
      );
      for (const row of rows) {
        const available = Math.max(
          0, Number(row.quantity) - Number(row.reservedQuantity));
        const exactKey = `${row.productId}|${row.variantId ?? ''}|${row.warehouseId}`;
        physicalAvailable.set(exactKey, (physicalAvailable.get(exactKey) ?? 0) + available);
        const productKey = `${row.productId}|*|${row.warehouseId}`;
        physicalAvailable.set(productKey, (physicalAvailable.get(productKey) ?? 0) + available);
      }
    }
    for (const line of aggregated.values()) {
      if (line.mode === 'ALWAYS_IN_STOCK') continue;
      if (line.mode === 'ALWAYS_OUT_OF_STOCK')
        throw new BadRequestException(
          `"${line.name}" is out of stock and cannot be sold`);
      if (line.mode === 'INVENTORY_CONTROLLED') {
        if (!imEnabled)
          throw new BadRequestException(
            `"${line.name}" is stocked in physical inventory, but Inventory Management is turned off — it cannot be sold at POS until Inventory Management is enabled`);
        const key = line.variantId
          ? `${line.productId}|${line.variantId}|${line.warehouseId}`
          : `${line.productId}|*|${line.warehouseId}`;
        const available = physicalAvailable.get(key) ?? 0;
        if (line.quantity > available)
          throw new BadRequestException(
            `Insufficient stock for "${line.name}": ${available} available at the selling warehouse, ${line.quantity} requested`);
        continue;
      }
      if (line.manageStock === true && line.managedAvailable !== null &&
          line.quantity > line.managedAvailable)
        throw new BadRequestException(
          `Insufficient stock for "${line.name}": ${line.managedAvailable} available, ${line.quantity} requested`);
    }
  }

  private validateDiscount(
    discount: number | undefined, discountType: string | undefined,
    subtotal: MoneyValue,
  ): void {
    if (discount == null || discount === 0) return;
    if (!Number.isFinite(discount))
      throw new BadRequestException('Discount must be a finite number');
    if (discountType === 'percentage') {
      if (discount < 0)
        throw new BadRequestException('Percentage discount cannot be negative');
      if (discount > 100)
        throw new BadRequestException('Percentage discount cannot exceed 100');
    } else {
      if (discount < 0)
        throw new BadRequestException('Flat discount cannot be negative');
      if (exact(discount).gt(subtotal))
        throw new BadRequestException('Flat discount cannot exceed subtotal');
    }
  }

  private validatePaymentsExact(
    payments: { amount: number }[] | undefined, total: MoneyValue,
  ): void {
    if (!payments?.length) return;
    const sum = payments.reduce(
      (acc, p) => addMoney(acc, exact(p.amount)), money('0'));
    const roundedSum = roundMoney(sum);
    const roundedTotal = roundMoney(total);
    if (roundedSum.gt(roundedTotal))
      throw new BadRequestException(
        `Payment total ${moneyToString(roundedSum)} exceeds order total ${moneyToString(roundedTotal)}`);
    if (roundedSum.lt(roundedTotal))
      throw new BadRequestException(
        `Payment total ${moneyToString(roundedSum)} is less than order total ${moneyToString(roundedTotal)}. Exact payment required for POS orders.`);
  }

  /** recalculate twin, exact: no intermediate rounding. */
  private recalculate(
    items: AuthItem[], orderDiscount: number, orderDiscountType: string,
  ) {
    let subtotal = money('0');
    let totalItemDiscount = money('0');
    for (const item of items) {
      const lineTotal = mulMoney(item.price, String(item.quantity));
      subtotal = addMoney(subtotal, lineTotal);
      if (item.discount) {
        if (!Number.isFinite(item.discount))
          throw new BadRequestException('Item discount must be a finite number');
        if (item.discountType === 'percentage') {
          if (item.discount < 0)
            throw new BadRequestException('Item percentage discount cannot be negative');
          if (item.discount > 100)
            throw new BadRequestException('Item percentage discount cannot exceed 100');
        } else {
          if (item.discount < 0)
            throw new BadRequestException('Item flat discount cannot be negative');
          if (exact(item.discount).gt(lineTotal))
            throw new BadRequestException('Item flat discount cannot exceed line total');
        }
        totalItemDiscount = addMoney(totalItemDiscount,
          item.discountType === 'percentage'
            ? mulMoney(lineTotal, exact(item.discount)).dividedBy(100)
            : exact(item.discount));
      }
    }
    const afterItemDiscount = subMoney(subtotal, totalItemDiscount);
    let orderDiscountVal = money('0');
    if (orderDiscount) {
      orderDiscountVal = orderDiscountType === 'percentage'
        ? mulMoney(afterItemDiscount, exact(orderDiscount)).dividedBy(100)
        : exact(orderDiscount);
    }
    const total = subMoney(subMoney(subtotal, totalItemDiscount), orderDiscountVal);
    return {
      subtotal, total,
      discount: addMoney(totalItemDiscount, orderDiscountVal),
    };
  }

  /** SalesChannelService.resolve twin on this tx (see header census). */
  private async resolveCanonical(
    tx: StockTx, tenantId: string, dto: CreatePosOrderDto,
    showroomName: string | null,
  ) {
    const channel = (dto.channel ?? 'POS') as string;
    let channelEntity = (dto.channelEntity ?? '').trim() || null;
    if (!channelEntity) {
      if (channel === 'POS') {
        const v = (showroomName ?? '').trim();
        channelEntity = v ? v : null;
      } else if (channel === 'WEBSITE') {
        const rows = await tx.query(
          `SELECT s.value FROM "SystemSetting" s
           WHERE s.tenant_id = $1 AND s.key = 'storefront_url' LIMIT 1`,
          [tenantId],
        );
        const candidate = (rows[0]?.value as string | undefined) ||
          process.env.APP_URL || process.env.STOREFRONT_URL || '';
        const raw = candidate.trim();
        if (raw) {
          try {
            const url = new URL(raw.includes('://') ? raw : `https://${raw}`);
            channelEntity = url.hostname || null;
          } catch { channelEntity = null; }
        }
      }
      // PHONE_CALL / MESSAGING: entity stays NULL (preserved).
    }
    // slugSet BEFORE ensureDefaults seed — preserved quirk.
    const slugRows = await tx.query(
      `SELECT sp.slug, sp.enabled FROM "SourcePlatform" sp`, []);
    const knownSlugs = new Set(
      slugRows.filter((r) => r.enabled).map((r) => r.slug as string));
    for (const seed of SOURCE_PLATFORM_SEEDS) {
      await tx.query(
        `INSERT INTO "SourcePlatform" AS sp
           (slug, "displayName", capabilities, "sortOrder", enabled,
            "createdAt", "updatedAt")
         VALUES ($1,$2,$3,$4,true,${NOW_UTC},${NOW_UTC})
         ON CONFLICT (slug) DO NOTHING`,
        [seed.slug, seed.displayName, seed.capabilities, seed.sortOrder],
      );
    }
    const platformRows = await tx.query(
      `SELECT sp.slug, sp.capabilities FROM "SourcePlatform" sp
       WHERE sp.enabled = true ORDER BY sp."sortOrder" ASC, sp."displayName" ASC`,
      [],
    );
    const capabilitiesBySlug = new Map(
      platformRows.map((r) => [r.slug as string, r.capabilities as string[]]));
    const checked = validateSourceForChannel({
      channel: channel as never,
      sourceSlug: dto.sourceSlug ?? null,
      knownSlugs,
      capabilitiesBySlug,
    });
    return {
      channel,
      channelEntity,
      sourceSlug: checked.sourceSlug,
      acquisitionType: dto.acquisitionType ?? null,
    };
  }

  /** CustomerAddressService.syncFromOrder twin on this tx. */
  private async syncAddresses(
    tx: StockTx, tenantId: string, dto: CreatePosOrderDto, orderId: string,
  ): Promise<void> {
    const shipping = readAddressBlob(dto.shippingAddress ?? {});
    const billing = readAddressBlob(dto.billingAddress ?? {});
    const candidates: { type: string; addr: AddressInput }[] = [];
    if (shipping) candidates.push({ type: 'SHIPPING', addr: shipping });
    if (billing) candidates.push({ type: 'BILLING', addr: billing });
    else if (shipping) candidates.push({ type: 'BILLING', addr: shipping });
    for (const { type, addr } of candidates) {
      const hash = addressFingerprint(addr);
      const existing = await tx.query(
        `SELECT ca.id FROM "CustomerAddress" ca
         WHERE ca.tenant_id = $1 AND ca."customerProfileId" = $2
           AND ca.type::text = $3 AND ca."normalizedHash" = $4 LIMIT 1`,
        [tenantId, dto.customerId, type, hash],
      );
      if (existing[0]) continue;
      const counts = await tx.query(
        `SELECT count(*)::int AS n FROM "CustomerAddress" ca
         WHERE ca.tenant_id = $1 AND ca."customerProfileId" = $2
           AND ca.type::text = $3`,
        [tenantId, dto.customerId, type],
      );
      await tx.query(
        `INSERT INTO "CustomerAddress" AS ca (tenant_id, id,
           "customerProfileId", type, "normalizedHash", "isDefault",
           "fullName", phone, "addressLine", area, thana, district,
           division, "postalCode", country, "sourceOrderId",
           "createdAt", "updatedAt")
         VALUES ($1,$2,$3,$4::"CustomerAddressType",$5,$6,$7,$8,$9,$10,$11,
           $12,$13,$14,$15,$16,${NOW_UTC},${NOW_UTC})`,
        [
          tenantId, randomUUID(), dto.customerId, type, hash,
          Number(counts[0].n) === 0, addr.fullName ?? '', addr.phone ?? '',
          addr.addressLine ?? '', addr.area || null, addr.thana || null,
          addr.district || null, addr.division || null,
          addr.postalCode || null, addr.country || 'Bangladesh', orderId,
        ],
      );
    }
  }

  private async deductStock(
    tx: StockTx, tenantId: string,
    ctx: {
      authItems: AuthItem[]; createdItems: Row[]; orderId: string;
      displayId: string; cashierId: string; showroomId: string;
      imEnabled: boolean; resolveStock: PosSaleInput['resolveStock'];
      notify: PosSaleNotify[];
    },
  ): Promise<void> {
    let stockCycleId: string | null = null;
    const ensureStockCycle = async (): Promise<string> => {
      if (!stockCycleId) {
        stockCycleId = randomUUID();
        await tx.query(
          `INSERT INTO "OrderStockCycle" AS c (tenant_id, id, "orderId",
             status, "createdAt", "updatedAt")
           VALUES ($1,$2,$3,'ACTIVE',${NOW_UTC},${NOW_UTC})`,
          [tenantId, stockCycleId, ctx.orderId],
        );
      }
      return stockCycleId;
    };
    const recordPhysicalConsumption = async (params: {
      orderItemId?: string; componentId?: string; productId: string;
      variantId?: string | null; quantity: number; warehouseId?: string;
    }): Promise<void> => {
      const warehouseId = params.warehouseId || ctx.showroomId;
      const cycleId = await ensureStockCycle();
      const pi = await tx.query(
        `SELECT pi.id FROM "PhysicalInventory" pi
         WHERE pi.tenant_id = $1 AND pi."productId" = $2
           AND pi."variantId" IS NOT DISTINCT FROM $3
           AND pi."warehouseId" = $4 AND pi."binLocationId" IS NULL
         ORDER BY pi.id ASC LIMIT 1`,
        [tenantId, params.productId, params.variantId ?? null, warehouseId],
      );
      if (!pi[0]) return;
      const reservationId = randomUUID();
      if (params.componentId) {
        await tx.query(
          `INSERT INTO "ComboComponentPhysicalReservation" AS r (tenant_id,
             id, "componentId", "orderId", "cycleId", "productId",
             "variantId", "warehouseId", quantity, status,
             "createdAt", "updatedAt")
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'CONSUMED',${NOW_UTC},${NOW_UTC})`,
          [tenantId, reservationId, params.componentId, ctx.orderId, cycleId,
           params.productId, params.variantId ?? null, warehouseId,
           params.quantity],
        );
        await tx.query(
          `INSERT INTO "ComboComponentPhysicalReservationAllocation" AS a
             (tenant_id, id, "reservationId", "physicalInventoryId", quantity)
           VALUES ($1,$2,$3,$4,$5)`,
          [tenantId, randomUUID(), reservationId, pi[0].id, params.quantity],
        );
      } else {
        await tx.query(
          `INSERT INTO "PhysicalReservation" AS r (tenant_id, id, "orderId",
             "orderItemId", "cycleId", "productId", "variantId",
             "warehouseId", quantity, status, "createdAt", "updatedAt")
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'CONSUMED',${NOW_UTC},${NOW_UTC})`,
          [tenantId, reservationId, ctx.orderId, params.orderItemId, cycleId,
           params.productId, params.variantId ?? null, warehouseId,
           params.quantity],
        );
        await tx.query(
          `INSERT INTO "PhysicalReservationAllocation" AS a (tenant_id, id,
             "reservationId", "physicalInventoryId", quantity)
           VALUES ($1,$2,$3,$4,$5)`,
          [tenantId, randomUUID(), reservationId, pi[0].id, params.quantity],
        );
      }
    };
    const physicalLeg = async (params: {
      productId: string; variantId?: string | null; quantity: number;
      warehouseId: string;
    }) => {
      const targets = await operatePhysicalInTx(tx, tenantId, 'add', {
        productId: params.productId,
        variantId: params.variantId ?? undefined,
        quantity: -params.quantity,
        reference: ctx.displayId,
        performedBy: ctx.cashierId,
        warehouseId: params.warehouseId,
        ledgerType: 'POS_SALE',
      });
      for (const t of targets)
        ctx.notify.push({ productId: t.productId, variantId: t.variantId, reason: 'managed:add' });
    };
    const managedLegs = async (params: {
      productId: string; variantId?: string | null; quantity: number;
    }) => {
      for (const op of ['reserve', 'deduct'] as const) {
        const targets = await operateManagedInTx(tx, tenantId, op, {
          productId: params.productId,
          variantId: params.variantId ?? undefined,
          quantity: params.quantity,
          reference: ctx.displayId,
          performedBy: ctx.cashierId,
        });
        for (const t of targets)
          ctx.notify.push({
            productId: t.productId, variantId: t.variantId,
            reason: `managed:${op}`,
          });
      }
    };
    const productMode = async (productId: string) => {
      const rows = await tx.query(
        `SELECT p."availabilityMode"::text AS "availabilityMode",
                p."manageStock" AS "manageStock"
         FROM "Product" p WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
        [tenantId, productId],
      );
      return rows[0] ?? null;
    };

    for (let idx = 0; idx < ctx.authItems.length; idx++) {
      const item = ctx.authItems[idx];
      const createdItem = ctx.createdItems[idx];
      const lineWarehouseId = item.sourceWarehouseId || ctx.showroomId;
      if (item.comboId) {
        const combo = await this.comboWithItems(tx, tenantId, item.comboId);
        if (!combo) continue;
        for (const ci of combo.items) {
          const compProduct = await productMode(ci.productId as string);
          const compVariantId = (ci.variantId as string | null) ||
            item.comboSelection?.[ci.productId as string] || null;
          const compQty = Number(ci.quantity) * item.quantity;
          const decision = ctx.resolveStock(
            compProduct?.availabilityMode as string | undefined,
            'deduct', ctx.imEnabled);
          const compPhysicalDeducted = ctx.imEnabled && decision.pi !== 'skip';
          const compManagedDeducted =
            decision.ms === 'deduct' && compProduct?.manageStock === true;
          if (compPhysicalDeducted)
            await physicalLeg({
              productId: ci.productId as string, variantId: compVariantId,
              quantity: compQty, warehouseId: lineWarehouseId,
            });
          if (compManagedDeducted)
            await managedLegs({
              productId: ci.productId as string, variantId: compVariantId,
              quantity: compQty,
            });
          if (compPhysicalDeducted || compManagedDeducted) {
            const snapshotId = randomUUID();
            await tx.query(
              `INSERT INTO "OrderItemComboComponent" AS s (tenant_id, id,
                 "orderItemId", "comboItemId", "productId", "variantId",
                 "unitQuantity", "totalQuantity", "managedStockReserved",
                 "managedStockDeducted", "createdAt", "updatedAt")
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,${NOW_UTC},${NOW_UTC})`,
              [tenantId, snapshotId, createdItem.id, ci.id, ci.productId,
               compVariantId, ci.quantity, compQty, compManagedDeducted],
            );
            if (compPhysicalDeducted)
              await recordPhysicalConsumption({
                componentId: snapshotId, productId: ci.productId as string,
                variantId: compVariantId, quantity: compQty,
                warehouseId: lineWarehouseId,
              });
          }
        }
        continue;
      }
      const product = item.productId ? await productMode(item.productId) : null;
      const decision = ctx.resolveStock(
        product?.availabilityMode as string | undefined, 'deduct', ctx.imEnabled);
      const physicalDeducted = ctx.imEnabled && decision.pi !== 'skip';
      const managedDeducted =
        decision.ms === 'deduct' && product?.manageStock === true;
      if (physicalDeducted)
        await physicalLeg({
          productId: item.productId!, variantId: item.variantId,
          quantity: item.quantity, warehouseId: lineWarehouseId,
        });
      if (managedDeducted)
        await managedLegs({
          productId: item.productId!, variantId: item.variantId,
          quantity: item.quantity,
        });
      if (managedDeducted)
        await tx.query(
          `UPDATE "OrderItem" AS oi
           SET "managedStockReserved" = true, "managedStockDeducted" = true
           WHERE oi.tenant_id = $1 AND oi.id = $2`,
          [tenantId, createdItem.id],
        );
      if (physicalDeducted && item.productId)
        await recordPhysicalConsumption({
          orderItemId: createdItem.id as string, productId: item.productId,
          variantId: item.variantId, quantity: item.quantity,
          warehouseId: lineWarehouseId,
        });
    }
  }

  /** TrackingCaptureService.capture twin (snapshot + outbox + dedup marker). */
  private async captureOfflinePurchase(
    tx: StockTx, tenantId: string,
    ctx: {
      order: Row; authItems: AuthItem[]; createdItems: Row[];
      dto: CreatePosOrderDto; config: Record<string, unknown>;
    },
  ): Promise<void> {
    const { order, dto } = ctx;
    const customer = dto.customerId
      ? await this.customerRow(tx, tenantId, dto.customerId)
      : null;
    let email = ''; let phone = ''; let firstName = ''; let lastName = '';
    if (customer) {
      email = (customer.email as string) || '';
      firstName = (customer.name as string) || '';
      lastName = (customer.lastName as string) || '';
      phone = (customer.phone as string) || '';
    }
    if (!phone) phone = dto.guestPhone || '';
    if (!firstName) firstName = dto.guestName || '';
    const first = ctx.authItems[0];
    let contentName: string | undefined;
    let contentCategory: string | undefined;
    if (first?.productId) {
      const rows = await tx.query(
        `SELECT p.name, c.name AS "categoryName" FROM "Product" p
         LEFT JOIN "Category" c ON c.id = p."categoryId" AND c.tenant_id = $1
         WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
        [tenantId, first.productId],
      );
      contentName = rows[0]?.name as string | undefined;
      contentCategory = (rows[0]?.categoryName as string | null) ?? undefined;
    } else if (first?.comboId) {
      const rows = await tx.query(
        `SELECT c.name FROM "Combo" c
         WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
        [tenantId, first.comboId],
      );
      contentName = rows[0]?.name as string | undefined;
    }
    const eventId = `purchase_${order.id}`;
    const payload = {
      triggerMode: 'offline',
      value: Number(order.total),
      currency: (ctx.config.currency as string) || 'BDT',
      content_ids: ctx.authItems
        .map((i) => i.productId || i.comboId || '').filter(Boolean),
      content_type: 'product',
      content_name: contentName,
      content_category: contentCategory,
      contents: ctx.authItems.map((i) => ({
        id: i.productId || i.comboId || '',
        quantity: i.quantity,
        item_price: Number(i.price.toString()),
      })),
      num_items: ctx.authItems.reduce((s, i) => s + i.quantity, 0),
      customerId: dto.customerId ?? undefined,
      orderId: order.id,
      customer: {
        email: email || undefined,
        phone: phone || undefined,
        firstName: firstName || undefined,
        lastName: lastName || undefined,
        country: 'BD',
      },
    };
    const snapshotId = randomUUID();
    const inserted = await tx.query(
      `INSERT INTO "TrackingSnapshot" AS s (tenant_id, id, "eventId",
         "eventType", "orderId", "ctxId", "eventTime", "actionSource",
         "schemaVersion", payload, "createdAt")
       VALUES ($1,$2,$3,'Purchase',$4,$5,$6,$7,$8,$9::jsonb,${NOW_UTC})
       ON CONFLICT DO NOTHING RETURNING s.id`,
      [
        tenantId, snapshotId, eventId, order.displayId || order.id,
        (order.trackingSessionId as string | null) ?? null,
        Math.floor(new Date(order.createdAt as Date).getTime() / 1000),
        resolveActionSource(order as never), SCHEMA_VERSION,
        JSON.stringify(payload),
      ],
    );
    if (!inserted[0]) {
      // Deduped: best-effort marker, never throws (preserved). A
      // nested savepoint keeps a marker failure from aborting us.
      try {
        await tx.query(`SAVEPOINT pos_sale_tracking_dedup`);
        const existing = await tx.query(
          `SELECT s.id FROM "TrackingSnapshot" s
           WHERE s.tenant_id = $1 AND s."eventId" = $2 LIMIT 1`,
          [tenantId, eventId],
        );
        if (existing[0])
          await tx.query(
            `INSERT INTO "TrackingDispatchEvent" AS e (tenant_id, id,
               "snapshotId", "eventId", "orderId", "ctxId", provider,
               "toStatus", message, "createdAt")
             VALUES ($1,$2,$3,$4,$5,$6,NULL,'DEDUPED','capture dedup',${NOW_UTC})`,
            [tenantId, randomUUID(), existing[0].id, eventId,
             order.displayId || order.id,
             (order.trackingSessionId as string | null) ?? null],
          );
        await tx.query(`RELEASE SAVEPOINT pos_sale_tracking_dedup`);
      } catch {
        await tx.query(`ROLLBACK TO SAVEPOINT pos_sale_tracking_dedup`);
        await tx.query(`RELEASE SAVEPOINT pos_sale_tracking_dedup`);
      }
      return;
    }
    await tx.query(
      `INSERT INTO "TrackingOutbox" AS o (tenant_id, id, "snapshotId",
         "configSnapshot", status, "nextAttemptAt", priority, "createdAt")
       VALUES ($1,$2,$3,$4::jsonb,'PENDING',${NOW_UTC},10,${NOW_UTC})
       ON CONFLICT ("snapshotId") DO NOTHING`,
      [tenantId, randomUUID(), snapshotId, JSON.stringify(ctx.config)],
    );
  }
}

// Packet24-C proposed granular key (flag OFF until coordinator
// registers it + env companions; cast goes away then). No shared
// registry/env edit in this batch (P7 concurrent).
const POS_SALE_CREATE_KEY = 'pos.sale-create' as ClosureKey;

export function selectPosSaleCreate(
  flags: ClosureFlagsService | undefined,
  repository: PosSaleDrizzleRepository | undefined,
): { repository: PosSaleDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled(POS_SALE_CREATE_KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "pos.sale-create" is enabled but DatabaseService is not wired ' +
        'into PosModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}
