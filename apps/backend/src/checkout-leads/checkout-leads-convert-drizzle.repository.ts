import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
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
import { syncCustomerAddressesFromOrderInTx } from '../customers/customers-drizzle.repository';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import {
  findConfiguredGatewayInTx,
  resolveConfiguredGatewayCodeInTx,
  resolvePaymentAccountIdInTx,
} from '../payments/payment-account-drizzle';
import {
  reserveLineInTx,
  type ResolveStockDecision,
} from '../stock/reserve-line-drizzle';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  captureTrackingInTx,
  type TrackingCaptureInput,
} from '../tracking/tracking-capture-drizzle.repository';

/**
 * Packet28-B — checkout-leads.convertToOrder OWNING closure,
 * dual-path flag OFF ('checkout-leads.convert', granular key;
 * requires 'tracking.capture'). The whole conversion tx runs in
 * ONE withTenant money tx. Packet30-E: the pre-tx DB legs join
 * this closure — lead load, initial status, user name and
 * marketing-session fallback in ONE read-only tx
 * (convertPreReads), the ORD displayId counter minted INSIDE
 * the convert tx after the claim (loser burns no seq; rollback
 * reuses it), and the post-commit journal payment read
 * (paymentsForJournal). Service keeps phone normalise,
 * findOrCreateCustomer autocommit (customers module, both
 * paths), address/division resolution, attribution snapshot,
 * plus, on the Drizzle path
 * only, precomputed canonical-channel + tracking config snapshot
 * (read-only legs the Prisma path runs inside its tx —
 * packet26-B precompute pattern; flag OFF byte-identical) and
 * ALL post-commit legs (journal mirror, fullOrder return read).
 *
 * Exactly-once HARDENING (flag-ON only, golden-asserted): the
 * Prisma path has NO lead lock — two parallel converts both pass
 * the PENDING pre-read and mint two orders. Here the lead is
 * CLAIMED first by conditional UPDATE ... WHERE status='PENDING'
 * (convertedOrderId = the pre-generated order id); the loser
 * gets 0 rows and throws ConflictException before any order /
 * stock / payment write, rolling back clean. One lead = one
 * order, ever, on this path.
 *
 * Leaves joining THIS tx: reserveLineInTx (packet28-B stock
 * leaf), syncCustomerAddressesFromOrderInTx (packet25-B),
 * gateway/account leaves (packet26-C), captureTrackingInTx
 * (packet25-C) under an explicit SAVEPOINT — fireOfflinePurchase
 * is best-effort on the Prisma path (catch-all; Prisma savepoints
 * each query internally), so a capture PG error rolls back to
 * the savepoint and the conversion still commits, exactly the
 * observable Prisma contract.
 *
 * Money (DEC-13): subtotal/discount/total recomputed exact from
 * item DTO numbers (String(n), non-finite rejected) instead of
 * the service float reduce; roundMoney HALF_UP 2dp ONCE per
 * persisted Decimal(10,2) field (1.005-class divergence pinned).
 * Combo parent lines skip stock exactly as Prisma (no component
 * snapshots in conversion — pre-existing gap preserved).
 *
 * Pinned divergences: tenant_id = $1 everywhere; client UUIDs;
 * DB-clock timestamps; claim-first lead write; 23505/23503 ->
 * P2002/P2003. SQL-first (DEC-1), parameterized pure SQL.
 * Errors surface; no silent Prisma fallback.
 */

const MONEY_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'money',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

const CONVERT_KEY = 'checkout-leads.convert' as ClosureKey;

export function selectCheckoutLeadsConvert(
  flags: ClosureFlagsService | undefined,
  repository: CheckoutLeadsConvertDrizzleRepository | undefined,
): {
  repository: CheckoutLeadsConvertDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled(CONVERT_KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "checkout-leads.convert" is enabled but DatabaseService ' +
        'is not wired into CheckoutLeadsModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export interface LeadConvertContext {
  leadId: string;
  leadDisplayId: string | null;
  leadEmail: string | null;
  leadCtxId: string | null;
  userId: string;
  userName: string;
  /** Null when counterDateKey mints it inside the tx (packet30-E). */
  displayId: string | null;
  counterDateKey?: string;
  initialStatus: { id: string; name: string };
  items: {
    productId?: string | null;
    comboId?: string | null;
    variantId?: string | null;
    quantity?: number | null;
    price?: number | null;
  }[];
  resolvedCustomerId: string | null;
  shippingCharge: number;
  discountAmount: number;
  discountType: string;
  shippingAddress: unknown;
  billingAddress: unknown;
  canonical: {
    channel: string | null;
    channelEntity: string | null;
    sourceSlug: string | null;
    acquisitionType: string | null;
    channelMappedAt: Date;
  };
  customerNotes: string | null;
  officeNotes: string | null;
  guestName: string | null;
  guestPhone: string | null;
  salesChannel: string;
  sourcePlatform: string;
  sourceType: string;
  sourceEntity: string | null;
  salesChannelType: string | null;
  marketingChannel: string | null;
  attributionSnapshot: unknown;
  paymentOptionType: string | null;
  partialAmount: number | null;
  paymentMethod: string | null;
  paymentMode: string | null;
  accountId: string | null;
  recognition: {
    firstDeliveredAt: Date | null;
    revenueDate: Date | null;
    revenueDateSource: string | null;
  };
  resolveStockDecision: ResolveStockDecision;
  /** Offline Purchase capture input from the created order row;
   * null = do not fire. Throws are savepoint-contained here. */
  buildCapture: (order: {
    id: string;
    displayId: string;
    total: number;
    trackingSessionId: string | null;
    createdAt: Date;
    items: { productId: string | null; comboId: string | null; quantity: number; price: number }[];
    customer: { id: string; name: string | null; email: string | null; phone: string | null } | null;
    guestName: string | null;
    guestPhone: string | null;
    customerEmail: string | null;
  }) => Promise<TrackingCaptureInput | null>;
  onCaptureError: (err: unknown) => void;
}

const exactNum = (n: number): MoneyValue => {
  if (!Number.isFinite(n))
    throw new BadRequestException(`Non-finite amount: ${String(n)}`);
  return money(String(n));
};
const persist = (v: MoneyValue): string => moneyToString(roundMoney(v));
const ZERO = money('0');

function codedError(code: string, message: string): Error {
  return new Prisma.PrismaClientKnownRequestError(message, {
    code,
    clientVersion: 'packet28b',
  });
}

type Tx = {
  query: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
};

export class CheckoutLeadsConvertDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async convertLead(
    tenantId: string,
    ctx: LeadConvertContext,
  ): Promise<{ orderId: string }> {
    try {
      return await this.database.withTenant(
        tenantId,
        (tx) => this.convertInTx(tx, tenantId, ctx),
        MONEY_OPTIONS,
      );
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === '23505')
        throw codedError('P2002', 'Unique constraint failed (CheckoutLead.convert)');
      if (code === '23503')
        throw codedError('P2003', 'Foreign key constraint failed (CheckoutLead.convert)');
      throw err;
    }
  }

  private async convertInTx(
    tx: Tx,
    tenantId: string,
    ctx: LeadConvertContext,
  ): Promise<{ orderId: string }> {
    const orderId = randomUUID();

    // Exactly-once claim FIRST (see header): conditional PENDING ->
    // CONVERTED. Loser of a parallel convert throws before writes.
    const claimed = await tx.query(
      `UPDATE "CheckoutLead" SET status = 'CONVERTED',
         "convertedAt" = ${NOW_UTC}, "convertedById" = $3,
         "convertedOrderId" = $4, "updatedAt" = ${NOW_UTC}
       WHERE tenant_id = $1 AND id = $2 AND status = 'PENDING'
       RETURNING id`,
      [tenantId, ctx.leadId, ctx.userId, orderId],
    );
    if (!claimed[0]) {
      throw new ConflictException('Only PENDING leads can be converted');
    }

    // Packet30-E: mint ORD displayId inside this tx (after the
    // claim, so a parallel loser burns no sequence).
    let displayId = ctx.displayId;
    if (ctx.counterDateKey) {
      const counter = await tx.query(
        `INSERT INTO "OrderCounter" (tenant_id, date, family, seq) ` +
          `VALUES ($1, $2, 'ORD', 1) ` +
          `ON CONFLICT (tenant_id, date, family) ` +
          `DO UPDATE SET seq = "OrderCounter".seq + 1 RETURNING seq`,
        [tenantId, ctx.counterDateKey],
      );
      displayId =
        `ORD-${ctx.counterDateKey}-` +
        String(Number(counter[0].seq)).padStart(4, '0');
    }
    if (!displayId) {
      throw new BadRequestException('Missing order displayId');
    }

    // Exact money (service float reduce stays the Prisma path).
    let subtotal = ZERO;
    for (const i of ctx.items) {
      subtotal = addMoney(
        subtotal,
        mulMoney(exactNum(i.price || 0), String(i.quantity || 1)),
      );
    }
    const discountAmount = exactNum(ctx.discountAmount);
    const effectiveDiscount =
      ctx.discountType === 'percentage'
        ? divMoney(mulMoney(subtotal, discountAmount), '100')
        : discountAmount;
    const totalRaw = subMoney(
      addMoney(subtotal, exactNum(ctx.shippingCharge)),
      effectiveDiscount,
    );
    const total = totalRaw.isGreaterThan(ZERO) ? totalRaw : ZERO;

    const addr =
      typeof ctx.shippingAddress === 'object' && ctx.shippingAddress
        ? (ctx.shippingAddress as Record<string, unknown>)
        : {};
    const guestName = ctx.guestName;
    const initialTimeline = [
      {
        status: ctx.initialStatus.name,
        timestamp: new Date().toISOString(),
        note: `Converted from lead ${ctx.leadDisplayId || ctx.leadId} by ${ctx.userName}`,
        changedBy: ctx.userId,
      },
    ];

    const inserted = await tx.query(
      `INSERT INTO "Order" (
         tenant_id, id, "displayId", "customerId", "statusId", subtotal,
         total, "shippingCharge", discount, "discountType",
         "shippingAddress", channel, "channelEntity", "sourceSlug",
         "acquisitionType", "channelMappedAt", "billingAddress",
         "customerNotes", "officeNotes", "guestName", "guestPhone",
         "customerEmail", "customerPhone", "customerFirstName",
         "customerLastName", "customerCity", "customerState",
         "customerZip", "customerCountry", "salesChannel",
         "sourcePlatform", "sourceType", "sourceEntity",
         "salesChannelType", "showroomId", "marketingChannel",
         "trackingSessionId", attribution, "paymentOptionType",
         "partialAmount", timeline, "firstDeliveredAt", "revenueDate",
         "revenueDateSource", "paymentProof", "ingestFlags",
         "createdAt", "updatedAt")
       VALUES ($1,$2,$3,$4,$5,$6::numeric,$7::numeric,$8::numeric,
         $9::numeric,$10,$11::jsonb,$12::"SalesChannelV2",$13,$14,
         $15::"AcquisitionType",$16::timestamp,$17::jsonb,$18,$19,$20,
         $21,$22,$23,$24,$25,$26,$27,$28,$29,$30::"SalesChannel",$31,
         $32,$33,$34::"SalesChannelType",NULL,$35::"MarketingChannel",
         $36,$37::jsonb,$38::"PaymentOptionType",$39::numeric,
         $40::jsonb,$41::timestamp,$42::timestamp,$43,'{}'::jsonb,
         '{}'::text[],${NOW_UTC},${NOW_UTC})
       RETURNING ("createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
      [
        tenantId,
        orderId,
        displayId,
        ctx.resolvedCustomerId,
        ctx.initialStatus.id,
        persist(subtotal),
        persist(total),
        persist(exactNum(ctx.shippingCharge)),
        persist(discountAmount),
        ctx.discountType,
        JSON.stringify(ctx.shippingAddress ?? null),
        ctx.canonical.channel,
        ctx.canonical.channelEntity,
        ctx.canonical.sourceSlug,
        ctx.canonical.acquisitionType,
        ctx.canonical.channelMappedAt.toISOString(),
        JSON.stringify(ctx.billingAddress ?? {}),
        ctx.customerNotes,
        ctx.officeNotes,
        guestName,
        ctx.guestPhone,
        ctx.leadEmail || null,
        ctx.guestPhone || null,
        guestName?.split(' ')[0] || null,
        guestName?.split(' ').slice(1).join(' ') || null,
        (addr.city as string) || (addr.district as string) || null,
        (addr.state as string) || (addr.division as string) || null,
        (addr.zip as string) || (addr.zipCode as string) || null,
        (addr.country as string) || 'BD',
        ctx.salesChannel,
        ctx.sourcePlatform,
        ctx.sourceType,
        ctx.sourceEntity,
        ctx.salesChannelType,
        ctx.marketingChannel,
        ctx.leadCtxId,
        ctx.attributionSnapshot == null
          ? null
          : JSON.stringify(ctx.attributionSnapshot),
        ctx.paymentOptionType,
        ctx.partialAmount === null ? null : persist(exactNum(ctx.partialAmount)),
        JSON.stringify(initialTimeline),
        ctx.recognition.firstDeliveredAt?.toISOString() ?? null,
        ctx.recognition.revenueDate?.toISOString() ?? null,
        ctx.recognition.revenueDateSource,
      ],
    );
    const createdAt =
      inserted[0].createdAt instanceof Date
        ? (inserted[0].createdAt as Date)
        : new Date(inserted[0].createdAt as string);

    const createdItems: {
      id: string;
      productId: string | null;
      comboId: string | null;
      variantId: string | null;
      quantity: number;
      price: number;
    }[] = [];
    for (const i of ctx.items) {
      const itemId = randomUUID();
      const quantity = i.quantity || 1;
      const price = i.price || 0;
      await tx.query(
        `INSERT INTO "OrderItem" (
           tenant_id, id, "orderId", "productId", "comboId", "variantId",
           quantity, price, "createdAt")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::numeric,${NOW_UTC})`,
        [
          tenantId,
          itemId,
          orderId,
          i.productId ?? null,
          i.comboId ?? null,
          i.variantId ?? null,
          quantity,
          persist(exactNum(price)),
        ],
      );
      createdItems.push({
        id: itemId,
        productId: i.productId ?? null,
        comboId: i.comboId ?? null,
        variantId: i.variantId ?? null,
        quantity,
        price,
      });
    }

    // Stock treatment identical to order create (combo lines skip).
    for (const item of createdItems) {
      if (!item.productId) continue;
      await this.assertConvertedLineAvailability(tx, tenantId, {
        productId: item.productId,
        variantId: item.variantId,
        quantity: item.quantity,
      });
      await reserveLineInTx(tx, tenantId, ctx.resolveStockDecision, {
        productId: item.productId,
        variantId: item.variantId,
        quantity: item.quantity,
        reference: displayId,
        orderId,
        orderItemId: item.id,
      });
    }

    if (ctx.resolvedCustomerId) {
      await tx.query(
        `UPDATE "CustomerProfile" SET "lastOrderAt" = $3::timestamp,
           "lastOrderIp" = NULL, "updatedAt" = ${NOW_UTC}
         WHERE tenant_id = $1 AND id = $2
           AND ("lastOrderAt" IS NULL OR "lastOrderAt" < $3::timestamp)`,
        [tenantId, ctx.resolvedCustomerId, createdAt.toISOString()],
      );
      await syncCustomerAddressesFromOrderInTx(tx, tenantId, {
        customerProfileId: ctx.resolvedCustomerId,
        shippingAddress: ctx.shippingAddress,
        billingAddress: ctx.billingAddress ?? {},
        orderId,
      });
    }

    if (ctx.paymentMethod) {
      const gatewayCode = await resolveConfiguredGatewayCodeInTx(
        tx,
        tenantId,
        String(ctx.paymentMethod),
      );
      if (!gatewayCode) {
        throw new BadRequestException(
          `Unknown payment gateway "${ctx.paymentMethod}". Configure it in Settings → Payment Gateways.`,
        );
      }
      const gateway = await findConfiguredGatewayInTx(tx, tenantId, gatewayCode);
      const accountId = await resolvePaymentAccountIdInTx(tx, tenantId, {
        accountId: ctx.accountId,
        gatewayAccountId: gateway?.accountId,
      });
      const paymentAmount =
        ctx.paymentMode === 'partial' && ctx.partialAmount
          ? exactNum(ctx.partialAmount)
          : total;
      // SECURITY (F25): PENDING, never system-PAID.
      await tx.query(
        `INSERT INTO "Payment" (
           tenant_id, id, "orderId", "gatewayCode", "accountId", amount,
           status, "verifiedBy", "verifiedAt", "recordedAt", "createdAt")
         VALUES ($1,$2,$3,$4,$5,$6::numeric,'PENDING'::"PaymentStatus",
           NULL,NULL,${NOW_UTC},${NOW_UTC})`,
        [
          tenantId,
          randomUUID(),
          orderId,
          gatewayCode,
          accountId,
          persist(paymentAmount),
        ],
      );
    }

    // Supersede the customer's OTHER pending leads (decisions #1/#2).
    if (ctx.guestPhone || ctx.leadCtxId) {
      const settingRows = await tx.query(
        `SELECT value FROM "SystemSetting"
         WHERE tenant_id = $1 AND key = 'checkout_lead_supersede_phone_window_days'
         LIMIT 1`,
        [tenantId],
      );
      const phoneWindowDays = Number(settingRows[0]?.value || 7);
      const phoneCutoff = new Date(
        Date.now() - Math.max(0, phoneWindowDays) * 86400000,
      );
      const params: unknown[] = [tenantId, ctx.leadId];
      const ors: string[] = [];
      if (ctx.leadCtxId) {
        params.push(ctx.leadCtxId);
        ors.push(`"ctxId" = $${params.length}`);
      }
      if (ctx.guestPhone) {
        params.push(ctx.guestPhone, phoneCutoff.toISOString());
        ors.push(
          `(phone = $${params.length - 1} AND "lastSeenAt" >= $${params.length}::timestamp)`,
        );
      }
      await tx.query(
        `UPDATE "CheckoutLead" SET status = 'SUPERSEDED',
           "updatedAt" = ${NOW_UTC}
         WHERE tenant_id = $1 AND status = 'PENDING' AND id <> $2
           AND (${ors.join(' OR ')})`,
        params,
      );
    }

    // Offline Purchase capture, best-effort under a savepoint.
    await tx.query(`SAVEPOINT lead_convert_capture`);
    try {
      let customer: {
        id: string;
        name: string | null;
        email: string | null;
        phone: string | null;
      } | null = null;
      if (ctx.resolvedCustomerId) {
        const rows = await tx.query(
          `SELECT id, name, email, phone FROM "CustomerProfile"
           WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, ctx.resolvedCustomerId],
        );
        if (rows[0])
          customer = {
            id: rows[0].id as string,
            name: (rows[0].name as string) ?? null,
            email: (rows[0].email as string) ?? null,
            phone: (rows[0].phone as string) ?? null,
          };
      }
      const input = await ctx.buildCapture({
        customer,
        guestName: ctx.guestName,
        guestPhone: ctx.guestPhone,
        customerEmail: ctx.leadEmail,
        id: orderId,
        displayId,
        total: Number(total.toString()),
        trackingSessionId: ctx.leadCtxId,
        createdAt,
        items: createdItems.map((i) => ({
          productId: i.productId,
          comboId: i.comboId,
          quantity: i.quantity,
          price: i.price,
        })),
      });
      if (input) await captureTrackingInTx(tx, tenantId, input);
      await tx.query(`RELEASE SAVEPOINT lead_convert_capture`);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
        await tx.query(`ROLLBACK TO SAVEPOINT lead_convert_capture`);
      }
      await tx.query(`RELEASE SAVEPOINT lead_convert_capture`);
      ctx.onCaptureError(err);
    }

    return { orderId };
  }

  /** assertConvertedLineAvailability twin (in-tx counters). */
  private async assertConvertedLineAvailability(
    tx: Tx,
    tenantId: string,
    item: { productId: string; variantId?: string | null; quantity: number },
  ): Promise<void> {
    const rows = await tx.query(
      `SELECT p.name, p."availabilityMode"::text AS "availabilityMode",
              p.stock AS "managedStockQuantity", p."reservedStock"
       FROM "Product" p WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
      [tenantId, item.productId],
    );
    const product = rows[0];
    if (!product) return;
    if (product.availabilityMode === 'ALWAYS_OUT_OF_STOCK') {
      throw new BadRequestException(
        `Product "${product.name as string}" is out of stock and cannot be ordered`,
      );
    }
    if (product.availabilityMode !== 'MANAGED_STOCK') return;
    let managedStockQuantity = Number(product.managedStockQuantity ?? 0);
    let reservedStock = Number(product.reservedStock ?? 0);
    if (item.variantId) {
      const vRows = await tx.query(
        `SELECT v.stock AS "managedStockQuantity", v."reservedStock"
         FROM "ProductVariant" v
         WHERE v.tenant_id = $1 AND v.id = $2 LIMIT 1`,
        [tenantId, item.variantId],
      );
      managedStockQuantity = Number(vRows[0]?.managedStockQuantity ?? 0);
      reservedStock = Number(vRows[0]?.reservedStock ?? 0);
    }
    const available = managedStockQuantity - reservedStock;
    if (available <= 0) {
      throw new BadRequestException(
        `Product "${product.name as string}" is out of stock and cannot be ordered`,
      );
    }
    if (item.quantity > available) {
      throw new BadRequestException(
        `Only ${available} unit(s) of "${product.name as string}" are in stock (requested ${item.quantity})`,
      );
    }
  }

  /**
   * Packet30-E pre-reads in ONE read-only tx: lead (convert
   * fields), initial order status, staff name, marketing
   * session by lead ctxId. Null lead/status keep the service's
   * exact NotFound/BadRequest. Tenant predicate everywhere
   * (Prisma relied on RLS; narrowing only).
   */
  async convertPreReads(
    tenantId: string,
    leadId: string,
    userId: string,
  ): Promise<{
    lead: Record<string, unknown> | null;
    initialStatus: { id: string; name: string } | null;
    userData: { firstName: string; lastName: string } | null;
    sessionFallback: Record<string, unknown> | null;
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const leads = await tx.query(
          `SELECT id, "displayId", phone, name, email, address, items, ` +
            `payload, "paymentMethod", status, fingerprint, "ctxId", ` +
            `occurrences, "convertedOrderId" FROM "CheckoutLead" ` +
            `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, leadId],
        );
        const lead = leads[0] ?? null;
        const statuses = await tx.query(
          `SELECT id, name FROM "OrderStatus" ` +
            `WHERE tenant_id = $1 AND "isInitial" = true ` +
            `ORDER BY "sortOrder" ASC, id ASC LIMIT 1`,
          [tenantId],
        );
        const users = await tx.query(
          `SELECT "firstName", "lastName" FROM "User" ` +
            `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, userId],
        );
        let sessionFallback: Record<string, unknown> | null = null;
        if (lead?.ctxId) {
          const sessions = await tx.query(
            `SELECT "utmSource", "utmMedium", "utmCampaign", ` +
              `"utmContent", "utmTerm", referrer, "landingUrl", ` +
              `"clickId", fbclid, ip, "userAgent", ` +
              `("startedAt" AT TIME ZONE 'UTC') AS "startedAt" ` +
              `FROM "MarketingSession" ` +
              `WHERE tenant_id = $1 AND "sessionToken" = $2 LIMIT 1`,
            [tenantId, lead.ctxId],
          );
          sessionFallback = sessions[0] ?? null;
        }
        return {
          lead,
          initialStatus: statuses[0]
            ? {
                id: statuses[0].id as string,
                name: statuses[0].name as string,
              }
            : null,
          userData: users[0]
            ? {
                firstName: users[0].firstName as string,
                lastName: users[0].lastName as string,
              }
            : null,
          sessionFallback,
        };
      },
      { accessMode: 'read-only', operationClass: 'read' } as const,
    );
  }

  /** Packet30-E post-commit journal payment read (id/status). */
  async paymentsForJournal(
    tenantId: string,
    orderId: string,
  ): Promise<{ id: string; status: string }[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id, status::text AS status FROM "Payment" ` +
            `WHERE tenant_id = $1 AND "orderId" = $2 ORDER BY id ASC`,
          [tenantId, orderId],
        );
        return rows.map((r) => ({
          id: r.id as string,
          status: r.status as string,
        }));
      },
      { accessMode: 'read-only', operationClass: 'read' } as const,
    );
  }
}
