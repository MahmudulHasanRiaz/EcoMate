import {
  getTenantContext,
  requireTenantId,
  tenantCompound,
} from '../tenancy/tenant-context';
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
import { CheckoutLeadsDrizzleRepository } from './checkout-leads-drizzle.repository';
import {
  CheckoutLeadsConvertDrizzleRepository,
  selectCheckoutLeadsConvert,
} from './checkout-leads-convert-drizzle.repository';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger,
  Optional,
  Inject,
} from '@nestjs/common';
import { PaymentStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CustomersService } from '../customers/customers.service';
import { CustomerAddressService } from '../customers/customer-address.service';
import { SalesChannelService } from '../sales-channel/sales-channel.service';
import { TrackingCaptureService } from '../tracking/tracking-capture.service';
import { TrackingSettingsService } from '../tracking/tracking-settings.service';
import { normalizePhone } from '../common/utils/phone-utils';
import { resolveDivision } from '../delivery-areas/data/district-division';
import { resolveActionSource } from '../tracking/meta-action-source';
import { resolveChannels } from '../orders/channels/channel-resolver';
import { ConvertOrderDto } from './dto/convert-order.dto';
import { recognitionPatchFromTimeline } from '../orders/recognition-dates';
import { LEAD_STATUS } from './checkout-lead.constants';
import { dhakaDateParts } from '../common/utils/dhaka-time';
import { buildOrderAttributionSnapshot } from '../orders/order-attribution-snapshot';
import {
  findConfiguredGateway,
  resolveConfiguredGatewayCode,
  resolvePaymentAccountId,
} from '../payments/payment-account';
import { PaymentJournalService } from '../accounting/payment-journal.service';
import { OrdersService } from '../orders/orders.service';

@Injectable()
export class CheckoutLeadsService {
  private readonly logger = new Logger(CheckoutLeadsService.name);
  private readonly drizzleReads?: CheckoutLeadsDrizzleRepository;
  private readonly drizzleConvert?: CheckoutLeadsConvertDrizzleRepository;

  constructor(
    private readonly prisma: PrismaService,
    private readonly customersService: CustomersService,
    private readonly trackingCapture: TrackingCaptureService,
    private readonly trackingSettings: TrackingSettingsService,
    private readonly customerAddressService: CustomerAddressService,
    private readonly salesChannelService: SalesChannelService,
    // Stock treatment for converted orders goes through OrdersService's
    // public per-line entry (the same one Exchange uses) so conversion
    // can never drift from order-create stock semantics.
    private readonly ordersService: OrdersService,
    // Phase 2 — auto-journal for receipts recorded during a lead conversion.
    // Optional so existing unit tests keep working.
    @Optional() private readonly paymentJournal?: PaymentJournalService,
    // DatabaseService/ClosureFlagsService optional (appended last)
    // so existing tests and any boot without those modules keep
    // working on the Prisma path (fail-to-Prisma). Construction
    // never connects (lazy pool), so flag-off boot is unchanged.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional() @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new CheckoutLeadsDrizzleRepository(database)
      : undefined;
    this.drizzleConvert = database
      ? new CheckoutLeadsConvertDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet8 batch D, hr-leave pattern):
   * the closure-flag system is the only enable path —
   * 'checkout-leads.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_CHECKOUT_LEADS_READS (+ optional tenant
   * cohort), gated by the DRIZZLE_DATABASE_ENABLED master switch.
   * Anything else — flags unwired, default off, master off,
   * cohort mismatch — is the Prisma path. Rollback is flipping
   * the closure flag off.
   *
   * Scope is the pure reads ONLY (findAll/findOne/getSummary).
   * upsert/updateStatus/assign/bulkAssign/bulkStatus/
   * convertToOrder stay on Prisma pinned, including their
   * internal lead load (findOnePrisma below) — a write closure
   * must never split across pools. See
   * checkout-leads-drizzle.repository.ts header.
   *
   * The cohort check uses the tenant from request context when
   * one is present (cohort configured + no tenant = off, per
   * closure-flag semantics); requireTenantId() runs only once
   * Drizzle is selected, so the Prisma path never gains a
   * tenant-context requirement it did not have. Enabled but no
   * DatabaseService wired is a misconfiguration and throws —
   * silently serving Prisma would mask it, and a Drizzle error
   * likewise surfaces instead of falling back.
   *
   * The 'checkout-leads.reads' registry entry + env companions
   * land in the packet8 integration packet (not touched here);
   * defaults off (fail-to-Prisma) until then.
   */
  private drizzleRead(): {
    repository: CheckoutLeadsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('checkout-leads.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "checkout-leads.reads" is enabled but ' +
          'DatabaseService is not wired into CheckoutLeadsModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet18c, categories pattern):
   * 'checkout-leads.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_CHECKOUT_LEADS_WRITES (+ optional _TENANTS
   * cohort), gated by DRIZZLE_DATABASE_ENABLED. Default off =
   * Prisma; rollback is flipping the flag off. Registry entry +
   * env companions land in the packet18 integration packet (not
   * touched here; the ClosureKey cast goes away then).
   * Flags-unwired short-circuits first. Scope: fingerprint dedup
   * update, updateStatus, assign, bulkAssign, bulkStatus.
   * Lead create/counter: packet30-E proposed closure;
   * convertToOrder: 'checkout-leads.convert' (packet28-B+30-E).
   */
  private drizzleWrite(): {
    repository: CheckoutLeadsDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled(
        'checkout-leads.writes' as ClosureKey,
        tenantId,
      )
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "checkout-leads.writes" is enabled but ' +
          'DatabaseService is not wired into CheckoutLeadsModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }


  /**
   * Packet30-E selection: 'checkout-leads.lead-create' PROPOSED
   * key (registry/env companions are coordinator integration;
   * until registered production warns + fails to Prisma,
   * dev/test throw on unknown key; flags-unwired short-circuits).
   */
  private drizzleLeadCreate(): {
    repository: CheckoutLeadsDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled(
        'checkout-leads.lead-create' as ClosureKey,
        tenantId,
      )
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "checkout-leads.lead-create" is enabled but ' +
          'DatabaseService is not wired into CheckoutLeadsModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  async findAll(query: {
    page?: number;
    perPage?: number;
    search?: string;
    status?: string;
    assignedToId?: string;
    sort?: string;
    order?: string;
  }) {
    const page = query.page || 1;
    const perPage = Math.min(100, Math.max(1, Math.floor(query.perPage ?? 20) || 20));
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findAll(drizzle.tenantId, {
        page,
        perPage,
        search: query.search || undefined,
        phoneSearch: query.search
          ? normalizePhone(query.search) || query.search
          : undefined,
        status:
          query.status && query.status !== 'all' ? query.status : undefined,
        assignedToId:
          query.assignedToId === 'unassigned'
            ? null
            : query.assignedToId || undefined,
        sort: query.sort || 'lastSeenAt',
        order: query.order || 'desc',
      });
    }
    // Packet40-B shadow dual-read (checkout-leads.reads): Prisma
    // live truth, Drizzle detached compare only. OFF = direct Prisma.
    const prismaRead = async () => {
    const where: any = {};

    if (query.search) {
      const normalizedSearch = normalizePhone(query.search) || query.search;
      where.OR = [
        { name: { contains: query.search, mode: 'insensitive' } },
        { phone: { contains: normalizedSearch } },
        { email: { contains: query.search, mode: 'insensitive' } },
      ];
    }
    if (query.status && query.status !== 'all') where.status = query.status;
    if (query.assignedToId === 'unassigned') where.assignedToId = null;
    else if (query.assignedToId) where.assignedToId = query.assignedToId;

    const [data, total] = await Promise.all([
      this.prisma.checkoutLead.findMany({
        where,
        skip: (page - 1) * perPage,
        take: perPage,
        orderBy: {
          [query.sort || 'lastSeenAt']: (query.order || 'desc') as
            | 'asc'
            | 'desc',
        },
        include: {
          assignedTo: { select: { id: true, firstName: true, lastName: true } },
          convertedBy: {
            select: { id: true, firstName: true, lastName: true },
          },
        },
      }),
      this.prisma.checkoutLead.count({ where }),
    ]);

    const orderIds = data
      .map((l) => l.convertedOrderId)
      .filter(Boolean) as string[];
    const orders =
      orderIds.length > 0
        ? await this.prisma.order.findMany({
            where: { id: { in: orderIds } },
            select: { id: true, displayId: true },
          })
        : [];
    const orderMap = new Map(
      orders.map((o) => [o.id, { id: o.id, displayId: o.displayId }]),
    );

    return {
      data: data.map((l) => ({
        ...l,
        convertedOrder: l.convertedOrderId
          ? orderMap.get(l.convertedOrderId) || null
          : null,
      })),
      meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
    };
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'checkout-leads.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? () =>
              repo.findAll(tenantId, {
                page,
                perPage,
                search: query.search || undefined,
                phoneSearch: query.search
                  ? normalizePhone(query.search) || query.search
                  : undefined,
                status:
                  query.status && query.status !== 'all'
                    ? query.status
                    : undefined,
                assignedToId:
                  query.assignedToId === 'unassigned'
                    ? null
                    : query.assignedToId || undefined,
                sort: query.sort || 'lastSeenAt',
                order: query.order || 'desc',
              })
          : null,
      ) ?? prismaRead()
    );
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      const lead = await drizzle.repository.findOne(drizzle.tenantId, id);
      if (!lead) throw new NotFoundException('Checkout lead not found');
      return lead;
    }
    // Packet40-B shadow: public read only — write closures keep
    // calling findOnePrisma directly, never shadowed.
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'checkout-leads.reads',
        tenantId,
        () => this.findOnePrisma(id),
        repo && tenantId
          ? async () => {
              const lead = await repo.findOne(tenantId, id);
              if (!lead)
                throw new NotFoundException('Checkout lead not found');
              return lead;
            }
          : null,
      ) ?? this.findOnePrisma(id)
    );
  }

  /**
   * Prisma lead load, pinned for every write closure
   * (updateStatus/convertToOrder/assign) on BOTH flag states —
   * writes never read through the Drizzle pool. Also the
   * flag-off findOne path. Exact 404/shape shared with the
   * Drizzle detail read.
   */
  private async findOnePrisma(id: string) {
    const lead = await this.prisma.checkoutLead.findFirst({
      where: { id },
      include: {
        assignedTo: { select: { id: true, firstName: true, lastName: true } },
        assignedBy: { select: { id: true, firstName: true, lastName: true } },
        convertedBy: { select: { id: true, firstName: true, lastName: true } },
      },
    });
    if (!lead) throw new NotFoundException('Checkout lead not found');
    let convertedOrder: { id: string; displayId: string } | null = null;
    if (lead.convertedOrderId) {
      const order = await this.prisma.order.findFirst({
        where: { id: lead.convertedOrderId },
        select: { id: true, displayId: true },
      });
      if (order) convertedOrder = order;
    }
    return { ...lead, convertedOrder };
  }

  async upsert(dto: {
    phone?: string;
    name?: string;
    email?: string;
    address?: any;
    items?: any;
    payload?: any;
    paymentMethod?: string;
    fingerprint?: string;
    fbp?: string;
    fbc?: string;
    ctxId?: string;
    attribution?: Record<string, unknown>;
    device?: Record<string, unknown>;
  }) {
    if (dto.phone) {
      const normalized = normalizePhone(dto.phone);
      if (!normalized) {
        throw new BadRequestException(
          'Invalid Bangladeshi phone number format. Use 01XXXXXXXXX or +8801XXXXXXXXX.',
        );
      }
      dto.phone = normalized;
    }

    // Packet30-E: atomic dedup-or-create whole tx (proposed flag
    // OFF). Supersedes the fingerprint-update + pinned-create
    // split below when enabled; fire Lead only on a real create,
    // exactly as the Prisma path.
    const leadCreate = this.drizzleLeadCreate();
    if (leadCreate) {
      const { year, month, day } = dhakaDateParts();
      const counterDateKey =
        `LEAD-${String(year).slice(2)}` +
        `${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`;
      const { lead, created } =
        await leadCreate.repository.createLeadAtomic(leadCreate.tenantId, {
          phone: dto.phone,
          name: dto.name,
          email: dto.email,
          address: dto.address,
          items: dto.items,
          paymentMethod: dto.paymentMethod,
          fingerprint: dto.fingerprint,
          ctxId: dto.ctxId,
          counterDateKey,
          mergePayload: (existing) => this.mergeLeadPayload(dto, existing),
        });
      if (created) {
        this.fireLeadEvent(lead, dto, leadCreate.tenantId).catch((err) => {
          this.logger.error('Failed to fire lead event:', err);
        });
      }
      return lead;
    }

    if (dto.fingerprint) {
      const drizzle = this.drizzleWrite();
      if (drizzle) {
        const updated = await drizzle.repository.updateByFingerprint(
          drizzle.tenantId,
          dto.fingerprint,
          {
            name: dto.name,
            email: dto.email,
            address: dto.address,
            items: dto.items,
            paymentMethod: dto.paymentMethod,
            ctxId: dto.ctxId,
            mergePayload: (existing) =>
              this.mergeLeadPayload(dto, existing),
          },
        );
        if (updated) return updated;
        // Miss: fall through to the Prisma create below
        // (packet30-E atomic path above when its flag is on).
      } else {
      const existing = await this.prisma.checkoutLead.findFirst({
        where: { fingerprint: dto.fingerprint, status: 'PENDING' },
      });
      if (existing) {
        return this.prisma.checkoutLead.update({
          where: { id: existing.id },
          data: {
            name: dto.name,
            email: dto.email,
            address: dto.address,
            items: dto.items,
            payload: this.mergeLeadPayload(dto, existing.payload),
            paymentMethod: dto.paymentMethod,
            ctxId: dto.ctxId,
            lastSeenAt: new Date(),
            occurrences: { increment: 1 },
          },
        });
      }
      }
    }

    const lead = await this.prisma.checkoutLead.create({
      data: {
        displayId: await this.leadDisplayId(),
        phone: dto.phone,
        name: dto.name,
        email: dto.email,
        address: dto.address,
        items: dto.items,
        payload: this.mergeLeadPayload(dto, null),
        paymentMethod: dto.paymentMethod,
        fingerprint: dto.fingerprint,
        ctxId: dto.ctxId,
        firstSeenAt: new Date(),
        lastSeenAt: new Date(),
      },
    });

    // Fire Lead event for new leads (with 1hr cooldown per phone)
    this.fireLeadEvent(lead, dto).catch((err) => {
      this.logger.error('Failed to fire lead event:', err);
    });

    return lead;
  }

  /**
   * Fold the landing signals carried by the lead request into the stored
   * payload. Existing values win only when the new request brought nothing —
   * the first capture of a journey is the one that saw the ad click.
   */
  private mergeLeadPayload(
    dto: { payload?: Record<string, unknown>; attribution?: Record<string, unknown>; device?: Record<string, unknown> },
    existing: unknown,
  ): any {
    const prior = (existing as Record<string, unknown>) ?? {};
    const payload: Record<string, unknown> = { ...prior, ...(dto.payload ?? {}) };
    if (dto.attribution) {
      payload.attribution = { ...((prior.attribution as object) ?? {}), ...dto.attribution };
    }
    if (dto.device && !prior.device) {
      payload.device = dto.device;
    }
    return Object.keys(payload).length ? (payload as any) : undefined;
  }

  private async fireLeadEvent(
    lead: any,
    dto: {
      phone?: string;
      name?: string;
      fbp?: string;
      fbc?: string;
      ctxId?: string;
    },
    leadCreateTenantId?: string,
  ) {
    const phone = lead.phone || dto.phone;
    if (!phone) return;

    // 1hr cooldown: skip if the same phone captured a Lead snapshot in the last 60
    // min. The lead capture stores the phone canonically in payload.customer.phone
    // (TrackingSnapshot.orderId is null for leads), so the dedup lookup uses the
    // JSON path — the snapshot row the capture itself writes is the cooldown marker.
    // Packet30-E: cooldown + SKU reads in one read tx when the
    // lead-create closure created this lead; Prisma otherwise.
    // Item ids are needed before the SKU leg either way.
    const leadItemsEarly: Array<{ id?: string; productId?: string }> =
      Array.isArray((lead as any)?.items) ? (lead as any).items : [];
    const earlyItemIds = [
      ...new Set(
        leadItemsEarly.map((i) => i?.id ?? i?.productId).filter(Boolean),
      ),
    ] as string[];
    let drizzleProducts: { id: string; sku: string | null }[] | null = null;
    if (leadCreateTenantId && this.drizzleReads) {
      const reads = await this.drizzleReads.leadEventReads(
        leadCreateTenantId,
        phone,
        new Date(Date.now() - 60 * 60 * 1000),
        earlyItemIds,
      );
      if (reads.recent) return;
      drizzleProducts = reads.products;
    } else {
      const recent = await this.prisma.trackingSnapshot.findFirst({
        where: {
          eventType: 'Lead',
          payload: { path: ['customer', 'phone'], equals: phone },
          createdAt: { gte: new Date(Date.now() - 60 * 60 * 1000) },
        },
      });
      if (recent) return;
    }

    const leadName = lead.name || dto.name || undefined;
    const configSnapshot = await this.trackingSettings.buildConfigSnapshot();

    // Lead carries the FULL Purchase parameter set (value, currency, content
    // rows, identity): platforms optimize and match a Lead far better when it
    // looks like the purchase it previews. Item ids from the storefront are
    // product UUIDs, so SKUs are resolved here for content parity with the
    // Purchase snapshot the converted order will later emit (same content_ids
    // on Lead and Purchase = consistent catalog matching on both providers).
    const leadItems: Array<{
      id?: string;
      productId?: string;
      name?: string;
      price?: number;
      quantity?: number;
      comboId?: string;
    }> = Array.isArray((lead as any)?.items) ? (lead as any).items : [];
    // Storefront lead items carry `id`; persisted/converted shapes may carry
    // `productId` instead — accept both so content resolution never misses.
    const itemIdOf = (i: (typeof leadItems)[number]) => i?.id ?? i?.productId;
    const itemIds = [...new Set(leadItems.map((i) => itemIdOf(i)).filter(Boolean))] as string[];
    const products =
      drizzleProducts ??
      (itemIds.length
        ? await this.prisma.product.findMany({
            where: { id: { in: itemIds } },
            select: { id: true, sku: true },
          })
        : []);
    const skuById = new Map(products.map((p) => [p.id, p.sku]));
    const contentIds = leadItems
      .map((i) => {
        const rawId = itemIdOf(i);
        return i?.comboId || (rawId ? skuById.get(rawId) || rawId : '') || '';
      })
      .filter(Boolean);
    const contents = leadItems
      .map((i) => {
        const rawId = itemIdOf(i);
        const id = i?.comboId || (rawId ? skuById.get(rawId) || rawId : '') || '';
        const quantity =
          typeof i?.quantity === 'number' && i.quantity > 0 ? i.quantity : 1;
        const price = Number(i?.price);
        if (!id) return null;
        return {
          id,
          quantity,
          ...(Number.isFinite(price) ? { item_price: price } : {}),
          ...(i?.name ? { name: i.name } : {}),
        };
      })
      .filter(
        (
          r,
        ): r is {
          id: string;
          quantity: number;
          item_price?: number;
          name?: string;
        } => r !== null,
      );
    const leadValue = leadItems.reduce((s, i) => {
      const price = Number(i?.price);
      const qty = typeof i?.quantity === 'number' && i.quantity > 0 ? i.quantity : 1;
      return s + (Number.isFinite(price) ? price * qty : 0);
    }, 0);
    const firstItem = leadItems[0];
    const leadAddress = ((lead as any)?.address ?? {}) as Record<string, unknown>;
    const leadDistrict =
      String(leadAddress.district ?? leadAddress.city ?? '') || undefined;

    await this.trackingCapture.capture({
      eventId: `lead_${lead.id}`,
      eventType: 'Lead',
      ctxId: dto.ctxId || undefined,
      eventTime: Math.floor(Date.now() / 1000),
      actionSource: 'website',
      payload: {
        currency: 'BDT',
        ...(leadValue > 0 ? { value: leadValue } : {}),
        ...(contentIds.length ? { content_ids: contentIds } : {}),
        ...(contentIds.length ? { content_type: 'product' as const } : {}),
        ...(firstItem?.name ? { content_name: firstItem.name } : {}),
        ...(contents.length ? { contents } : {}),
        ...(leadItems.length
          ? {
              num_items: leadItems.reduce(
                (s, i) => s + (typeof i?.quantity === 'number' && i.quantity > 0 ? i.quantity : 1),
                0,
              ),
            }
          : {}),
        customer: {
          email: (lead as any)?.email || undefined,
          phone: phone || undefined,
          // Canonical customer has firstName/lastName (adapter contract);
          // a lead only carries a single display name.
          firstName: leadName,
          ...(leadDistrict ? { city: leadDistrict, state: leadDistrict } : {}),
          country: 'BD',
        },
      },
      configSnapshot,
    });
  }

  async updateStatus(id: string, status: string, userId?: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.updateStatus(
        drizzle.tenantId,
        id,
        status,
        userId,
      );
    }
    const lead = await this.findOnePrisma(id);
    if (lead.status === 'CONVERTED') {
      throw new BadRequestException('Cannot change status of a converted lead');
    }

    const data: any = { status };
    if (status === 'CONVERTED' && userId) {
      data.convertedById = userId;
      data.convertedAt = new Date();
    }

    return this.prisma.checkoutLead.update({ where: { id }, data });
  }

  /**
 * Canonical attribution for a converted lead.
 *
 * A lead conversion is a phone/offline sale. The channel comes from the
 * override when staff stated one, else from the legacy salesChannel, else
 * NULL — an unstated venue is not guessed. Acquisition is deliberately NULL:
 * taking a phone call establishes no marketing evidence, so calling it
 * organic would be fabrication.
 */
private async resolveCanonicalLead(
    overrides: any,
    userId: string,
  ): Promise<Record<string, unknown>> {
    const channel =
      overrides?.channel ??
      (overrides?.salesChannel === 'CALL'
        ? 'PHONE_CALL'
        : overrides?.salesChannel === 'WEBSITE'
          ? 'WEBSITE'
          : null);
    const resolved = await this.salesChannelService.resolve(
      {
        channel,
        channelEntity: overrides?.channelEntity ?? null,
        sourceSlug: overrides?.sourceSlug ?? null,
        acquisitionType: overrides?.acquisitionType ?? null,
      },
      { staffUserId: userId },
    );
    return {
      channel: resolved.channel,
      channelEntity: resolved.channelEntity,
      sourceSlug: resolved.sourceSlug,
      acquisitionType: resolved.acquisitionType,
      channelMappedAt: new Date(),
    };
  }

  /**
   * Managed availability pre-check for one converted line — the same gate
   * order create runs (OrdersService.assertManagedAvailability, mirrored
   * messages): MANAGED_STOCK lines check the product's counters, or the
   * variant's counters for variant lines; ALWAYS_OUT_OF_STOCK is rejected
   * outright. Physical-layer sufficiency is enforced by the reserve call
   * itself (it throws on insufficient physical stock).
   */
  private async assertConvertedLineAvailability(
    tx: Prisma.TransactionClient,
    item: { productId: string; variantId?: string | null; quantity: number },
  ): Promise<void> {
    const product = await tx.product.findFirst({
      where: { id: item.productId },
      select: {
        name: true,
        availabilityMode: true,
        managedStockQuantity: true,
        reservedStock: true,
      },
    });
    if (!product) return; // legacy line without a product row — the reserve path tolerates it the same way
    if (product.availabilityMode === 'ALWAYS_OUT_OF_STOCK') {
      throw new BadRequestException(
        `Product "${product.name}" is out of stock and cannot be ordered`,
      );
    }
    if (product.availabilityMode !== 'MANAGED_STOCK') return;
    let managedStockQuantity = product.managedStockQuantity ?? 0;
    let reservedStock = product.reservedStock ?? 0;
    if (item.variantId) {
      const variant = await tx.productVariant.findFirst({
        where: { id: item.variantId },
        select: { managedStockQuantity: true, reservedStock: true },
      });
      managedStockQuantity = variant?.managedStockQuantity ?? 0;
      reservedStock = variant?.reservedStock ?? 0;
    }
    const available = managedStockQuantity - reservedStock;
    if (available <= 0) {
      throw new BadRequestException(
        `Product "${product.name}" is out of stock and cannot be ordered`,
      );
    }
    if (item.quantity > available) {
      throw new BadRequestException(
        `Only ${available} unit(s) of "${product.name}" are in stock (requested ${item.quantity})`,
      );
    }
  }

  async convertToOrder(
    id: string,
    userId: string,
    overrides?: ConvertOrderDto,
    clientIp?: string,
  ) {
    // Packet30-E: select convert FIRST so its pre/post DB legs
    // run on the Drizzle pool under the existing
    // 'checkout-leads.convert' closure; flag OFF = Prisma legs
    // below, byte-identical order.
    const drizzleConvert = selectCheckoutLeadsConvert(
      this.flags,
      this.drizzleConvert,
    );
    const preReads = drizzleConvert
      ? await drizzleConvert.repository.convertPreReads(
          drizzleConvert.tenantId,
          id,
          userId,
        )
      : null;
    if (preReads && !preReads.lead) {
      throw new NotFoundException('Checkout lead not found');
    }
    const lead: any = preReads ? preReads.lead : await this.findOnePrisma(id);
    if (lead.status !== 'PENDING') {
      throw new BadRequestException('Only PENDING leads can be converted');
    }

    const items =
      overrides?.items ||
      (Array.isArray(lead.items) ? (lead.items as any[]) : []);
    if (items.length === 0) {
      throw new BadRequestException('Lead has no items to convert');
    }

    let guestPhone = overrides?.guestPhone ?? lead.phone ?? undefined;
    if (guestPhone) {
      const normalized = normalizePhone(guestPhone);
      if (!normalized) throw new BadRequestException('Invalid phone number');
      guestPhone = normalized;
    }

    const initialStatus: any = preReads
      ? preReads.initialStatus
      : await this.prisma.orderStatus.findFirst({
          where: { isInitial: true },
        });
    if (!initialStatus)
      throw new BadRequestException('No initial order status');

    // Drizzle path mints inside the convert tx (packet30-E).
    const displayId = drizzleConvert
      ? null
      : await this.generateOrderDisplayId();
    const counterDateKey = drizzleConvert
      ? (() => {
          const { year, month, day } = dhakaDateParts();
          return (
            `${String(year).slice(2)}${String(month).padStart(2, '0')}` +
            `${String(day).padStart(2, '0')}`
          );
        })()
      : undefined;

    const userData = preReads
      ? preReads.userData
      : await this.prisma.userProfile.findFirst({
          where: { id: userId },
          select: { firstName: true, lastName: true },
        });
    const userName = userData
      ? `${userData.firstName} ${userData.lastName}`.trim()
      : userId;

    const guestName = overrides?.guestName ?? lead.name;
    let resolvedCustomerId: string | null = null;
    if (guestPhone && guestName) {
      const customer = await this.customersService.findOrCreateCustomer(
        guestPhone,
        guestName,
        clientIp,
      );
      resolvedCustomerId = customer.id;
    }

    const shippingCharge = overrides?.shippingCharge ?? 0;
    const discountAmount = overrides?.discount ?? 0;
    const discountType = overrides?.discountType ?? 'flat';

    let shippingAddress = overrides?.shippingAddress ?? (lead.address as any);
    if (overrides?.district || overrides?.thana) {
      shippingAddress = {
        ...(typeof shippingAddress === 'object' ? shippingAddress : {}),
        district: overrides.district,
        thana: overrides.thana,
        division: resolveDivision(overrides.district) ?? undefined,
        ...(overrides.shippingAddress
          ? typeof overrides.shippingAddress === 'object'
            ? overrides.shippingAddress
            : {}
          : {}),
      };
    } else if (typeof shippingAddress === 'object' && shippingAddress) {
      // Lazy-resolve the division for lead rows that carry a district.
      const district =
        shippingAddress.district || shippingAddress.city || undefined;
      if (district && !shippingAddress.division) {
        shippingAddress = {
          ...shippingAddress,
          division: resolveDivision(district) ?? undefined,
        };
      }
    }

    const subtotal = items.reduce(
      (s: number, i: any) => s + (i.price || 0) * (i.quantity || 1),
      0,
    );
    const effectiveDiscount =
      discountType === 'percentage'
        ? subtotal * (discountAmount / 100)
        : discountAmount;
    const total = Math.max(0, subtotal + shippingCharge - effectiveDiscount);

    const pm = overrides?.paymentMethod ?? lead.paymentMethod;

    // Frozen attribution for the converted order. The lead captured a ctxId, so
    // the journey session is the server-side fallback; the lead payload carries
    // the landing signals when the storefront managed to send them. Without
    // this, a converted lead lost every trace of which ad/search produced it.
    const leadPayload = (lead.payload as Record<string, any>) ?? {};
    const sessionFallback: any = preReads
      ? preReads.sessionFallback
      : lead.ctxId
        ? await this.prisma.marketingSession.findFirst({
          where: { sessionToken: lead.ctxId },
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
    const attributionSnapshot = buildOrderAttributionSnapshot({
      attribution: leadPayload.attribution ?? null,
      device: leadPayload.device ?? null,
      sessionToken: lead.ctxId ?? null,
      session: sessionFallback,
      sessionStartedAt: sessionFallback?.startedAt ?? null,
    });

    let fullOrder: any = null;

    // Packet28-B ('checkout-leads.convert', flag-off): whole
    // conversion tx in one withTenant money tx, lead claimed
    // exactly-once. Canonical-channel + tracking config are
    // precomputed read-only legs on this path only (packet26-B
    // pattern); packet30-E pre/post legs above/below.
    if (drizzleConvert) {
      const canonical = await this.resolveCanonicalLead(overrides, userId);
      const configSnapshot =
        await this.trackingSettings.buildConfigSnapshot();
      const resolved = resolveChannels({
        salesChannel: overrides?.salesChannel || 'OFFLINE',
        source: null,
        sourcePlatform: overrides?.sourcePlatform || 'PHONE',
        sourceType: overrides?.sourceType || 'CALL',
        sourceEntity: overrides?.sourceEntity || null,
      });
      const recognition = recognitionPatchFromTimeline([
        { status: initialStatus.name, timestamp: new Date().toISOString() },
      ]);
      const { orderId } = await drizzleConvert.repository.convertLead(
        drizzleConvert.tenantId,
        {
          leadId: id,
          leadDisplayId: lead.displayId ?? null,
          leadEmail: lead.email ?? null,
          leadCtxId: lead.ctxId ?? null,
          userId,
          userName,
          displayId,
          counterDateKey,
          initialStatus: { id: initialStatus.id, name: initialStatus.name },
          items,
          resolvedCustomerId,
          shippingCharge,
          discountAmount,
          discountType,
          shippingAddress,
          billingAddress:
            typeof overrides?.billingAddress === 'object' &&
            overrides.billingAddress
              ? overrides.billingAddress
              : {},
          canonical: {
            channel: (canonical.channel as string | null) ?? null,
            channelEntity: (canonical.channelEntity as string | null) ?? null,
            sourceSlug: (canonical.sourceSlug as string | null) ?? null,
            acquisitionType:
              (canonical.acquisitionType as string | null) ?? null,
            channelMappedAt: canonical.channelMappedAt as Date,
          },
          customerNotes: overrides?.customerNotes ?? null,
          officeNotes: overrides?.officeNotes ?? null,
          guestName: guestName ?? null,
          guestPhone: guestPhone ?? null,
          salesChannel: (overrides?.salesChannel || 'OFFLINE') as string,
          sourcePlatform: overrides?.sourcePlatform || 'PHONE',
          sourceType: overrides?.sourceType || 'CALL',
          sourceEntity: overrides?.sourceEntity || null,
          salesChannelType: resolved.salesChannelType,
          marketingChannel: resolved.marketingChannel,
          attributionSnapshot,
          paymentOptionType:
            overrides?.paymentMode === 'cod'
              ? 'CASH_ON_DELIVERY'
              : overrides?.paymentMode === 'partial'
                ? 'PARTIAL_PAYMENT'
                : overrides?.paymentMode === 'full'
                  ? 'FULL_PAYMENT'
                  : null,
          partialAmount:
            overrides?.paymentMode === 'partial'
              ? (overrides.partialAmount ?? null)
              : null,
          paymentMethod: pm ?? null,
          paymentMode: overrides?.paymentMode ?? null,
          accountId: overrides?.accountId ?? null,
          recognition: {
            firstDeliveredAt: recognition.firstDeliveredAt ?? null,
            revenueDate: recognition.revenueDate ?? null,
            revenueDateSource: recognition.revenueDateSource ?? null,
          },
          resolveStockDecision: (m, op, im, sync) =>
            this.ordersService.resolveStockDecision(m, op, im, sync),
          buildCapture: async (order) => {
            // Mirrors fireOfflinePurchase field precedence exactly.
            let email = '';
            let phone = '';
            let firstName = '';
            let lastName = '';
            if (order.customer) {
              email = order.customer.email || '';
              firstName = order.customer.name || '';
              phone = order.customer.phone || '';
            }
            if (!phone) phone = order.guestPhone || '';
            if (!firstName) firstName = order.guestName || '';
            return {
              eventId: `purchase_${order.id}`,
              eventType: 'Purchase',
              orderId: order.displayId || order.id,
              ctxId: order.trackingSessionId || undefined,
              eventTime: Math.floor(
                new Date(order.createdAt).getTime() / 1000,
              ),
              actionSource: resolveActionSource({
                sourcePlatform: overrides?.sourcePlatform || 'PHONE',
                sourceType: overrides?.sourceType || 'CALL',
                salesChannel: overrides?.salesChannel || 'OFFLINE',
              } as never),
              payload: {
                triggerMode: 'offline',
                value: order.total,
                currency: (configSnapshot as any).currency || 'BDT',
                content_ids: order.items.map(
                  (i) => i.productId || i.comboId || '',
                ),
                content_type: 'product',
                contents: order.items.map((i) => ({
                  id: i.productId || i.comboId || '',
                  quantity: i.quantity,
                  item_price: Number(i.price),
                })),
                num_items: order.items.reduce(
                  (sum, i) => sum + (i.quantity || 0),
                  0,
                ),
                customerId: resolvedCustomerId ?? undefined,
                orderId: order.id,
                customer: {
                  email: email || undefined,
                  phone: phone || undefined,
                  firstName: firstName || undefined,
                  lastName: lastName || undefined,
                  country: 'BD',
                },
              } as never,
              configSnapshot,
            };
          },
          onCaptureError: (err) => {
            this.logger.error('Failed to fire offline purchase:', err);
          },
        },
      );
      fullOrder = await this.prisma.order.findFirst({
        where: { id: orderId },
        include: {
          customer: true,
          status: true,
          items: {
            include: {
              product: {
                select: {
                  id: true,
                  name: true,
                  category: { select: { name: true } },
                },
              },
              combo: { select: { id: true, name: true } },
            },
          },
        },
      });
    } else {
    await this.prisma.$transaction(async (tx) => {
      // Chunk 1, Piece A: initial timeline built once so the recognition
      // columns stamp from the exact same entries. initialStatus is the
      // tenant's isInitial status (Pending in practice); the patch is {}
      // for every non-Delivered initial status.
      const initialTimeline = [
        {
          status: initialStatus.name,
          timestamp: new Date().toISOString(),
          note: `Converted from lead ${lead.displayId || id} by ${userName}`,
          changedBy: userId,
        },
      ];
      const order = await tx.order.create({
        data: {
          displayId: displayId as string,
          customerId: resolvedCustomerId,
          statusId: initialStatus.id,
          subtotal,
          total,
          shippingCharge,
          discount: discountAmount,
          discountType,
          shippingAddress,
          // Canonical attribution for a converted lead. Acquisition stays NULL: a phone
          // or offline conversion is never inferred to be organic, because no
          // marketing evidence was established by taking the call.
          ...(await this.resolveCanonicalLead(overrides, userId)),
          billingAddress:
            typeof overrides?.billingAddress === 'object' && overrides.billingAddress
              ? overrides.billingAddress
              : {},
          customerNotes: overrides?.customerNotes ?? null,
          officeNotes: overrides?.officeNotes ?? null,
          guestName,
          guestPhone,
          // Order-time customer snapshot: preserve customer data at lead
          // conversion time for Purchase tracking events.
          customerEmail: lead.email || null,
          customerPhone: guestPhone || null,
          customerFirstName: guestName?.split(' ')[0] || null,
          customerLastName: guestName?.split(' ').slice(1).join(' ') || null,
          customerCity: (typeof shippingAddress === 'object' && shippingAddress ? shippingAddress.city || shippingAddress.district : null) || null,
          customerState: (typeof shippingAddress === 'object' && shippingAddress ? shippingAddress.state || shippingAddress.division : null) || null,
          customerZip: (typeof shippingAddress === 'object' && shippingAddress ? shippingAddress.zip || shippingAddress.zipCode : null) || null,
          customerCountry: (typeof shippingAddress === 'object' && shippingAddress ? shippingAddress.country : null) || 'BD',
          items: {
            create: items.map((i: any) => ({
              productId: i.productId,
              comboId: i.comboId,
              variantId: i.variantId,
              quantity: i.quantity || 1,
              price: i.price || 0,
            })),
          },
          salesChannel: (overrides?.salesChannel || 'OFFLINE') as any,
          sourcePlatform: overrides?.sourcePlatform || 'PHONE',
          sourceType: overrides?.sourceType || 'CALL',
          sourceEntity: overrides?.sourceEntity || null,
          // P8 §9.1 dual-write (BR-18): canonical dimensions beside the
          // legacy columns, same row, same transaction. Lead conversion
          // defaults (OFFLINE/PHONE/CALL) resolve OFFLINE with no marketing
          // platform — a phone call is an order origin, never marketing.
          ...(() => {
            const resolved = resolveChannels({
              salesChannel: overrides?.salesChannel || 'OFFLINE',
              source: null,
              sourcePlatform: overrides?.sourcePlatform || 'PHONE',
              sourceType: overrides?.sourceType || 'CALL',
              sourceEntity: overrides?.sourceEntity || null,
            });
            return {
              salesChannelType: resolved.salesChannelType,
              showroomId: null,
              marketingChannel: resolved.marketingChannel,
            };
          })(),
          trackingSessionId: lead.ctxId ?? undefined,
          // Frozen landing signals (see orders/order-attribution-snapshot.ts).
          // No IP/UA here: the conversion request comes from a staff browser, and
          // recording that as the customer's context would be a lie.
          attribution: (attributionSnapshot as any) ?? undefined,
          paymentOptionType:
            overrides?.paymentMode === 'cod'
              ? 'CASH_ON_DELIVERY'
              : overrides?.paymentMode === 'partial'
                ? 'PARTIAL_PAYMENT'
                : overrides?.paymentMode === 'full'
                  ? 'FULL_PAYMENT'
                  : undefined,
          partialAmount:
            overrides?.paymentMode === 'partial'
              ? (overrides.partialAmount ?? null)
              : undefined,
          timeline: initialTimeline as any,
          ...recognitionPatchFromTimeline(initialTimeline),
        },
        include: {
          items: {
            select: {
              id: true,
              productId: true,
              variantId: true,
              comboId: true,
              quantity: true,
            },
          },
        },
      });

      // Stock treatment identical to order create. Conversion previously
      // reserved NOTHING in either layer — the converted order sat at the
      // initial status with its stock unheld, so the first stock check was
      // a later confirm, which could fail against stock sold in the
      // meantime (or silently pass for layers confirm doesn't cover).
      // Now, inside this same transaction: managed availability pre-check
      // per line, then the shared per-line reserve (managed + physical
      // allocation + line flags) via OrdersService — any shortage rolls
      // the whole conversion back, exactly like a failed order create.
      // Combo parent lines are skipped: conversion creates no component
      // snapshots for them (a pre-existing conversion gap — order create
      // builds the snapshots conversion would need), so there is no
      // component stock record to reserve against.
      for (const createdItem of order.items ?? []) {
        if (!createdItem.productId) continue;
        const lineProductId: string = createdItem.productId;
        await this.assertConvertedLineAvailability(tx, {
          productId: lineProductId,
          variantId: createdItem.variantId,
          quantity: createdItem.quantity,
        });
        await this.ordersService.applyStockForLine(
          'reserve',
          createdItem.productId,
          createdItem.variantId,
          createdItem.quantity,
          displayId as string,
          tx,
          { orderId: order.id, orderItemId: createdItem.id },
        );
      }

      // Customer-owned side effects of the order, inside the same transaction —
      // identical to the storefront order path (see orders.service.ts create()).
      if (resolvedCustomerId) {
        // Latest-order telemetry. The max-semantics live in the WHERE clause so
        // Postgres evaluates them atomically; an older order committing late can
        // never clobber a newer order's telemetry. No IP here on purpose: the
        // conversion request comes from a staff browser, so recording it as the
        // customer's IP would be a lie.
        await tx.customerProfile.updateMany({
          where: {
            id: resolvedCustomerId,
            OR: [{ lastOrderAt: null }, { lastOrderAt: { lt: order.createdAt } }],
          },
          data: { lastOrderAt: order.createdAt, lastOrderIp: null },
        });

        // Enrich the customer's reusable address book. Never destructive, and it
        // never touches the order's own snapshots.
        await this.customerAddressService.syncFromOrder(tx, {
          customerProfileId: resolvedCustomerId,
          shippingAddress,
          billingAddress:
            typeof overrides?.billingAddress === 'object' && overrides.billingAddress
              ? overrides.billingAddress
              : {},
          orderId: order.id,
        });
      }

      if (pm) {
        // Staff conversion is a staff payment write path (same contract as
        // orders/payments staff writes): a stored/legacy payment method must
        // resolve to a CONFIGURED gateway — an unknown code is a clear 400 and
        // the legacy string is never stored verbatim (CASH_ON_DELIVERY → cash)
        // — and the gateway's mapped settlement account is stamped. Both run
        // inside this transaction so a failure rolls back the whole conversion.
        const gatewayCode = await resolveConfiguredGatewayCode(
          tx as any,
          String(pm),
        );
        if (!gatewayCode) {
          throw new BadRequestException(
            `Unknown payment gateway "${pm}". Configure it in Settings → Payment Gateways.`,
          );
        }
        const gateway = await findConfiguredGateway(tx as any, gatewayCode);
        const accountId = await resolvePaymentAccountId(tx as any, {
          accountId: overrides?.accountId,
          gatewayAccountId: gateway?.accountId,
        });
        const paymentAmount =
          overrides?.paymentMode === 'partial' && overrides?.partialAmount
            ? overrides.partialAmount
            : total;
        // SECURITY (2026-10-25, F25): a converted lead's payment is NEVER
        // system-PAID — not even for bkash_pgw. Conversion records that a
        // payment was CLAIMED, not that money arrived; the old code minted
        // a PAID row with verifiedBy 'system' and no proof, which fed due
        // math, journaling and COD alerts as if cash were in hand. The row
        // is PENDING until a human verifies it through the normal flow.
        await tx.payment.create({
          data: {
            orderId: order.id,
            gatewayCode,
            accountId,
            amount: paymentAmount,
            status: PaymentStatus.PENDING,
            verifiedBy: null,
            verifiedAt: null,
          },
        });
      }

      await tx.checkoutLead.update({
        where: { id },
        data: {
          status: 'CONVERTED',
          convertedAt: new Date(),
          convertedById: userId,
          convertedOrderId: order.id,
        },
      });

      // DECISION #1 (customer-level): this customer now has an order (manual
      // recovery). Their OTHER pending leads also close so no Active Order +
      // Active Pending Lead coexist — but as SUPERSEDED, NOT CONVERTED (only the
      // lead actually recovered manually is a conversion; conversion metrics stay
      // manual-only). DECISION #2: the phone fallback is time-bounded
      // (configurable window, default 7 days).
      if (guestPhone || lead.ctxId) {
        const windowSetting = await tx.systemSetting.findFirst({
          where: { key: 'checkout_lead_supersede_phone_window_days' },
        });
        const phoneWindowDays = Number(windowSetting?.value || 7);
        const phoneCutoff = new Date(
          Date.now() - Math.max(0, phoneWindowDays) * 86400000,
        );
        await tx.checkoutLead.updateMany({
          where: {
            status: 'PENDING',
            id: { not: id },
            OR: [
              ...(lead.ctxId ? [{ ctxId: lead.ctxId }] : []),
              ...(guestPhone
                ? [
                    {
                      phone: guestPhone,
                      lastSeenAt: { gte: phoneCutoff },
                    },
                  ]
                : []),
            ],
          },
          data: { status: 'SUPERSEDED' },
        });
      }

      fullOrder = await tx.order.findFirst({
        where: { id: order.id },
        include: {
          customer: true,
          status: true,
          items: {
            include: {
              product: {
                select: {
                  id: true,
                  name: true,
                  category: { select: { name: true } },
                },
              },
              combo: { select: { id: true, name: true } },
            },
          },
        },
      });

      // Capture the offline Purchase snapshot inside the same transaction as
      // the order creation. fireOfflinePurchase swallows errors so a capture
      // failure never rolls back the conversion.
      if (fullOrder) {
        await this.fireOfflinePurchase(fullOrder, tx);
      }
    });
    }

    // Phase 2: a conversion can record a receipt (the PGW branch settles PAID
    // immediately). Post each paid row's journal — idempotent, and a
    // COD-classified order posts nothing here because the courier settlement
    // owns that leg.
    if (fullOrder && this.paymentJournal) {
      const payments = drizzleConvert
        ? await drizzleConvert.repository.paymentsForJournal(
            drizzleConvert.tenantId,
            fullOrder.id,
          )
        : await this.prisma.payment.findMany({
            where: { orderId: fullOrder.id },
            select: { id: true, status: true },
          });
      for (const payment of payments) {
        if (payment.status === PaymentStatus.PAID) {
          await this.paymentJournal.tryPostOrderPayment(payment.id);
        }
      }
    }

    return fullOrder;
  }

  private async fireOfflinePurchase(
    order: any,
    tx?: Prisma.TransactionClient,
  ) {
    try {
      let email = '';
      let phone = '';
      let firstName = '';
      let lastName = '';

      if (order.customer) {
        email = order.customer.email || '';
        firstName = order.customer.name || '';
        lastName = '';
        phone = order.customer.phone || '';
      }
      if (!phone) phone = order.guestPhone || '';
      if (!firstName) firstName = order.guestName || '';

      const itemsList = (order.items as any[]) || [];
      const totalValue = Number(order.total || 0);
      const firstItem = itemsList[0];
      const contentName = firstItem
        ? firstItem.product?.name || firstItem.combo?.name || undefined
        : undefined;
      const contentCategory = firstItem?.product?.category?.name || undefined;

      const configSnapshot = await this.trackingSettings.buildConfigSnapshot();

      // Same eventId pattern as the main purchase flow so Meta dedups
      // if firePurchaseValidated fires later for the same order
      await this.trackingCapture.capture(
        {
          eventId: `purchase_${order.id}`,
          eventType: 'Purchase',
          orderId: order.displayId || order.id,
          ctxId: order.trackingSessionId || undefined,
          eventTime: Math.floor(
            new Date(order.createdAt).getTime() / 1000,
          ),
          actionSource: resolveActionSource(order),
          payload: {
            triggerMode: 'offline',
            value: totalValue,
            currency: (configSnapshot as any).currency || 'BDT',
            content_ids: itemsList
              .map((i: any) => i.productId || i.comboId || '')
              .filter(Boolean),
            content_type: 'product',
            content_name: contentName,
            content_category: contentCategory,
            contents: itemsList.map((i: any) => ({
              id: i.productId || i.comboId || '',
              quantity: i.quantity,
              item_price: Number(i.price),
            })),
            num_items: itemsList.reduce(
              (s: number, i: any) => s + (i.quantity || 0),
              0,
            ),
            customerId: order.customerId ?? undefined,
            orderId: order.id,
            customer: {
              email: email || undefined,
              phone: phone || undefined,
              firstName: firstName || undefined,
              lastName: lastName || undefined,
              country: 'BD',
            },
          },
          configSnapshot,
        },
        tx,
      );
    } catch (err) {
      this.logger.error('Failed to fire offline purchase:', err);
    }
  }

  async assign(id: string, assignedToId: string | null, userId: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.assign(
        drizzle.tenantId,
        id,
        assignedToId,
        userId,
      );
    }
    const lead = await this.findOnePrisma(id);
    return this.prisma.checkoutLead.update({
      where: { id },
      data: {
        assignedToId,
        assignedById: userId,
        assignedAt: new Date(),
      },
    });
  }

  async bulkAssign(ids: string[], assignedToId: string | null, userId: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      const count = await drizzle.repository.bulkAssign(
        drizzle.tenantId,
        ids,
        assignedToId,
        userId,
      );
      return { message: `${count} leads assigned` };
    }
    const { count } = await this.prisma.checkoutLead.updateMany({
      where: { id: { in: ids } },
      data: {
        assignedToId,
        assignedById: userId,
        assignedAt: new Date(),
      },
    });
    return { message: `${count} leads assigned` };
  }

  async bulkStatus(ids: string[], status: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      const count = await drizzle.repository.bulkStatus(
        drizzle.tenantId,
        ids,
        status,
      );
      return { message: `${count} leads updated to ${status}` };
    }
    const { count } = await this.prisma.checkoutLead.updateMany({
      where: { id: { in: ids }, status: { not: 'CONVERTED' } },
      data: { status },
    });
    return { message: `${count} leads updated to ${status}` };
  }

  async getSummary() {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.getSummary(drizzle.tenantId);
    }
    const [pending, converted, superseded, dismissed, deleted] =
      await Promise.all([
        this.prisma.checkoutLead.count({
          where: { status: LEAD_STATUS.PENDING },
        }),
        this.prisma.checkoutLead.count({
          where: { status: LEAD_STATUS.CONVERTED },
        }),
        this.prisma.checkoutLead.count({
          where: { status: LEAD_STATUS.SUPERSEDED },
        }),
        this.prisma.checkoutLead.count({
          where: { status: LEAD_STATUS.NOT_CONVERTED },
        }),
        this.prisma.checkoutLead.count({
          where: { status: LEAD_STATUS.DELETED },
        }),
      ]);
    return {
      pending,
      converted,
      superseded,
      // "Dismissed / Expired" — no follow-up (reported separately from converted).
      dismissed,
      notConverted: dismissed, // backward-compatible alias
      deleted,
      total:
        pending + converted + superseded + dismissed + deleted,
    };
  }

  private async leadDisplayId(): Promise<string> {
    const { year, month, day } = dhakaDateParts();
    const yy = String(year).slice(2);
    const mm = String(month).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    const dateStr = `${yy}${mm}${dd}`;
    const prefix = `LEAD-${dateStr}`;

    return this.prisma.$transaction(async (tx) => {
      const counter = await tx.orderCounter.upsert({
        // LEAD-YYMMDD is already a namespaced date key (never the shared
        // order row); family 'ORD' is the default — the compound PK
        // (date, family) requires the full key in `where`.
        where: { tenantId_date_family: tenantCompound({   date: `LEAD-${dateStr}`, family: 'ORD'   }) },
        create: { date: `LEAD-${dateStr}`, family: 'ORD', seq: 1 },
        update: { seq: { increment: 1 } },
      });
      return `${prefix}-${String(counter.seq).padStart(4, '0')}`;
    });
  }

  private async generateOrderDisplayId(): Promise<string> {
    const { year, month, day } = dhakaDateParts();
    const yy = String(year).slice(2);
    const mm = String(month).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    const dateStr = `${yy}${mm}${dd}`;
    const prefix = `ORD-${dateStr}`;

    return this.prisma.$transaction(async (tx) => {
      const counter = await tx.orderCounter.upsert({
        where: { tenantId_date_family: tenantCompound({   date: dateStr, family: 'ORD'   }) },
        create: { date: dateStr, family: 'ORD', seq: 1 },
        update: { seq: { increment: 1 } },
      });
      return `${prefix}-${String(counter.seq).padStart(4, '0')}`;
    });
  }
}
