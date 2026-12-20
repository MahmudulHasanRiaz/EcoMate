import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { MarketingConnectionsService } from './marketing-connections.service';
import { MarketingConsumptionService } from './marketing-consumption.service';
import { MarketingAllocationService } from './marketing-allocation.service';
import { DEFAULT_INSIGHT_LOOKBACK_DAYS } from './marketing.constants';
import {
  type AdProviderAdapter,
  AD_PROVIDER_ADAPTER,
  ProviderError,
  ProviderErrorCategory,
  ProviderCampaign,
  ProviderAdSet,
  ProviderAd,
} from './ad-provider.adapter';
import type { InsightRow } from './meta-graph.service';
import { ProviderAdapterFactory } from './provider-factory';
import { MarketingOAuthAppsClient } from './oauth/marketing-oauth-apps.client';
import { isMarketingOAuthProvider } from './oauth/marketing-oauth-state';
import { TenantEntitlementsService } from '../tenancy/tenant-entitlements.service';
import {
  attributionFeatureFor,
  hasAttributionFeature,
} from './marketing-attribution-features';
import type { LevelInsightRow } from './ad-provider.adapter';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  MarketingPinnedDrizzleRepository,
  marketingPinned,
} from './marketing-pinned-drizzle.repository';

export interface MarketingSyncResult {
  adAccountId: string;
  imported?: number;
  updated?: number;
  totalSpend?: number;
  skipped?: boolean;
  reason?: string;
}

@Injectable()
export class MarketingSyncService {
  private readonly logger = new Logger(MarketingSyncService.name);
  private readonly running = new Set<string>();

  constructor(
    private prisma: PrismaService,
    private connections: MarketingConnectionsService,
    @Inject(AD_PROVIDER_ADAPTER) private defaultProvider: AdProviderAdapter,
    private consumption: MarketingConsumptionService,
    private allocation: MarketingAllocationService,
    // Optional for unit harnesses; in the app the factory dispatches
    // Meta/Google/TikTok by platform slug. Without it only the default
    // (Meta) adapter exists and other platforms fail honestly.
    @Optional() private providerFactory?: ProviderAdapterFactory,
    // Optional for unit harnesses; in the app it reports whether the
    // console disabled this provider (sync paused, data kept).
    @Optional() private oauthApps?: MarketingOAuthAppsClient,
    // Per-provider micro add-on gate; global TenancyModule in the app.
    @Optional() private entitlements?: TenantEntitlementsService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
  ) {
    this.pinnedRepo = database
      ? new MarketingPinnedDrizzleRepository(database)
      : undefined;
  }

  private readonly pinnedRepo?: MarketingPinnedDrizzleRepository;

  private pinned() {
    return marketingPinned(this.pinnedRepo);
  }

  private providerFor(slug: string): AdProviderAdapter {
    // In the app the factory is always present and dispatches strictly
    // by slug (Google/TikTok never sync through Meta). The fallback
    // only serves unit harnesses that inject a single fake adapter.
    if (this.providerFactory) return this.providerFactory.getAdapter(slug);
    return this.defaultProvider;
  }

  async syncAll(forceInsights = false) {
    const pinned = this.pinned();
    const accounts = await pinned.repository.many(
      pinned.tenantId,
      'AdAccount',
      [['isActive', 'eq', true]],
    );
    const results: MarketingSyncResult[] = [];
    for (const account of accounts) {
      results.push(await this.syncAdAccount(account.id, forceInsights));
    }
    return results;
  }

  async syncAdAccount(
    adAccountId: string,
    forceInsights = false,
  ): Promise<MarketingSyncResult> {
    if (this.running.has(adAccountId)) {
      return { adAccountId, skipped: true, reason: 'already running' };
    }
    this.running.add(adAccountId);
    try {
      return await this.doSync(adAccountId, forceInsights);
    } finally {
      this.running.delete(adAccountId);
    }
  }

  private async doSync(
    adAccountId: string,
    forceInsights: boolean,
  ): Promise<MarketingSyncResult> {
    const pinned = this.pinned();
    const adAccount = await pinned.repository.adAccountWithConnection(
      pinned.tenantId,
      adAccountId,
    );
    if (!adAccount) throw new NotFoundException('Ad account not found');
    if (adAccount.connection.status !== 'connected') {
      throw new Error('Connection is not connected');
    }

    const providerSlug = adAccount.connection.platform.slug;
    if (!hasAttributionFeature(this.entitlements, providerSlug)) {
      // Provider micro not in plan: pause sync like a console-disabled
      // provider — data/history kept, syncAll continues with the rest,
      // and re-granting the micro resumes automatically.
      const feature = attributionFeatureFor(providerSlug);
      this.logger.log(
        `Marketing sync paused for ad account ${adAccountId}: feature "${feature}" is not included in the plan`,
      );
      return {
        adAccountId,
        skipped: true,
        reason: `feature "${feature}" is not included in your plan — sync paused`,
      };
    }
    if (
      this.oauthApps &&
      isMarketingOAuthProvider(providerSlug) &&
      (await this.oauthApps.providerSyncPaused(providerSlug))
    ) {
      // Provider disabled in console (Boss 2026-12-09): pause sync,
      // keep all data/history. Re-enabling resumes automatically.
      this.logger.log(
        `Marketing sync paused for ad account ${adAccountId}: ${providerSlug} is disabled in the console`,
      );
      return {
        adAccountId,
        skipped: true,
        reason: 'provider disabled in console — sync paused',
      };
    }
    const provider = this.providerFor(providerSlug);
    const mark = (stage: string, progressPct: number) =>
      pinned.repository.upsert(
        pinned.tenantId,
        'MarketingSyncStatus',
        ['adAccountId'],
        {
          adAccountId,
          provider: providerSlug,
          stage,
          status: 'running',
          progressPct,
        },
        { stage, progressPct, status: 'running', lastError: null },
      );

    try {
      // ── Campaigns ──────────────────────────────────────────────────
      await mark('campaigns', 10);
      const campaigns = await provider.withTokenRefresh(
        adAccount.connection,
        (c) => this.connections.getDecryptedToken(c),
        (id) => this.connections.refreshLongLivedToken(id),
        (t) => provider.listCampaigns(t, adAccount.providerAccountId),
      );

      const campaignMap = new Map<
        string,
        { id: string; adAccountId: string }
      >();
      let imported = 0;
      let updated = 0;

      for (const c of campaigns) {
        const existing = await pinned.repository.one(
          pinned.tenantId,
          'MarketingCampaign',
          [['providerCampaignId', 'eq', c.providerCampaignId]],
        );
        if (existing) {
          updated++;
          await pinned.repository.update(
            pinned.tenantId,
            'MarketingCampaign',
            existing.id,
            this.campaignData(c),
          );
          campaignMap.set(c.providerCampaignId, {
            id: existing.id,
            adAccountId: existing.adAccountId,
          });
        } else {
          imported++;
          const created = await pinned.repository.create(
            pinned.tenantId,
            'MarketingCampaign',
            {
              adAccountId,
              providerCampaignId: c.providerCampaignId,
              ...this.campaignData(c),
            },
          );
          campaignMap.set(c.providerCampaignId, {
            id: created.id,
            adAccountId,
          });
        }
      }

      // Mark campaigns deleted from provider
      const ownedCampaignIds = await pinned.repository.many(
        pinned.tenantId,
        'MarketingCampaign',
        [
          ['adAccountId', 'eq', adAccountId],
          ['deletedFromProvider', 'eq', false],
        ],
        { select: ['id', 'providerCampaignId'] },
      );
      const seen = new Set(campaigns.map((c) => c.providerCampaignId));
      for (const oc of ownedCampaignIds) {
        if (
          !seen.has(oc.providerCampaignId) &&
          !oc.providerCampaignId.includes('manual_')
        ) {
          await pinned.repository.update(
            pinned.tenantId,
            'MarketingCampaign',
            oc.id,
            { deletedFromProvider: true, isArchived: true },
          );
        }
      }

      // ── Ad Sets ────────────────────────────────────────────────────
      await pinned.repository.upsert(
        pinned.tenantId,
        'MarketingSyncStatus',
        ['adAccountId'],
        {
          adAccountId,
          provider: providerSlug,
          stage: 'adsets',
          status: 'running',
          progressPct: 30,
        },
        { stage: 'adsets', progressPct: 30 },
      );
      const adSets = await provider.withTokenRefresh(
        adAccount.connection,
        (c) => this.connections.getDecryptedToken(c),
        (id) => this.connections.refreshLongLivedToken(id),
        (t) => provider.listAdSets(t, adAccount.providerAccountId),
      );
      const adSetMap = new Map<string, string>();
      for (const s of adSets) {
        const target = campaignMap.get(s.providerCampaignId);
        if (!target) continue;
        const existing = await pinned.repository.one(
          pinned.tenantId,
          'MarketingAdSet',
          [['providerAdSetId', 'eq', s.providerAdSetId]],
        );
        if (existing) {
          updated++;
          await pinned.repository.update(
            pinned.tenantId,
            'MarketingAdSet',
            existing.id,
            this.adSetData(s, target.id),
          );
          adSetMap.set(s.providerAdSetId, existing.id);
        } else {
          imported++;
          const created = await pinned.repository.create(
            pinned.tenantId,
            'MarketingAdSet',
            {
              campaignId: target.id,
              providerAdSetId: s.providerAdSetId,
              ...this.adSetData(s, target.id),
            },
          );
          adSetMap.set(s.providerAdSetId, created.id);
        }
      }

      // ── Ads ────────────────────────────────────────────────────────
      await pinned.repository.upsert(
        pinned.tenantId,
        'MarketingSyncStatus',
        ['adAccountId'],
        {
          adAccountId,
          provider: providerSlug,
          stage: 'ads',
          status: 'running',
          progressPct: 45,
        },
        { stage: 'ads', progressPct: 45 },
      );
      const ads = await provider.withTokenRefresh(
        adAccount.connection,
        (c) => this.connections.getDecryptedToken(c),
        (id) => this.connections.refreshLongLivedToken(id),
        (t) => provider.listAds(t, adAccount.providerAccountId),
      );
      const adMap = new Map<string, string>();
      for (const ad of ads) {
        const targetSetId = adSetMap.get(ad.providerAdSetId);
        if (!targetSetId) continue;
        const existing = await pinned.repository.one(
          pinned.tenantId,
          'MarketingAd',
          [['providerAdId', 'eq', ad.providerAdId]],
        );
        if (existing) {
          updated++;
          await pinned.repository.update(
            pinned.tenantId,
            'MarketingAd',
            existing.id,
            this.adData(ad, targetSetId),
          );
          adMap.set(ad.providerAdId, existing.id);
        } else {
          imported++;
          const createdAd = await pinned.repository.create(
            pinned.tenantId,
            'MarketingAd',
            {
              adSetId: targetSetId,
              providerAdId: ad.providerAdId,
              ...this.adData(ad, targetSetId),
            },
          );
          adMap.set(ad.providerAdId, createdAd.id);
        }
      }

      // ── Insights ───────────────────────────────────────────────────
      await pinned.repository.upsert(
        pinned.tenantId,
        'MarketingSyncStatus',
        ['adAccountId'],
        {
          adAccountId,
          provider: providerSlug,
          stage: 'insights',
          status: 'running',
          progressPct: 60,
        },
        { stage: 'insights', progressPct: 60 },
      );

      const until = new Date();
      const lastSync = adAccount.lastSyncAt;
      let since: Date;
      if (forceInsights || !lastSync) {
        since = new Date();
        since.setDate(since.getDate() - DEFAULT_INSIGHT_LOOKBACK_DAYS);
      } else {
        since = new Date(lastSync);
        since.setDate(since.getDate() - 2);
      }
      if (since > until) since = until;

      const sinceStr = since.toISOString().slice(0, 10);
      const untilStr = until.toISOString().slice(0, 10);

      let insightRows: InsightRow[] = [];
      try {
        insightRows = await provider.withTokenRefresh(
          adAccount.connection,
          (c) => this.connections.getDecryptedToken(c),
          (id) => this.connections.refreshLongLivedToken(id),
          (t) =>
            provider.fetchInsights(t, adAccount.providerAccountId, {
              since: sinceStr,
              until: untilStr,
            }),
        );
      } catch (err) {
        const translated = err instanceof ProviderError ? err : undefined;
        const category = translated?.category ?? ProviderErrorCategory.UNKNOWN;
        // Rate limits and temporary failures are non-fatal for insights
        if (
          category === ProviderErrorCategory.RATE_LIMITED ||
          category === ProviderErrorCategory.TEMPORARY_FAILURE
        ) {
          this.logger.warn(
            `Insights fetch non-fatal for ${adAccountId}: ${translated?.message ?? err}`,
          );
        } else if (category === ProviderErrorCategory.AUTHENTICATION_FAILED) {
          // Token expired — already retried via withTokenRefresh; if still failing, skip insights
          this.logger.warn(
            `Insights fetch skipped (auth) for ${adAccountId}: ${translated?.message}`,
          );
        } else {
          throw err;
        }
      }

      const totalSpend = await this.applyInsights(campaignMap, insightRows);

      // Ad-set / ad level daily spend (same window). Best-effort: a
      // level-insights failure must not fail the whole sync, and this
      // spend is NOT consumed again — campaign-level consumption above
      // is the single P&L entry point (no double-count).
      await this.applyLevelInsights(
        provider,
        adAccount,
        adSetMap,
        adMap,
        sinceStr,
        untilStr,
      );

      await this.allocation.runCampaignSpendAllocations();

      await mark('done', 100);
      await pinned.repository.update(
        pinned.tenantId,
        'AdAccount',
        adAccountId,
        {
          lastSyncAt: new Date(),
          lastError: null,
        },
      );
      await pinned.repository.upsert(
        pinned.tenantId,
        'MarketingSyncStatus',
        ['adAccountId'],
        {
          adAccountId,
          provider: providerSlug,
          status: 'idle',
          lastRunAt: new Date(),
          lastSuccessAt: new Date(),
          recordsImported: imported,
          recordsUpdated: updated,
        },
        {
          status: 'idle',
          lastRunAt: new Date(),
          lastSuccessAt: new Date(),
          lastError: null,
          recordsImported: imported,
          recordsUpdated: updated,
          progressPct: 100,
        },
      );
      await pinned.repository.audit(pinned.tenantId, {
        action: 'sync.complete',
        entityType: 'ad_account',
        entityId: adAccountId,
        metadata: { imported, updated, spend: totalSpend },
      });

      return { adAccountId, imported, updated, totalSpend, skipped: false };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Marketing sync failed for ${adAccountId}: ${message}`);
      const status =
        err instanceof ProviderError &&
        err.category === ProviderErrorCategory.AUTHENTICATION_FAILED
          ? 'error'
          : 'error';
      await pinned.repository.upsert(
        pinned.tenantId,
        'MarketingSyncStatus',
        ['adAccountId'],
        {
          adAccountId,
          provider: providerSlug,
          status: 'error',
          lastError: message,
          lastRunAt: new Date(),
        },
        { status, lastError: message, lastRunAt: new Date() },
      );
      await pinned.repository.update(
        pinned.tenantId,
        'AdAccount',
        adAccountId,
        {
          lastError: message,
        },
      );
      throw err;
    }
  }

  // ── Normalized data mappers ────────────────────────────────────────

  private campaignData(c: ProviderCampaign) {
    return {
      name: c.name,
      objective: c.objective ?? null,
      buyingType: c.buyingType ?? null,
      status: c.status,
      effectiveStatus: c.effectiveStatus ?? null,
      dailyBudget: c.dailyBudget ?? null,
      lifetimeBudget: c.lifetimeBudget ?? null,
      createdTime: c.createdTime ? new Date(c.createdTime) : null,
      updatedTime: c.updatedTime ? new Date(c.updatedTime) : null,
      isArchived: ['ARCHIVED', 'DELETED'].includes(c.status),
      deletedFromProvider: c.status === 'DELETED',
      lastSyncedAt: new Date(),
    };
  }

  private adSetData(s: ProviderAdSet, campaignId: string) {
    return {
      name: s.name,
      status: s.status,
      optimizationGoal: s.optimizationGoal ?? null,
      billingEvent: s.billingEvent ?? null,
      bidStrategy: s.bidStrategy ?? null,
      budget: s.budget ?? null,
      startTime: s.startTime ? new Date(s.startTime) : null,
      endTime: s.endTime ? new Date(s.endTime) : null,
      isArchived: ['ARCHIVED', 'DELETED'].includes(s.status),
      deletedFromProvider: s.status === 'DELETED',
      lastSyncedAt: new Date(),
    };
  }

  private adData(a: ProviderAd, adSetId: string) {
    return {
      name: a.name,
      status: a.status,
      isArchived: ['ARCHIVED', 'DELETED'].includes(a.status),
      deletedFromProvider: a.status === 'DELETED',
      lastSyncedAt: new Date(),
      creativeId: a.creativeId ?? null,
      creativeName: a.creativeName ?? null,
      landingUrl: a.landingUrl ?? null,
    };
  }

  private async applyLevelInsights(
    provider: AdProviderAdapter,
    adAccount: any,
    adSetMap: Map<string, string>,
    adMap: Map<string, string>,
    sinceStr: string,
    untilStr: string,
  ): Promise<void> {
    const fetchLevel = async (
      level: 'adset' | 'ad',
    ): Promise<LevelInsightRow[]> => {
      const fn =
        level === 'adset'
          ? provider.fetchAdSetInsights
          : provider.fetchAdInsights;
      if (!fn) return [];
      return provider.withTokenRefresh(
        adAccount.connection,
        (c) => this.connections.getDecryptedToken(c),
        (id) => this.connections.refreshLongLivedToken(id),
        (t) =>
          fn.call(provider, t, adAccount.providerAccountId, {
            since: sinceStr,
            until: untilStr,
          }),
      );
    };
    try {
      for (const row of await fetchLevel('adset')) {
        const adSetId = adSetMap.get(row.entityId);
        if (!adSetId) continue;
        const date = new Date(`${row.date}T00:00:00Z`);
        const data = this.levelInsightData(row);
        const pinned = this.pinned();
        await pinned.repository.upsert(
          pinned.tenantId,
          'MarketingAdSetInsight',
          ['adSetId', 'date'],
          { adSetId, date, ...data },
          data,
        );
      }
      for (const row of await fetchLevel('ad')) {
        const adId = adMap.get(row.entityId);
        if (!adId) continue;
        const date = new Date(`${row.date}T00:00:00Z`);
        const data = this.levelInsightData(row);
        const pinned = this.pinned();
        await pinned.repository.upsert(
          pinned.tenantId,
          'MarketingAdInsight',
          ['adId', 'date'],
          { adId, date, ...data },
          data,
        );
      }
    } catch (err) {
      this.logger.warn(
        `Level insights skipped for ${adAccount.id}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  private levelInsightData(row: LevelInsightRow) {
    return {
      impressions: row.impressions,
      reach: row.reach,
      clicks: row.clicks,
      cpc: row.cpc || null,
      cpm: row.cpm || null,
      ctr: row.ctr || null,
      spend: row.spend,
      purchases: row.purchases,
      purchaseValue: row.purchaseValue || null,
      roas: row.roas || null,
      frequency: row.frequency || null,
      syncedAt: new Date(),
    };
  }

  private async applyInsights(
    campaignMap: Map<string, { id: string; adAccountId: string }>,
    rows: InsightRow[],
  ): Promise<number> {
    let totalSpend = 0;
    const spendEntries: Array<{
      campaignId: string;
      spend: number;
      date: Date;
    }> = [];

    for (const row of rows) {
      const target = campaignMap.get(row.campaignId);
      if (!target) continue;
      totalSpend += row.spend;
      const date = new Date(`${row.date}T00:00:00Z`);
      const data = {
        impressions: row.impressions,
        reach: row.reach,
        clicks: row.clicks,
        cpc: row.cpc || null,
        cpm: row.cpm || null,
        ctr: row.ctr || null,
        spend: row.spend,
        purchases: row.purchases,
        purchaseValue: row.purchaseValue || null,
        roas: row.roas || null,
        frequency: row.frequency || null,
        syncedAt: new Date(),
      };
      const pinned = this.pinned();
      await pinned.repository.upsert(
        pinned.tenantId,
        'MarketingCampaignInsight',
        ['campaignId', 'date'],
        { campaignId: target.id, date, ...data },
        data,
      );
      if (row.spend > 0) {
        spendEntries.push({
          campaignId: target.id,
          spend: row.spend,
          date,
        });
      }
    }

    await this.consumption.consumeInsightSpend(spendEntries);

    return totalSpend;
  }
}
