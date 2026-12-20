import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectPlatformDatabase, PlatformDatabaseService } from '../database';
import {
  addOnById,
  attachedTenantRows,
  listAddOns,
  subscriptionAddOnRows,
  subscriptionIdForTenant,
  tenantExists,
} from './add-ons.drizzle';
import { PricingReads, type PricingActor } from './pricing-reads';
import { PRICING_WRITE_PURPOSE, addOnBySlug, insertAddOn, runPricingWrite, updateAddOn } from './pricing.writes.drizzle';
import { PRICING_MONEY_PURPOSE, addOnAttachFullGuard, addOnAttachGuard, attachTenantGuard, claimSubscriptionAddOn, confirmSubscriptionAddOn, mintInvoiceRow, proratedFeeText, detachSubscriptionAddOn, convertExistingAddOnRow, convertFeatureAttachRow, convertFeatureRowFlipRow, convertFeatureScanRow, runPricingMoney, runPricingMoneyOperatorRead, subscriptionAddOnByKey, subscriptionAddOnPricingByKey, subscriptionGuard, tenantSlugGuard, updateSubscriptionAddOnPricing } from './pricing.money.drizzle';
import {
  effectiveAddOnPricing,
  effectiveView,
  normalizeAddOnPricingPatch,
  overrideView,
  type AddOnPricingOverride,
  type CatalogAddOnPricing,
  type StoredInterval,
} from './add-on-pricing-override';
import { AuditService } from '../common/audit.service';
import { TenantRefreshService } from '../common/tenant-refresh.service';
import { wholeDaysBetween } from '../billing/billing-dates';
import { InvoiceService } from '../billing/invoice.service';
import { assertKnownFeatureKeys } from '../features/feature-keys';
import { assertAttachDependencies } from '../features/feature-dependencies';
import { unlockFeaturesOf } from '../features/effective-features';
import { assertValidLimits } from '../usage/usage.limits';

import { PlansService } from '../plans/plans.service';
import { parsePricingDocument } from './pricing-document';

import {
  AttachAddOnDto,
  ConvertFeatureDto,
  CreateAddOnDto,
  DetachAddOnDto,
  UpdateAddOnDto,
  UpdateTenantAddOnPricingDto,
} from './dto/add-on.dto';

/**
 * Add-ons (design §10). AddOn + SubscriptionAddOn existed but had no
 * billing or lifecycle: nothing invoiced an add-on and nothing
 * attached/detached one outside raw DB access. New: admin CRUD,
 * attach/detach with proration, renewal inclusion, public visibility,
 * and the feature→add-on conversion flow (§10.3).
 *
 * Add-on prices live on the AddOn row (no versioning in v1 — a price
 * change applies to all attached tenants at their next renewal; the
 * console warns the operator and shows the affected count first).
 */
@Injectable()
export class AddOnsService {
  private readonly logger = new Logger(AddOnsService.name);

  constructor(
    
    private readonly audit: AuditService,
    private readonly invoices: InvoiceService,
    private readonly refresh: TenantRefreshService,
    private readonly plans: PlansService,
    // P2-D dual-path (pricing.reads; flag OFF = Prisma
    // byte-identical). Optional for direct-construction specs; Nest
    // injects once the coordinator wires the database/flags modules
    // (leads stance). Money writes + guard reads stay Prisma-pinned.
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    
  ) {
    this.reads = new PricingReads(platformDb);
  }

  

  

  private readonly reads: PricingReads;

  // ── Admin CRUD ───────────────────────────────────────────────────────

  async list(includeInactive = false, actor?: PricingActor) {
    const addOns = await this.reads.read(actor, (tx) =>
      listAddOns(tx, includeInactive),
    );
    return addOns.map((addOn) => ({
      ...addOn,
      price: Number(addOn.price),
      attachedCount: addOn._count.subscriptions,
    }));
  }

  async create(dto: CreateAddOnDto, actorId?: string, actor?: PricingActor) {
    

    // Gap 11 (same as plans): add-on features must be catalogue keys
    // (or the '*' wildcard), never arbitrary strings. Limit grants
    // must be known keys, non-negative. Dependency closure is NOT
    // required inside the add-on definition — enforced at attach.
    const validate = () => {
      assertKnownFeatureKeys(dto.features);
      assertValidLimits(dto.limits);
      return dto.metering
        ? parsePricingDocument({ metering: dto.metering }).metering
        : undefined;
    };
    // pricing.writes: slug guard + insert + audit in one tx (D1).
    const addOn = await runPricingWrite(
      { platformDb: this.platformDb,  },
      PRICING_WRITE_PURPOSE,
      actor,
      (created) => ({
        action: 'addon.create',
        entity: 'AddOn',
        entityId: created.id,
        after: { slug: created.slug, name: created.name, price: dto.price },
      }),
      async (tx) => {
        const existing = await addOnBySlug(tx, dto.slug);
        if (existing) {
          throw new ConflictException('Add-on slug already exists');
        }
        const metering = validate();
        return insertAddOn(tx, {
          slug: dto.slug,
          name: dto.name,
          description: dto.description ?? null,
          price: dto.price,
          currency: dto.currency ?? 'BDT',
          interval: dto.interval ?? 'MONTHLY',
          intervalDays:
            dto.interval === 'CUSTOM' ? (dto.intervalDays ?? 30) : null,
          features: dto.features ?? [],
          limits: dto.limits ?? {},
          isPublic: dto.isPublic ?? true,
          sortOrder: dto.sortOrder ?? 0,
          metering: metering ?? null,
        });
      },
    );
    return { ...addOn, price: Number(addOn.price) };
  }

  async update(id: string, dto: UpdateAddOnDto, actorId?: string, actor?: PricingActor) {
    const data: Record<string, unknown> = {};
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.description !== undefined) data.description = dto.description;
    if (dto.price !== undefined) data.price = dto.price;
    if (dto.currency !== undefined) data.currency = dto.currency;
    if (dto.interval !== undefined) data.interval = dto.interval;
    if (dto.intervalDays !== undefined) data.intervalDays = dto.intervalDays;
    if (dto.features !== undefined) data.features = dto.features;
    if (dto.limits !== undefined) data.limits = dto.limits;
    if (dto.isPublic !== undefined) data.isPublic = dto.isPublic;
    if (dto.isActive !== undefined) data.isActive = dto.isActive;
    if (dto.sortOrder !== undefined) data.sortOrder = dto.sortOrder;
    if (dto.metering !== undefined) {
      data.metering = dto.metering
        ? parsePricingDocument({ metering: dto.metering }).metering
        : null;
    }
    // pricing.writes: before-read + whitelist UPDATE + audit, one tx.
    const updated = await runPricingWrite(
      { platformDb: this.platformDb,  },
      PRICING_WRITE_PURPOSE,
      actor,
      ({ before }) => ({
        action: 'addon.update',
        entity: 'AddOn',
        entityId: id,
        before: { price: String(before.price), isActive: before.isActive },
        after: data,
      }),
      async (tx) => {
        const before = await addOnById(tx, id);
        if (!before) throw new NotFoundException('Add-on not found');
        assertKnownFeatureKeys(dto.features);
        assertValidLimits(dto.limits);
        const row = await updateAddOn(tx, id, data as any);
        if (!row) throw new NotFoundException('Add-on not found');
        return { before, row };
      },
    ).then(({ row }) => row);
    return { ...updated, price: Number(updated.price) };
  }

  async archive(id: string, actorId?: string, actor?: PricingActor) {
    return runPricingWrite(
      { platformDb: this.platformDb,  },
      PRICING_WRITE_PURPOSE,
      actor,
      ({ before }) => ({
        action: 'addon.archive',
        entity: 'AddOn',
        entityId: id,
        before: { isActive: before.isActive },
        after: { isActive: false },
      }),
      async (tx) => {
        const before = await addOnById(tx, id);
        if (!before) throw new NotFoundException('Add-on not found');
        const row = await updateAddOn(tx, id, { isActive: false });
        if (!row) throw new NotFoundException('Add-on not found');
        return { before, row };
      },
    ).then(({ row }) => row);
  }

  /** Tenants currently attached — shown before a price change (§10.2). */
  async attachedTenants(id: string, actor?: PricingActor) {
    const now = new Date();
    const { addOn, rows } = await this.reads.read(actor, async (tx) => {
      const addOn = await addOnById(tx, id);
      const rows = addOn ? await attachedTenantRows(tx, id, now) : [];
      return { addOn, rows };
    });
    if (!addOn) throw new NotFoundException('Add-on not found');
    return {
      addOnId: id,
      count: rows.length,
      tenants: rows.map((row) => row.subscription.tenant),
    };
  }

  // ── Attach / detach ──────────────────────────────────────────────────

  async listAttached(tenantId: string, actor?: PricingActor) {
    const { tenant, subscription, rows } = await this.reads.read(
      actor,
      async (tx) => {
        const tenant = await tenantExists(tx, tenantId);
        const subscription = tenant
          ? await subscriptionIdForTenant(tx, tenantId)
          : null;
        const rows = subscription
          ? await subscriptionAddOnRows(tx, subscription.id)
          : [];
        return { tenant, subscription, rows };
      },
    );
    if (!tenant) throw new NotFoundException('Tenant not found');
    if (!subscription) return [];
    const now = new Date();
    return rows.map((row) => this.shapeAttached(row, now));
  }

  /**
   * Shared listAttached shaping (both read paths). Keeps the
   * catalog `addOn` untouched for existing consumers and adds
   * `pricingOverride` (nulls = catalog) + `effectivePricing`
   * (what renewal will actually charge, DAILY/WEEKLY surfaced).
   */
  private shapeAttached(
    row: {
      startedAt: Date;
      endedAt: Date | null;
      priceOverride: unknown;
      intervalOverride: string | null;
      intervalDaysOverride: number | null;
      meteringOverride: unknown;
      addOn: {
        price: unknown;
        interval: string;
        intervalDays: number | null;
        metering: unknown;
      };
    },
    now: Date,
  ) {
    const active =
      row.startedAt <= now && (row.endedAt === null || row.endedAt > now);
    // A next-period attach is a real row whose start is in the future.
    // The list must say so (scheduled, starts <date>) so the operator
    // never reads it as active — and detach works for it (cancel).
    const state: 'ACTIVE' | 'SCHEDULED' | 'ENDED' = active
      ? 'ACTIVE'
      : row.startedAt > now && row.endedAt === null
        ? 'SCHEDULED'
        : 'ENDED';
    const override = this.overrideOf(row);
    const effective = effectiveAddOnPricing(
      this.catalogOf(row.addOn),
      override,
    );
    return {
      ...row,
      priceOverride: override.priceOverride,
      addOn: { ...row.addOn, price: Number(row.addOn.price) },
      pricingOverride: overrideView(override),
      effectivePricing: effectiveView(effective),
      active,
      state,
    };
  }

  private overrideOf(row: {
    priceOverride: unknown;
    intervalOverride: string | null;
    intervalDaysOverride: number | null;
    meteringOverride: unknown;
  }): AddOnPricingOverride {
    return {
      priceOverride:
        row.priceOverride === null || row.priceOverride === undefined
          ? null
          : Number(row.priceOverride),
      intervalOverride:
        (row.intervalOverride as StoredInterval | null) ?? null,
      intervalDaysOverride: row.intervalDaysOverride ?? null,
      meteringOverride: row.meteringOverride ?? null,
    };
  }

  private catalogOf(addOn: {
    price: unknown;
    interval: string;
    intervalDays: number | null;
    metering: unknown;
  }): CatalogAddOnPricing {
    return {
      price: Number(addOn.price),
      interval: addOn.interval as StoredInterval,
      intervalDays: addOn.intervalDays,
      metering: addOn.metering ?? null,
    };
  }

  private pricingOverrideResult(
    tenantId: string,
    addOnId: string,
    rowId: string,
    catalog: CatalogAddOnPricing,
    override: AddOnPricingOverride,
  ) {
    const effective = effectiveAddOnPricing(catalog, override);
    return {
      id: rowId,
      tenantId,
      addOnId,
      catalog: {
        price: catalog.price,
        interval: catalog.interval,
        intervalDays: catalog.intervalDays,
        metering: catalog.metering,
      },
      pricingOverride: overrideView(override),
      effectivePricing: effectiveView(effective),
    };
  }

  /**
   * Per-tenant pricing override PATCH: set/clear price, interval
   * (DAILY/WEEKLY/MONTHLY/YEARLY/CUSTOM+days) and metering for one
   * tenant's attached (or scheduled) add-on. Takes effect at the
   * next resolveForSubscription — renewal, trial expiry, ceiling,
   * preview — never retroactively and with no immediate invoice
   * or proration (the current period was already billed at the
   * old rate; that is stated in the console confirm copy).
   * Dual-path like confirm(): pricing.money SQL tx with in-tx
   * audit when the closure is ON, Prisma + audit.record when OFF.
   */
  async updateTenantPricing(
    tenantId: string,
    addOnId: string,
    dto: UpdateTenantAddOnPricingDto,
    actorId?: string,
    actor?: PricingActor,
  ) {
    const assertAttached = (row: {
      startedAt: Date;
      endedAt: Date | null;
    }) => {
      const now = new Date();
      const attachedOrScheduled =
        row.endedAt === null || row.endedAt > now;
      if (!attachedOrScheduled) {
        throw new NotFoundException('This add-on is not attached');
      }
    };
    return runPricingMoney(
      { platformDb: this.platformDb,  },
      PRICING_MONEY_PURPOSE,
      actor,
      ({ row, before, after }) => ({
        tenantId,
        action: 'tenant.addon.pricing-override',
        entity: 'SubscriptionAddOn',
        entityId: row.id,
        before,
        after,
      }),
      async (tx) => {
        const tenant = await tenantSlugGuard(tx, tenantId);
        if (!tenant) throw new NotFoundException('Tenant not found');
        const subscription = await subscriptionGuard(tx, tenantId);
        if (!subscription) {
          throw new BadRequestException(
            'This tenant has no subscription',
          );
        }
        const found = await subscriptionAddOnPricingByKey(
          tx,
          subscription.id,
          addOnId,
        );
        if (!found) {
          throw new NotFoundException('This add-on is not attached');
        }
        assertAttached(found.row);
        const before = overrideView(this.overrideOf(found.row));
        const patch = normalizeAddOnPricingPatch(
          dto,
          this.overrideOf(found.row),
        );
        const row = await updateSubscriptionAddOnPricing(
          tx,
          found.row.id,
          patch,
          new Date(),
        );
        if (!row) {
          throw new NotFoundException('This add-on is not attached');
        }
        const catalog = this.catalogOf(found.catalog);
        return {
          row,
          before,
          after: overrideView(this.overrideOf(row)),
          result: this.pricingOverrideResult(
            tenantId,
            addOnId,
            row.id,
            catalog,
            this.overrideOf(row),
          ),
        };
      },
    ).then(({ result }) => result);
  }

  /**
   * Attach with effectiveAt immediate | next_period (same semantics as
   * plan change). Immediate attaches + prorates the add-on fee into a
   * one-line invoice for the rest of the period. Next-period attach
   * records the row with startedAt = next period start; the renewal job
   * picks up rows whose startedAt has been reached.
   *
   * The proration invoice is kind MANUAL with NO subscriptionId: paying
   * it must not extend the subscription (a prorated add-on fee is not a
   * renewal), and approveProof extends any paid invoice that carries a
   * subscriptionId.
   */
  async attach(
    tenantId: string,
    addOnId: string,
    dto: AttachAddOnDto,
    actorId?: string,
    actor?: PricingActor,
  ) {
    // pricing.money P8-C: IMMEDIATE branch whole-op — claim +
    // exact prorated invoice mint (open-credit/settle) in ONE
    // tx; a mint failure rolls the claim back with it (the
    // Prisma claim/rollback-claim pair collapses into tx
    // rollback). Refresh push stays post-commit.
    if ((dto.effectiveAt !== 'next_period')) {
      const result = await runPricingMoney(
        { platformDb: this.platformDb,  },
        PRICING_MONEY_PURPOSE,
        actor,
        ({ row, invoice }) => ({
          tenantId,
          action: 'tenant.addon.attach',
          entity: 'SubscriptionAddOn',
          entityId: row.id,
          after: { addOnId, invoiceId: invoice?.id ?? null },
        }),
        async (tx) => {
          const tenant = await attachTenantGuard(tx, tenantId);
          if (!tenant) throw new NotFoundException('Tenant not found');
          const addOn = await addOnAttachFullGuard(tx, addOnId);
          if (!addOn) throw new NotFoundException('Add-on not found');
          if (!addOn.isActive) {
            throw new BadRequestException('This add-on is archived');
          }
          const subscription = await subscriptionGuard(tx, tenantId);
          if (!subscription) {
            throw new BadRequestException(
              'This tenant has no subscription',
            );
          }
          const existing = await subscriptionAddOnByKey(
            tx,
            subscription.id,
            addOnId,
          );
          const now = new Date();
          const isLiveCommitment =
            existing &&
            (existing.endedAt === null ||
              (existing.endedAt > now &&
                existing.startedAt < existing.endedAt));
          if (isLiveCommitment) {
            throw new ConflictException('This add-on is already attached');
          }
          const heldFeatures: string[] = [
            ...tenant.planFeatures,
            ...unlockFeaturesOf(tenant.unlockPurchases),
          ];
          for (const row of subscription.addOns) {
            if (row.addOnId === addOnId) continue;
            const live =
              row.startedAt <= now &&
              (row.endedAt === null || row.endedAt > now);
            if (live) heldFeatures.push(...row.features);
          }
          assertAttachDependencies(addOn.features, heldFeatures);
          const row = await claimSubscriptionAddOn(
            tx,
            existing,
            subscription.id,
            addOnId,
            now,
            now,
          );
          if (!row) {
            throw new ConflictException('This add-on is already attached');
          }
          let invoice: { id: string; number: string } | null = null;
          let noInvoiceReason:
            | 'trial'
            | 'zero_price'
            | 'no_remaining_period'
            | undefined;
          const pricePositive = Number(addOn.priceText) > 0;
          const oneTime = addOn.interval === 'ONE_TIME';
          if (
            pricePositive &&
            subscription.status !== 'TRIAL' &&
            (oneTime || subscription.currentPeriodEnd > now)
          ) {
            const totalDays = Math.max(
              1,
              wholeDaysBetween(
                subscription.currentPeriodStart,
                subscription.currentPeriodEnd,
              ),
            );
            const remainingDays = wholeDaysBetween(
              now,
              subscription.currentPeriodEnd,
            );
            const ownPeriodDays =
              addOn.interval === 'YEARLY'
                ? 365
                : addOn.interval === 'CUSTOM'
                  ? Math.max(1, addOn.intervalDays ?? 30)
                  : totalDays;
            const proratedText = oneTime
              ? proratedFeeText(addOn.priceText, 1, 1)
              : proratedFeeText(
                  addOn.priceText,
                  remainingDays,
                  ownPeriodDays,
                );
            if (Number(proratedText) > 0) {
              const minted = await mintInvoiceRow(tx, {
                tenantId,
                lines: [
                  {
                    description: oneTime
                      ? `${addOn.name} add-on — one-time`
                      : `${addOn.name} add-on — prorated (${remainingDays} of ${totalDays} days remaining)`,
                    quantity: 1,
                    unitPriceText: proratedText,
                  },
                ],
                kind: oneTime ? 'ONE_TIME' : 'MANUAL',
                metadata: { addOnId, attachProration: !oneTime, oneTime },
                notes: `Add-on ${addOn.name} attached mid-period`,
                now,
              });
              invoice = { id: minted.id, number: minted.number };
            }
          } else if (!pricePositive) {
            noInvoiceReason = 'zero_price';
          } else if (subscription.status === 'TRIAL') {
            noInvoiceReason = 'trial';
          } else {
            noInvoiceReason = 'no_remaining_period';
          }
          return { row, invoice, noInvoiceReason, slug: tenant.slug };
        },
      );
      const pushed = await this.refresh.pushRefresh(result.slug);
      if (!pushed.ok) {
        this.logger.warn(
          `Entitlement refresh push failed for ${result.slug}: ${pushed.error}`,
        );
      }
      return {
        ...result.row,
        invoice: result.invoice,
        effectiveFrom: result.row.startedAt.toISOString(),
        effectiveAt: 'immediate' as const,
        ...(result.invoice ? {} : { noInvoiceReason: result.noInvoiceReason }),
      };
    }
    // pricing.money: NEXT_PERIOD branch (scheduled claim row,
    // no invoice).
    if ((dto.effectiveAt === 'next_period')) {
      return runPricingMoney(
        { platformDb: this.platformDb,  },
        PRICING_MONEY_PURPOSE,
        actor,
        ({ row, startedAt }) => ({
          tenantId,
          action: 'tenant.addon.attach.scheduled',
          entity: 'SubscriptionAddOn',
          entityId: row.id,
          after: { addOnId, effectiveAt: startedAt.toISOString() },
        }),
        async (tx) => {
          const tenant = await attachTenantGuard(tx, tenantId);
          if (!tenant) throw new NotFoundException('Tenant not found');
          const addOn = await addOnAttachGuard(tx, addOnId);
          if (!addOn) throw new NotFoundException('Add-on not found');
          if (!addOn.isActive) {
            throw new BadRequestException('This add-on is archived');
          }
          const subscription = await subscriptionGuard(tx, tenantId);
          if (!subscription) {
            throw new BadRequestException(
              'This tenant has no subscription',
            );
          }
          const existing = await subscriptionAddOnByKey(
            tx,
            subscription.id,
            addOnId,
          );
          const now = new Date();
          const isLiveCommitment =
            existing &&
            (existing.endedAt === null ||
              (existing.endedAt > now &&
                existing.startedAt < existing.endedAt));
          if (isLiveCommitment) {
            throw new ConflictException('This add-on is already attached');
          }
          const startedAt = subscription.currentPeriodEnd;
          const heldFeatures: string[] = [
            ...tenant.planFeatures,
            ...unlockFeaturesOf(tenant.unlockPurchases),
          ];
          for (const row of subscription.addOns) {
            if (row.addOnId === addOnId) continue;
            const live =
              row.startedAt <= startedAt &&
              (row.endedAt === null || row.endedAt > startedAt);
            if (live) heldFeatures.push(...row.features);
          }
          assertAttachDependencies(addOn.features, heldFeatures);
          const row = await claimSubscriptionAddOn(
            tx,
            existing,
            subscription.id,
            addOnId,
            startedAt,
            now,
          );
          if (!row) {
            throw new ConflictException('This add-on is already attached');
          }
          return { row, startedAt };
        },
      ).then(({ row, startedAt }) => ({
        ...row,
        invoice: null,
        effectiveFrom: startedAt.toISOString(),
        effectiveAt: 'next_period' as const,
        noInvoiceReason: 'next_period' as const,
      }));
    }
    throw new Error('unreachable: attach branches return above');
  }
  

  

  /**
   * Confirm a trial-granted add-on (trial-end design 2026-11-22): the
   * operator deliberately keeps it, so it becomes billable from the
   * next renewal (resolveForSubscription includes confirmed rows).
   * Only trial-granted, unconfirmed, active rows can be confirmed;
   * anything else is a 400 (an operator-attached row needs no
   * confirmation, and a dropped row is re-attached via attach()).
   * Idempotent-ish: confirming an already-confirmed row is a 400, not
   * a silent no-op — the console only offers the button when it applies.
   */
  async confirm(
    tenantId: string,
    addOnId: string,
    actorId?: string,
    actor?: PricingActor,
  ) {
    return runPricingMoney(
      { platformDb: this.platformDb,  },
      PRICING_MONEY_PURPOSE,
      actor,
      ({ row, now }) => ({
        tenantId,
        action: 'tenant.addon.confirm',
        entity: 'SubscriptionAddOn',
        entityId: row.id,
        after: { addOnId, confirmedAt: now.toISOString() },
      }),
      async (tx) => {
        const tenant = await tenantSlugGuard(tx, tenantId);
        if (!tenant) throw new NotFoundException('Tenant not found');
        const subscription = await subscriptionGuard(tx, tenantId);
        if (!subscription) {
          throw new BadRequestException(
            'This tenant has no subscription',
          );
        }
        const existing = await subscriptionAddOnByKey(
          tx,
          subscription.id,
          addOnId,
        );
        const now = new Date();
        const isActive =
          existing &&
          existing.startedAt <= now &&
          (existing.endedAt === null || existing.endedAt > now);
        if (!isActive || !existing) {
          throw new NotFoundException('This add-on is not attached');
        }
        if (!existing.trialGranted) {
          throw new BadRequestException(
            'This add-on was not granted by a trial and needs no confirmation',
          );
        }
        if (existing.confirmedAt) {
          throw new BadRequestException(
            'This add-on is already confirmed',
          );
        }
        const row = await confirmSubscriptionAddOn(tx, existing.id, now);
        if (!row) {
          throw new BadRequestException(
            'This add-on is already confirmed',
          );
        }
        return { row, now };
      },
    ).then(({ row }) => row);
  }

  /**
   * Detach: immediate ends billing at once (no refund of the current
   * period — stated in the console confirm); next-period sets endedAt =
   * period end and the renewal job skips it.
   *
   * A SCHEDULED row (next-period attach whose startedAt is still in the
   * future) is detachable too — cancelling a future attach must work.
   * It never became effective, so it is ended at its own start
   * (`endedAt = startedAt`, a zero-length window) instead of 404-ing
   * while the list keeps showing "Attached" (live bug 2026-12-04: the
   * old isActive gate required startedAt <= now).
   */
  async detach(
    tenantId: string,
    addOnId: string,
    dto: DetachAddOnDto,
    actorId?: string,
    actor?: PricingActor,
  ) {
    const result = await runPricingMoney(
      { platformDb: this.platformDb,  },
      PRICING_MONEY_PURPOSE,
      actor,
      ({ row, auditAfter, auditAction }) => ({
        tenantId,
        action: auditAction,
        entity: 'SubscriptionAddOn',
        entityId: row.id,
        after: auditAfter,
      }),
      async (tx) => {
        const tenant = await tenantSlugGuard(tx, tenantId);
        if (!tenant) throw new NotFoundException('Tenant not found');
        const subscription = await subscriptionGuard(tx, tenantId);
        if (!subscription) {
          throw new BadRequestException(
            'This tenant has no subscription',
          );
        }
        const existing = await subscriptionAddOnByKey(
          tx,
          subscription.id,
          addOnId,
        );
        const now = new Date();
        const alreadyEnded =
          !existing ||
          (existing.endedAt !== null && existing.endedAt <= now);
        if (alreadyEnded || !existing) {
          throw new NotFoundException('This add-on is not attached');
        }
        if (existing.startedAt > now) {
          const row = await detachSubscriptionAddOn(
            tx,
            existing,
            existing.startedAt,
          );
          if (!row) {
            throw new NotFoundException('This add-on is not attached');
          }
          return {
            row,
            slug: tenant.slug,
            cancelledScheduled: true as const,
            auditAction: 'tenant.addon.detach.scheduled',
            auditAfter: {
              addOnId,
              scheduledStart: existing.startedAt.toISOString(),
              cancelledAt: now.toISOString(),
            },
          };
        }
        const effectiveAt = dto.effectiveAt ?? 'immediate';
        const endedAt =
          effectiveAt === 'next_period'
            ? subscription.currentPeriodEnd
            : now;
        const row = await detachSubscriptionAddOn(tx, existing, endedAt);
        if (!row) {
          throw new NotFoundException('This add-on is not attached');
        }
        return {
          row,
          slug: tenant.slug,
          cancelledScheduled: false as const,
          auditAction: 'tenant.addon.detach',
          auditAfter: {
            addOnId,
            endedAt: endedAt.toISOString(),
            effectiveAt,
          },
        };
      },
    );
    const pushed = await this.refresh.pushRefresh(result.slug);
    if (!pushed.ok) {
      this.logger.warn(
        `Entitlement refresh push failed for ${result.slug}: ${pushed.error}`,
      );
    }
    return result.cancelledScheduled
      ? { ...result.row, cancelledScheduled: true as const }
      : result.row;
  }

  // ── Feature → add-on conversion (§10.3) ──────────────────────────────
  //
  // The CONVERSION FLOW (dry-run + apply) is built here. The conversion
  // BATCH — which features convert, at what prices — is Boss's call
  // (design §14 open question 1) and is not run here.

  /**
   * Convert an existing plan feature into a paid add-on.
   *
   * 1. Dry-run: list plans whose latest version includes the key +
   *    tenants on those plans.
   * 2. Apply: create the AddOn; attach it to every subscription on those
   *    plans (grandfathered — no invoice for the first period; billing
   *    starts at the next renewal); remove the key from the plans'
   *    features (new version per plan, applied to existing subscriptions
   *    via the existing apply-version flow — the tenant keeps the feature
   *    via the add-on, so nothing breaks).
   *
   * Attach-first ordering: the registry unions plan features + add-on
   * features, so attaching before the plan versions change means the
   * feature never drops from any tenant.
   */
  async convertFromFeature(
    dto: ConvertFeatureDto,
    actorId?: string,
    actor?: PricingActor,
  ) {
    // P11-B dual-path (pricing.money, flag OFF = Prisma below
    // byte-identical). Actor-conditional: no mintable operator
    // identity = Prisma, never a fake operator. Legs: scan +
    // create + grandfather-attach in ONE operator tx (dry-run =
    // sentinel read leg, no audit); the plans cascade then runs
    // through PlansService (addVersion own closures, applyVersion
    // writes pinned in plans); the Feature-row flip + the original
    // audit action land in a second operator tx. Audit divergence:
    // SQL path writes one extra in-tx row for the attach leg
    // (D1 per write tx) where Prisma wrote only the final row.
    return this.convertFromFeatureSql(dto, actorId, actor);
  }

  private async convertFromFeatureSql(
    dto: ConvertFeatureDto,
    actorId: string | undefined,
    actor?: PricingActor,
  ) {
    if (!actor?.id || !actor?.role) throw new BadRequestException('Operator identity is required');
    const deps = {
      platformDb: this.platformDb,
      
    };
    const slug = dto.featureKey.replace(/_/g, '-');
    if (dto.dryRun !== false) {
      const scan = await runPricingMoneyOperatorRead(deps, actor, (tx) =>
        convertFeatureScanRow(tx, dto.featureKey),
      );
      if (!scan.feature) {
        throw new NotFoundException(
          `Feature "${dto.featureKey}" not found`,
        );
      }
      return {
        dryRun: true,
        featureKey: dto.featureKey,
        slug,
        price: dto.price,
        affectedPlans: scan.affectedPlans.map((plan) => ({
          planId: plan.planId,
          planName: plan.planName,
          latestVersionId: plan.latest?.id ?? null,
        })),
        affectedTenants: scan.tenants.length,
        tenants: scan.tenants,
      };
    }

    const leg = await runPricingMoney(
      deps,
      PRICING_MONEY_PURPOSE,
      actor,
      (result) => ({
        action: 'addon.convert-from-feature.attach',
        entity: 'AddOn',
        entityId: result.addOnId,
        after: {
          featureKey: dto.featureKey,
          price: dto.price,
          attached: result.attached,
          plans: result.scan.affectedPlans.length,
        },
      }),
      async (tx) => {
        const scan = await convertFeatureScanRow(tx, dto.featureKey);
        if (!scan.feature) {
          throw new NotFoundException(
            `Feature "${dto.featureKey}" not found`,
          );
        }
        // Pre-validate re-versioned features BEFORE creating the
        // add-on (Prisma-path ordering, now inside the tx).
        for (const plan of scan.affectedPlans) {
          if (!plan.latest) continue;
          assertKnownFeatureKeys(
            plan.latest.features.filter((key) => key !== dto.featureKey),
          );
        }
        if (await convertExistingAddOnRow(tx, slug)) {
          throw new ConflictException(
            `An add-on with slug "${slug}" already exists`,
          );
        }
        const attached = await convertFeatureAttachRow(tx, {
          slug,
          name: dto.name ?? scan.feature.name,
          description:
            dto.description ??
            `Converted from the ${scan.feature.name} plan feature`,
          price: dto.price,
          interval: dto.interval ?? 'MONTHLY',
          intervalDays:
            dto.interval === 'CUSTOM' ? (dto.intervalDays ?? 30) : null,
          featureKey: dto.featureKey,
          subscriptionIds: scan.tenants.map((row) => row.subscriptionId),
          now: new Date(),
        });
        return { ...attached, scan };
      },
    );

    // Remove the key from each affected plan (new version, applied)
    // — PlansService legs, outside the pricing tx (attach-first).
    const versionsCreated: Array<{
      planId: string;
      versionId: string;
      version: number;
    }> = [];
    for (const plan of leg.scan.affectedPlans) {
      const latest = plan.latest;
      if (!latest) continue;
      const features = latest.features.filter(
        (key) => key !== dto.featureKey,
      );
      const created = await this.plans.addVersion(
        plan.planId,
        {
          price: Number(latest.price),
          currency: latest.currency,
          interval:
            latest.interval === 'ONE_TIME'
              ? 'MONTHLY'
              : (latest.interval as 'MONTHLY' | 'YEARLY' | 'CUSTOM'),
          intervalDays: latest.intervalDays ?? undefined,
          trialDays: latest.trialDays,
          features,
          limits: (latest.limits ?? {}) as Record<string, number>,
          graceDays: latest.graceDays,
        },
        actorId,
        actor,
      );
      await this.plans.applyVersion(
        plan.planId,
        created.id,
        { dryRun: false },
        actorId,
        actor,
      );
      versionsCreated.push({
        planId: plan.planId,
        versionId: created.id,
        version: created.version,
      });
    }

    await runPricingMoney(
      deps,
      PRICING_MONEY_PURPOSE,
      actor,
      {
        action: 'addon.convert-from-feature',
        entity: 'AddOn',
        entityId: leg.addOnId,
        after: {
          featureKey: dto.featureKey,
          price: dto.price,
          attached: leg.attached,
          plans: versionsCreated.length,
        },
      },
      async (tx) => {
        const flipped = await convertFeatureRowFlipRow(
          tx,
          dto.featureKey,
          leg.addOnId,
        );
        if (!flipped) {
          throw new NotFoundException(
            `Feature "${dto.featureKey}" not found`,
          );
        }
        return flipped;
      },
    );
    const pushed = await this.refresh.pushRefresh('*');
    if (!pushed.ok) {
      this.logger.warn(
        `Entitlement refresh push failed after feature conversion: ${pushed.error}`,
      );
    }
    return {
      dryRun: false,
      featureKey: dto.featureKey,
      addOnId: leg.addOnId,
      slug,
      price: dto.price,
      attached: leg.attached,
      plans: versionsCreated,
      tenants: leg.scan.tenants,
    };
  }
}
