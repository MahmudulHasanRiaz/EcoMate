import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { AuditService } from '../common/audit.service';
import { PlatformMailService } from '../common/platform-mail.service';
import { PlatformPrismaService } from '../prisma/prisma.service';
import {
  parseDigitalOceanSizes,
  parseHetznerPricing,
  parseVultrPlans,
} from './provider-basket.parsers';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PlatformDatabaseService,
} from '../database';
import { PricingReads, type PricingActor } from './pricing-reads';
import { activeSuperadminEmails, providerPriceRows } from './pricing.drizzle';
import {
  PRICING_CONFIG_WRITES_CLOSURE,
  PRICING_CONFIG_WRITE_PURPOSE,
  insertProviderPrice,
  pricingWritesEnabled,
  runPricingWrite,
} from './pricing.writes.drizzle';

/**
 * Provider basket + drift monitoring (design add.2 §4.3 / V2-T3, task A1/A2).
 *
 * The targeted infrastructure cost is the MEDIAN of the provider basket
 * (Boss-confirmed 2026-11-24). The basket covers Hetzner, DigitalOcean,
 * Vultr, Linode/Akamai, Contabo, OVH, Hostinger, plus BD/local providers
 * (open-ended names — any provider with a MANUAL/QUOTE row is tracked).
 * Only RENEWAL prices are stored, never promos: `recordPrice` rejects a
 * non-renewal entry outright.
 *
 * The engine SUGGESTS ONLY — it never auto-changes any price (A2).
 * `suggestTargetedRate` is a pure function over stored rows: it returns a
 * number and writes nothing. There is deliberately NO service method that
 * applies a suggestion to a rate card; applying a suggested rate is a
 * human decision in the console (2B), via `RateCardService.createVersion`.
 *
 * Drift monitoring flags margin erosion: `checkDrift` compares the actual
 * (invoice / measured) cost against the targeted rate. An eroding pool is
 * a signal for the monthly rate-card review, never an automatic change.
 *
 * API fetching: Hetzner and DigitalOcean need a token the operator
 * supplies (2B console stores it; this module never holds credentials and
 * never logs a token). Vultr's plans endpoint is public. All three fetch
 * attempts fail gracefully — a provider that cannot be reached is
 * reported per-provider in the result, never thrown. FX conversion uses
 * an operator-supplied rate recorded in the row's notes; a fetch without
 * an FX rate for its currency is skipped (fail-closed — a USD/EUR number
 * must never land in the BDT column).
 */

export const BASKET_PROVIDERS = [
  'hetzner',
  'digitalocean',
  'vultr',
  'linode',
  'contabo',
  'ovh',
  'hostinger',
] as const;

export const API_PROVIDERS = ['hetzner', 'digitalocean', 'vultr'] as const;

/** Providers with no API — manual entry is their only channel. */
export const MANUAL_ONLY_PROVIDERS = BASKET_PROVIDERS.filter(
  (p) => !(API_PROVIDERS as readonly string[]).includes(p),
);

/** A provider is stale for review when its latest price is older than this. */
export const BASKET_REVIEW_STALE_DAYS = 30;

export const HETZNER_PRICING_URL = 'https://api.hetzner.cloud/v1/pricing';
export const DIGITALOCEAN_SIZES_URL =
  'https://api.digitalocean.com/v2/sizes?per_page=200';
export const VULTR_PLANS_URL = 'https://api.vultr.com/v2/plans';

export const FETCH_TIMEOUT_MS = 8000;

export interface BasketPriceRow {
  provider: string;
  specKey: string;
  amountBdt: number;
  currency: string;
  source: string;
  fetchedAt: Date;
}

/** Median of the basket — the targeted rate. Null when the basket is empty. */
export function suggestTargetedRate(prices: { amountBdt: number }[]): number | null {
  const values = prices
    .map((p) => Number(p.amountBdt))
    .filter((v) => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  if (values.length === 0) return null;
  const mid = Math.floor(values.length / 2);
  if (values.length % 2 === 1) return values[mid];
  return (values[mid - 1] + values[mid]) / 2;
}

export interface DriftCheck {
  targetedBdt: number;
  actualBdt: number;
  /** (actual − targeted) / targeted × 100. Positive = actual costs more. */
  driftPct: number;
  /** True when the actual cost exceeds the targeted rate (margin eroding). */
  eroding: boolean;
}

/** Compare a measured/invoiced cost against the targeted rate. */
export function checkDrift(input: { targetedBdt: number; actualBdt: number }): DriftCheck {
  const { targetedBdt, actualBdt } = input;
  if (!Number.isFinite(targetedBdt) || targetedBdt <= 0) {
    throw new BadRequestException('targetedBdt must be a positive number');
  }
  if (!Number.isFinite(actualBdt) || actualBdt < 0) {
    throw new BadRequestException('actualBdt must be a non-negative number');
  }
  const driftPct = ((actualBdt - targetedBdt) / targetedBdt) * 100;
  return { targetedBdt, actualBdt, driftPct, eroding: actualBdt > targetedBdt };
}

/**
 * Manual-entry providers needing a monthly review: their latest price is
 * older than `staleDays`, or a listed basket provider has no price at all.
 * BD/local providers are open-ended — one with a stored row is checked for
 * staleness, but absence cannot be detected without a registry entry.
 */
export function findStaleProviders(
  latest: { provider: string; source: string; fetchedAt: Date }[],
  providers: readonly string[],
  now: Date,
  staleDays: number = BASKET_REVIEW_STALE_DAYS,
): string[] {
  const stale = new Set<string>();
  const cutoff = now.getTime() - staleDays * 24 * 60 * 60 * 1000;
  for (const row of latest) {
    if (row.source !== 'MANUAL' && row.source !== 'QUOTE') continue;
    if (new Date(row.fetchedAt).getTime() < cutoff) stale.add(row.provider);
  }
  const known = new Set(latest.map((row) => row.provider));
  for (const provider of providers) {
    if (!known.has(provider)) stale.add(provider);
  }
  return [...stale].sort();
}

export interface RecordPriceInput {
  provider: string;
  specKey: string;
  amountBdt: number;
  currency?: string;
  source: 'API' | 'MANUAL' | 'QUOTE';
  isRenewalPrice?: boolean;
  notes?: string | null;
}

export interface BasketFetchPlan {
  hetzner?: {
    token: string;
    serverType: string;
    specKey: string;
    fxRateBdtPerEur: number;
  };
  digitalocean?: {
    token: string;
    slug: string;
    specKey: string;
    fxRateBdtPerUsd: number;
  };
  vultr?: { planId: string; specKey: string; fxRateBdtPerUsd: number };
}

export interface BasketFetchResult {
  provider: string;
  ok: boolean;
  amountBdt?: number;
  error?: string;
}

type FetchFn = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

function toNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  const maybe = value as { toNumber?: () => number } | null;
  if (maybe && typeof maybe.toNumber === 'function') return maybe.toNumber();
  return Number(value);
}

@Injectable()
export class ProviderBasketService {
  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly audit: AuditService,
    /**
     * Optional so the 2A unit tests (which construct the service with
     * two args) keep working; Nest always injects it — PlatformMail
     * is @Global. Reminder delivery without mail fails closed and
     * reports it instead of pretending the reminder went out.
     */
    @Optional() private readonly mail?: PlatformMailService,
    // pricing-config.writes dual-path (flag OFF = Prisma).
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  private reads(): PricingReads {
    return new PricingReads(this.platformDb, this.closureFlags);
  }

  private writesEnabled(): boolean {
    return pricingWritesEnabled(
      { platformDb: this.platformDb, closureFlags: this.closureFlags },
      PRICING_CONFIG_WRITES_CLOSURE,
    );
  }

  /**
   * Basket overview for the console (B2): latest prices, the median
   * targeted rate per spec (suggestion only — never applied), and the
   * providers whose manual/quote price is stale for review.
   */
  async getOverview(now: Date = new Date(), actor?: PricingActor) {
    const latest = await this.getLatestPrices(actor);
    const specKeys = [...new Set(latest.map((row) => row.specKey))];
    const targetedBySpec: Record<string, number | null> = {};
    for (const specKey of specKeys) {
      targetedBySpec[specKey] = suggestTargetedRate(
        latest.filter((row) => row.specKey === specKey),
      );
    }
    const stale = findStaleProviders(latest, BASKET_PROVIDERS, now);
    return { latest, targetedBySpec, stale, staleDays: BASKET_REVIEW_STALE_DAYS };
  }

  /**
   * Basket reminder delivery (2B, D2b): stale providers go to every
   * ACTIVE superadmin by email (console in-app surface is the basket
   * page itself, which lists the same stale set). Per-recipient
   * failures are reported, never thrown; with no mail configured the
   * reminder is reported undelivered, not silently dropped.
   */
  async sendStaleReminders(actorId: string, actor?: PricingActor) {
    const stale = await this.providersNeedingReview(new Date(), BASKET_REVIEW_STALE_DAYS, actor);
    if (stale.length === 0) {
      return { stale, emailedTo: [] as string[], delivered: true, failures: [] as string[] };
    }
    if (!this.mail) {
      return {
        stale,
        emailedTo: [] as string[],
        delivered: false,
        failures: ['email delivery is not configured'],
      };
    }
    // pricing.reads dual-path (P9-D): actor-conditional, mail legs
    // stay outside the read tx; no actor = Prisma (mixed callers).
    const admins = this.reads().useSql(actor)
      ? await this.reads().read(actor, (tx) => activeSuperadminEmails(tx))
      : await this.prisma.platformUser.findMany({
          where: { role: 'SUPERADMIN', status: 'ACTIVE' },
          select: { email: true },
        });
    const emailedTo: string[] = [];
    const failures: string[] = [];
    for (const admin of admins as any[]) {
      try {
        await this.mail.sendOpsAlert({
          to: admin.email,
          subject: `Provider basket review due: ${stale.join(', ')}`,
          text:
            `The following providers need a price review (manual/quote entry older than ${BASKET_REVIEW_STALE_DAYS} days, or no price at all): ${stale.join(', ')}.\n\n` +
            `Open the console → Pricing → Rate cards → Provider basket to record a fresh renewal price. ` +
            `Reminder prices are renewal prices only — never promos.`,
        });
        emailedTo.push(admin.email);
      } catch (err) {
        failures.push(
          `${admin.email}: ${err instanceof Error ? err.message : 'send failed'}`,
        );
      }
    }
    await this.audit.record({
      actorId,
      action: 'pricing.basket_reminder_sent',
      entity: 'ProviderPrice',
      entityId: null,
      after: { stale, emailedTo, failures },
    });
    return { stale, emailedTo, delivered: failures.length === 0, failures };
  }

  /** Store one basket price. Renewal only — a promo price is rejected. */
  async recordPrice(input: RecordPriceInput, actorId?: string | null, actor?: PricingActor) {
    if (!input.provider?.trim() || !input.specKey?.trim()) {
      throw new BadRequestException('provider and specKey are required');
    }
    if (!Number.isFinite(input.amountBdt) || input.amountBdt <= 0) {
      throw new BadRequestException('amountBdt must be a positive number');
    }
    if (!['API', 'MANUAL', 'QUOTE'].includes(input.source)) {
      throw new BadRequestException('source must be API, MANUAL or QUOTE');
    }
    if (input.isRenewalPrice === false) {
      throw new BadRequestException(
        'The basket stores RENEWAL prices only — never promo prices',
      );
    }
    // pricing-config.writes: append-only insert + audit, one tx.
    if (this.writesEnabled()) {
      return runPricingWrite(
        { platformDb: this.platformDb, closureFlags: this.closureFlags },
        PRICING_CONFIG_WRITE_PURPOSE,
        actor,
        (row) => ({
          action: 'pricing.provider_price_recorded',
          entity: 'ProviderPrice',
          entityId: row.id,
          after: {
            provider: row.provider,
            specKey: row.specKey,
            amountBdt: toNumber(row.amountBdt),
            currency: row.currency,
            source: row.source,
          },
        }),
        (tx) =>
          insertProviderPrice(tx, {
            provider: input.provider.trim(),
            specKey: input.specKey.trim(),
            amountBdt: input.amountBdt,
            currency: input.currency ?? 'BDT',
            source: input.source,
            notes: input.notes ?? null,
            createdById: actorId ?? null,
          }),
      );
    }
    const row = await this.prisma.providerPrice.create({
      data: {
        provider: input.provider.trim(),
        specKey: input.specKey.trim(),
        amountBdt: input.amountBdt,
        currency: input.currency ?? 'BDT',
        source: input.source,
        isRenewalPrice: true,
        notes: input.notes ?? null,
        createdById: actorId ?? null,
      },
    });
    await this.audit.record({
      actorId: actorId ?? null,
      action: 'pricing.provider_price_recorded',
      entity: 'ProviderPrice',
      entityId: row.id,
      after: {
        provider: row.provider,
        specKey: row.specKey,
        amountBdt: toNumber(row.amountBdt),
        currency: row.currency,
        source: row.source,
      },
    });
    return row;
  }

  /** Latest price per (provider, specKey), newest first. */
  async getLatestPrices(actor?: PricingActor): Promise<BasketPriceRow[]> {
    const rows = this.reads().useSql(actor)
      ? await this.reads().read(actor, (tx) => providerPriceRows(tx))
      : await this.prisma.providerPrice.findMany({
          orderBy: { fetchedAt: 'desc' },
        });
    const seen = new Set<string>();
    const latest: BasketPriceRow[] = [];
    for (const row of rows as any[]) {
      const key = `${row.provider}|${row.specKey}`;
      if (seen.has(key)) continue;
      seen.add(key);
      latest.push({
        provider: row.provider,
        specKey: row.specKey,
        amountBdt: toNumber(row.amountBdt),
        currency: row.currency,
        source: row.source,
        fetchedAt: new Date(row.fetchedAt),
      });
    }
    return latest;
  }

  /**
   * The basket median over the latest prices for one specKey.
   * SUGGESTION ONLY — the returned number is never applied anywhere by
   * this service. A human applies it (or not) via a new rate-card version.
   */
  async suggestTargetedRateForSpec(specKey: string): Promise<number | null> {
    const latest = await this.getLatestPrices();
    return suggestTargetedRate(latest.filter((row) => row.specKey === specKey));
  }

  /** Manual-entry providers needing their monthly review (2B delivers it). */
  async providersNeedingReview(
    now: Date = new Date(),
    staleDays: number = BASKET_REVIEW_STALE_DAYS,
    actor?: PricingActor,
  ): Promise<string[]> {
    const latest = await this.getLatestPrices(actor);
    return findStaleProviders(latest, BASKET_PROVIDERS, now, staleDays);
  }

  /**
   * Attempt the three official price APIs and store what comes back.
   * Per-provider failures are reported, never thrown; the whole fetch
   * never aborts because one provider is down. Tokens come from the
   * caller (2B console); they are never logged or stored.
   */
  async fetchFromApis(
    plan: BasketFetchPlan,
    actorId?: string | null,
    fetchFn: FetchFn = globalThis.fetch as unknown as FetchFn,
    actor?: PricingActor,
  ): Promise<{ results: BasketFetchResult[] }> {
    const results: BasketFetchResult[] = [];

    if (plan.hetzner) {
      const { token, serverType, specKey, fxRateBdtPerEur } = plan.hetzner;
      results.push(
        await this.fetchOne(
          'hetzner',
          async () => {
            const res = await fetchFn(HETZNER_PRICING_URL, {
              headers: { Authorization: `Bearer ${token}` },
              signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
            });
            if (!res.ok) throw new Error(`Hetzner pricing API HTTP ${res.status}`);
            const monthlyNetEur = parseHetznerPricing(await res.json(), serverType);
            if (monthlyNetEur === null) {
              throw new Error(`server type ${serverType} not in Hetzner pricing`);
            }
            return monthlyNetEur * fxRateBdtPerEur;
          },
          specKey,
          fxRateBdtPerEur,
          'EUR',
          actorId,
          actor,
        ),
      );
    }

    if (plan.digitalocean) {
      const { token, slug, specKey, fxRateBdtPerUsd } = plan.digitalocean;
      results.push(
        await this.fetchOne(
          'digitalocean',
          async () => {
            const res = await fetchFn(DIGITALOCEAN_SIZES_URL, {
              headers: { Authorization: `Bearer ${token}` },
              signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
            });
            if (!res.ok) throw new Error(`DigitalOcean sizes API HTTP ${res.status}`);
            const monthlyUsd = parseDigitalOceanSizes(await res.json(), slug);
            if (monthlyUsd === null) {
              throw new Error(`size ${slug} not in DigitalOcean sizes`);
            }
            return monthlyUsd * fxRateBdtPerUsd;
          },
          specKey,
          fxRateBdtPerUsd,
          'USD',
          actorId,
          actor,
        ),
      );
    }

    if (plan.vultr) {
      const { planId, specKey, fxRateBdtPerUsd } = plan.vultr;
      results.push(
        await this.fetchOne(
          'vultr',
          async () => {
            const res = await fetchFn(VULTR_PLANS_URL, {
              signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
            });
            if (!res.ok) throw new Error(`Vultr plans API HTTP ${res.status}`);
            const monthlyUsd = parseVultrPlans(await res.json(), planId);
            if (monthlyUsd === null) {
              throw new Error(`plan ${planId} not in Vultr plans`);
            }
            return monthlyUsd * fxRateBdtPerUsd;
          },
          specKey,
          fxRateBdtPerUsd,
          'USD',
          actorId,
          actor,
        ),
      );
    }

    return { results };
  }

  private async fetchOne(
    provider: string,
    fetchPriceBdt: () => Promise<number>,
    specKey: string,
    fxRate: number,
    currency: string,
    actorId?: string | null,
    actor?: PricingActor,
  ): Promise<BasketFetchResult> {
    try {
      if (!Number.isFinite(fxRate) || fxRate <= 0) {
        return { provider, ok: false, error: `no FX rate supplied for ${currency}` };
      }
      const amountBdt = Math.round((await fetchPriceBdt()) * 100) / 100;
      if (!Number.isFinite(amountBdt) || amountBdt <= 0) {
        return { provider, ok: false, error: 'provider returned a non-positive price' };
      }
      await this.recordPrice({
        provider,
        specKey,
        amountBdt,
        currency: 'BDT',
        source: 'API',
        notes: `fetched ${new Date().toISOString()}, FX ${currency}→BDT ${fxRate}`,
      }, actorId, actor);
      return { provider, ok: true, amountBdt };
    } catch (err) {
      return {
        provider,
        ok: false,
        error: err instanceof Error ? err.message : 'fetch failed',
      };
    }
  }
}
