/**
 * TikTok Marketing API adapter. Hierarchy: campaign → ad group
 * (= EcoMate "ad set") → ad. Token travels in the Access-Token header.
 * Long-term tokens do not expire; status values are ENABLE/DISABLE
 * (operation_status) with secondary_status carrying delivery state.
 * Reporting: /report/integrated/get/ with data_level
 * AUCTION_CAMPAIGN / AUCTION_ADGROUP / AUCTION_AD, daily dimension
 * stat_time_day. TikTok daily reporting history is limited (~30 days
 * for some breakdowns) — sync lookback beyond that returns less, it
 * does not error.
 */
import { Injectable, Logger } from '@nestjs/common';
import type { InsightRow } from './meta-graph.service';
import {
  type AdProviderAdapter,
  type LevelInsightRow,
  type MarketingEntityLevel,
  type ProviderAd,
  type ProviderAdSet,
  type ProviderCampaign,
  ProviderError,
  ProviderErrorCategory,
} from './ad-provider.adapter';
import {
  marketingProviderConfigured,
  MarketingOAuthAppsClient,
} from './oauth/marketing-oauth-apps.client';
import {
  listProviderAdAccounts,
  refreshProviderToken,
} from './oauth/marketing-oauth.providers';
import { REQUEST_TIMEOUT_MS } from './marketing.constants';

const BASE = 'https://business-api.tiktok.com/open_api/v1.3';

function mapStatus(operationStatus: string | undefined): string {
  switch (operationStatus) {
    case 'ENABLE':
      return 'ACTIVE';
    case 'DISABLE':
      return 'PAUSED';
    case 'DELETE':
      return 'DELETED';
    default:
      return operationStatus ?? 'UNKNOWN';
  }
}

@Injectable()
export class TikTokProviderAdapter implements AdProviderAdapter {
  readonly providerSlug = 'tiktok';
  private readonly logger = new Logger(TikTokProviderAdapter.name);

  constructor(private readonly appsClient: MarketingOAuthAppsClient) {}

  private async request(
    accessToken: string,
    path: string,
    init: { method?: string; params?: Record<string, string>; body?: unknown } = {},
  ): Promise<any> {
    const url = new URL(`${BASE}${path}`);
    for (const [k, v] of Object.entries(init.params ?? {})) {
      url.searchParams.set(k, v);
    }
    let res: Response;
    try {
      res = await fetch(url.toString(), {
        method: init.method ?? 'GET',
        headers: {
          'Access-Token': accessToken,
          ...(init.body ? { 'content-type': 'application/json' } : {}),
        },
        body: init.body ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new ProviderError(
        'TikTok request timed out or unreachable.',
        ProviderErrorCategory.TEMPORARY_FAILURE,
        this.providerSlug,
        err,
      );
    }
    const body: any = await res.json().catch(() => null);
    if (!res.ok || (body && body.code !== 0)) {
      const message = body?.message ?? `TikTok API error (HTTP ${res.status})`;
      const category =
        body?.code === 40105 || res.status === 401
          ? ProviderErrorCategory.AUTHENTICATION_FAILED
          : res.status === 429 || body?.code === 40100
            ? ProviderErrorCategory.RATE_LIMITED
            : res.status >= 500
              ? ProviderErrorCategory.TEMPORARY_FAILURE
              : ProviderErrorCategory.INVALID_REQUEST;
      throw new ProviderError(
        String(message).slice(0, 300),
        category,
        this.providerSlug,
      );
    }
    return body?.data ?? {};
  }

  /** Paginated list helper for campaign/adgroup/ad get endpoints. */
  private async listAll(
    accessToken: string,
    path: string,
    advertiserId: string,
  ): Promise<any[]> {
    const out: any[] = [];
    let page = 1;
    for (;;) {
      const data = await this.request(accessToken, path, {
        params: {
          advertiser_id: advertiserId,
          page: String(page),
          page_size: '1000',
        },
      });
      out.push(...(data.list ?? []));
      const totalPage = data.page_info?.total_page ?? 1;
      if (page >= totalPage) break;
      page++;
    }
    return out;
  }

  async validateConnection(accessToken: string) {
    try {
      const accounts = await this.listAdAccounts(accessToken);
      return {
        valid: accounts.length > 0,
        providerUserId: accounts[0]?.id as string | undefined,
      };
    } catch {
      return { valid: false };
    }
  }

  async exchangeToken(): Promise<{ accessToken: string; expiresIn: number }> {
    throw new ProviderError(
      'TikTok tokens are obtained via OAuth connect, not token exchange.',
      ProviderErrorCategory.INVALID_REQUEST,
      this.providerSlug,
    );
  }

  async refreshToken(refreshToken: string) {
    const apps = await this.appsClient.getApps();
    if (!marketingProviderConfigured(apps, 'tiktok')) {
      throw new ProviderError(
        'TikTok is not configured in the EcoMate console (Settings → Marketing OAuth).',
        ProviderErrorCategory.INVALID_REQUEST,
        this.providerSlug,
      );
    }
    const refreshed = await refreshProviderToken('tiktok', apps, {
      accessToken: '',
      refreshToken,
    });
    if (!refreshed) {
      throw new ProviderError(
        'TikTok long-term token does not need refresh.',
        ProviderErrorCategory.INVALID_REQUEST,
        this.providerSlug,
      );
    }
    return {
      accessToken: refreshed.accessToken,
      expiresIn: refreshed.expiresIn ?? 86400,
    };
  }

  async debugToken() {
    return {};
  }

  async listAdAccounts(accessToken: string) {
    const apps = await this.appsClient.getApps();
    const accounts = await listProviderAdAccounts('tiktok', apps, accessToken);
    return accounts.map((a) => ({
      id: a.providerAccountId,
      name: a.name,
      currency: a.currency,
      timezone_name: a.timezone,
      account_status: a.status,
    })) as unknown as Record<string, unknown>[];
  }

  async listCampaigns(
    accessToken: string,
    advertiserId: string,
  ): Promise<ProviderCampaign[]> {
    const list = await this.listAll(accessToken, '/campaign/get/', advertiserId);
    return list.map((c) => ({
      providerCampaignId: String(c.campaign_id),
      name: c.campaign_name ?? 'Unknown campaign',
      objective: c.objective_type,
      status: mapStatus(c.operation_status),
      effectiveStatus: c.secondary_status ?? mapStatus(c.operation_status),
      dailyBudget:
        c.budget_mode === 'BUDGET_MODE_DAY' ? Number(c.budget ?? 0) : undefined,
      lifetimeBudget:
        c.budget_mode === 'BUDGET_MODE_TOTAL' ? Number(c.budget ?? 0) : undefined,
      createdTime: c.create_time,
      updatedTime: c.modify_time,
    }));
  }

  async listAdSets(
    accessToken: string,
    advertiserId: string,
  ): Promise<ProviderAdSet[]> {
    const list = await this.listAll(accessToken, '/adgroup/get/', advertiserId);
    return list.map((g) => ({
      providerAdSetId: String(g.adgroup_id),
      providerCampaignId: String(g.campaign_id),
      name: g.adgroup_name ?? 'Unknown ad group',
      status: mapStatus(g.operation_status),
      optimizationGoal: g.optimization_goal,
      budget: g.budget ? Number(g.budget) : undefined,
      startTime: g.schedule_start_time,
      endTime: g.schedule_end_time,
    }));
  }

  async listAds(
    accessToken: string,
    advertiserId: string,
  ): Promise<ProviderAd[]> {
    const list = await this.listAll(accessToken, '/ad/get/', advertiserId);
    return list.map((a) => ({
      providerAdId: String(a.ad_id),
      providerAdSetId: String(a.adgroup_id),
      name: a.ad_name ?? `Ad ${a.ad_id}`,
      status: mapStatus(a.operation_status),
      landingUrl: a.landing_page_url ?? undefined,
    }));
  }

  private async insights(
    accessToken: string,
    advertiserId: string,
    level: MarketingEntityLevel,
    since: string,
    until: string,
  ): Promise<LevelInsightRow[]> {
    const dataLevel =
      level === 'campaign'
        ? 'AUCTION_CAMPAIGN'
        : level === 'adset'
          ? 'AUCTION_ADGROUP'
          : 'AUCTION_AD';
    const idDimension =
      level === 'campaign'
        ? 'campaign_id'
        : level === 'adset'
          ? 'adgroup_id'
          : 'ad_id';
    const out: LevelInsightRow[] = [];
    let page = 1;
    for (;;) {
      const data = await this.request(accessToken, '/report/integrated/get/', {
        params: {
          advertiser_id: advertiserId,
          report_type: 'BASIC',
          data_level: dataLevel,
          dimensions: JSON.stringify([idDimension, 'stat_time_day']),
          metrics: JSON.stringify([
            'spend',
            'impressions',
            'reach',
            'clicks',
            'cpc',
            'cpm',
            'ctr',
            'frequency',
            'conversion',
            'total_complete_payment',
          ]),
          start_date: since,
          end_date: until,
          page: String(page),
          page_size: '1000',
        },
      });
      for (const row of data.list ?? []) {
        const dims = row.dimensions ?? {};
        const m = row.metrics ?? {};
        const spend = Number(m.spend ?? 0);
        const purchaseValue = Number(m.total_complete_payment ?? 0);
        out.push({
          entityId: String(dims[idDimension]),
          // stat_time_day arrives as "2026-12-01 00:00:00"
          date: String(dims.stat_time_day ?? '').slice(0, 10),
          impressions: Number(m.impressions ?? 0),
          reach: Number(m.reach ?? 0),
          clicks: Number(m.clicks ?? 0),
          ctr: Number(m.ctr ?? 0),
          cpc: Number(m.cpc ?? 0),
          cpm: Number(m.cpm ?? 0),
          spend,
          frequency: Number(m.frequency ?? 0),
          purchases: Math.round(Number(m.conversion ?? 0)),
          purchaseValue,
          roas: spend > 0 ? purchaseValue / spend : 0,
        });
      }
      const totalPage = data.page_info?.total_page ?? 1;
      if (page >= totalPage) break;
      page++;
    }
    return out.filter((r) => r.date);
  }

  async fetchInsights(
    accessToken: string,
    advertiserId: string,
    dateRange: { since: string; until: string },
  ): Promise<InsightRow[]> {
    const rows = await this.insights(
      accessToken,
      advertiserId,
      'campaign',
      dateRange.since,
      dateRange.until,
    );
    return rows.map((r) => ({ ...r, campaignId: r.entityId }));
  }

  async fetchAdSetInsights(
    accessToken: string,
    advertiserId: string,
    dateRange: { since: string; until: string },
  ): Promise<LevelInsightRow[]> {
    return this.insights(accessToken, advertiserId, 'adset', dateRange.since, dateRange.until);
  }

  async fetchAdInsights(
    accessToken: string,
    advertiserId: string,
    dateRange: { since: string; until: string },
  ): Promise<LevelInsightRow[]> {
    return this.insights(accessToken, advertiserId, 'ad', dateRange.since, dateRange.until);
  }

  async pauseCampaign(): Promise<void> {
    throw new ProviderError(
      'Use setEntityStatus with the ad account context for TikTok.',
      ProviderErrorCategory.INVALID_REQUEST,
      this.providerSlug,
    );
  }

  async resumeCampaign(): Promise<void> {
    return this.pauseCampaign();
  }

  async setEntityStatus(
    accessToken: string,
    level: MarketingEntityLevel,
    providerEntityId: string,
    status: 'ACTIVE' | 'PAUSED',
    ctx: { providerAccountId: string; providerParentId?: string },
  ): Promise<void> {
    const operationStatus = status === 'ACTIVE' ? 'ENABLE' : 'DISABLE';
    const path =
      level === 'campaign'
        ? '/campaign/status/update/'
        : level === 'adset'
          ? '/adgroup/status/update/'
          : '/ad/status/update/';
    const idsKey =
      level === 'campaign'
        ? 'campaign_ids'
        : level === 'adset'
          ? 'adgroup_ids'
          : 'ad_ids';
    await this.request(accessToken, path, {
      method: 'POST',
      body: {
        advertiser_id: ctx.providerAccountId,
        [idsKey]: [providerEntityId],
        operation_status: operationStatus,
      },
    });
  }

  async withTokenRefresh<T>(
    connection: any,
    getDecryptedToken: (connection: any) => { token: string },
    refreshLongLivedToken: (connectionId: string) => Promise<any>,
    fn: (token: string) => Promise<T>,
  ): Promise<T> {
    const { token } = getDecryptedToken(connection);
    try {
      return await fn(token);
    } catch (err) {
      if (
        !(err instanceof ProviderError) ||
        err.category !== ProviderErrorCategory.AUTHENTICATION_FAILED
      ) {
        throw err;
      }
      const refreshed = await refreshLongLivedToken(connection.id);
      if (!refreshed) throw err;
      const { token: newToken } = getDecryptedToken(refreshed);
      this.logger.log(`TikTok token refreshed for connection ${connection.id}; retrying`);
      return fn(newToken);
    }
  }
}
