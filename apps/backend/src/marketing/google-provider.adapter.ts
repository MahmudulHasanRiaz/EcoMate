/**
 * Google Ads provider adapter. Hierarchy mapping: campaign → ad group
 * (= EcoMate "ad set") → ad group ad (= "ad"). Money is micros
 * (1,000,000 = 1 currency unit) in every GAQL/mutate payload.
 *
 * Credentials: the tenant's OAuth access token (per connection) plus
 * the platform developer token + optional manager login-customer-id
 * from console config (MarketingOAuthAppsClient). Without console
 * config every call fails closed — Google Ads API is unusable without
 * a developer token, there is no honest fallback.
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
  googleAdsApiVersion,
  marketingProviderConfigured,
  MarketingOAuthAppsClient,
  type MarketingOAuthApps,
} from './oauth/marketing-oauth-apps.client';
import {
  listProviderAdAccounts,
  refreshProviderToken,
} from './oauth/marketing-oauth.providers';
import { REQUEST_TIMEOUT_MS } from './marketing.constants';

function mapStatus(status: string | undefined): string {
  switch (status) {
    case 'ENABLED':
      return 'ACTIVE';
    case 'PAUSED':
      return 'PAUSED';
    case 'REMOVED':
      return 'DELETED';
    default:
      return status ?? 'UNKNOWN';
  }
}

@Injectable()
export class GoogleProviderAdapter implements AdProviderAdapter {
  readonly providerSlug = 'google_ads';
  private readonly logger = new Logger(GoogleProviderAdapter.name);

  constructor(private readonly appsClient: MarketingOAuthAppsClient) {}

  private async apps(): Promise<MarketingOAuthApps> {
    const apps = await this.appsClient.getApps();
    if (!marketingProviderConfigured(apps, 'google_ads')) {
      throw new ProviderError(
        'Google Ads is not configured in the EcoMate console (Settings → Marketing OAuth).',
        ProviderErrorCategory.INVALID_REQUEST,
        this.providerSlug,
      );
    }
    return apps;
  }

  private async request(
    accessToken: string,
    path: string,
    init: { method?: string; body?: unknown; loginCustomerId?: string } = {},
  ): Promise<any> {
    const apps = await this.apps();
    const v = googleAdsApiVersion(apps);
    let res: Response;
    try {
      res = await fetch(`https://googleads.googleapis.com/${v}/${path}`, {
        method: init.method ?? 'GET',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'developer-token': apps.google_ads.developerToken!,
          ...(init.loginCustomerId || apps.google_ads.loginCustomerId
            ? {
                'login-customer-id':
                  init.loginCustomerId ?? apps.google_ads.loginCustomerId!,
              }
            : {}),
          ...(init.body ? { 'content-type': 'application/json' } : {}),
        },
        body: init.body ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new ProviderError(
        'Google Ads request timed out or unreachable.',
        ProviderErrorCategory.TEMPORARY_FAILURE,
        this.providerSlug,
        err,
      );
    }
    const body: any = await res.json().catch(() => null);
    if (!res.ok) {
      const message =
        body?.error?.message ?? `Google Ads API error (HTTP ${res.status})`;
      const category =
        res.status === 401
          ? ProviderErrorCategory.AUTHENTICATION_FAILED
          : res.status === 429
            ? ProviderErrorCategory.RATE_LIMITED
            : res.status === 404
              ? ProviderErrorCategory.REMOTE_NOT_FOUND
              : res.status >= 500
                ? ProviderErrorCategory.TEMPORARY_FAILURE
                : ProviderErrorCategory.INVALID_REQUEST;
      throw new ProviderError(
        String(message).slice(0, 300),
        category,
        this.providerSlug,
      );
    }
    return body;
  }

  /** GAQL via searchStream; returns flattened result rows. */
  private async gaql(
    accessToken: string,
    customerId: string,
    query: string,
  ): Promise<any[]> {
    const batches = await this.request(
      accessToken,
      `customers/${customerId}/googleAds:searchStream`,
      { method: 'POST', body: { query }, loginCustomerId: undefined },
    );
    const rows: any[] = [];
    for (const batch of Array.isArray(batches) ? batches : [batches]) {
      rows.push(...(batch?.results ?? []));
    }
    return rows;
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
      'Google tokens are obtained via OAuth connect, not token exchange.',
      ProviderErrorCategory.INVALID_REQUEST,
      this.providerSlug,
    );
  }

  async refreshToken(refreshToken: string) {
    const apps = await this.apps();
    const refreshed = await refreshProviderToken('google_ads', apps, {
      accessToken: '',
      refreshToken,
    });
    if (!refreshed) {
      throw new ProviderError(
        'Google token refresh returned no access token.',
        ProviderErrorCategory.AUTHENTICATION_FAILED,
        this.providerSlug,
      );
    }
    return {
      accessToken: refreshed.accessToken,
      expiresIn: refreshed.expiresIn ?? 3600,
    };
  }

  async debugToken() {
    return {};
  }

  async listAdAccounts(accessToken: string) {
    const apps = await this.apps();
    const accounts = await listProviderAdAccounts(
      'google_ads',
      apps,
      accessToken,
    );
    return accounts.map((a) => ({
      id: a.providerAccountId,
      name: a.name,
      currency: a.currency,
      timezone_name: a.timezone,
      account_status: a.status === 'ENABLED' ? 1 : a.status,
    })) as unknown as Record<string, unknown>[];
  }

  async listCampaigns(
    accessToken: string,
    customerId: string,
  ): Promise<ProviderCampaign[]> {
    const rows = await this.gaql(
      accessToken,
      customerId,
      `SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, campaign.start_date, campaign.end_date, campaign_budget.amount_micros FROM campaign`,
    );
    return rows.map((r) => ({
      providerCampaignId: String(r.campaign.id),
      name: r.campaign.name ?? 'Unknown campaign',
      objective: r.campaign.advertisingChannelType,
      status: mapStatus(r.campaign.status),
      effectiveStatus: mapStatus(r.campaign.status),
      dailyBudget: r.campaignBudget?.amountMicros
        ? Number(r.campaignBudget.amountMicros) / 1e6
        : undefined,
      startTime: r.campaign.startDate,
      endTime: r.campaign.endDate,
    }));
  }

  async listAdSets(
    accessToken: string,
    customerId: string,
  ): Promise<ProviderAdSet[]> {
    const rows = await this.gaql(
      accessToken,
      customerId,
      `SELECT ad_group.id, ad_group.name, ad_group.status, campaign.id FROM ad_group`,
    );
    return rows.map((r) => ({
      providerAdSetId: String(r.adGroup.id),
      providerCampaignId: String(r.campaign.id),
      name: r.adGroup.name ?? 'Unknown ad group',
      status: mapStatus(r.adGroup.status),
    }));
  }

  async listAds(
    accessToken: string,
    customerId: string,
  ): Promise<ProviderAd[]> {
    const rows = await this.gaql(
      accessToken,
      customerId,
      `SELECT ad_group_ad.ad.id, ad_group_ad.ad.name, ad_group_ad.status, ad_group.id, ad_group_ad.ad.final_urls FROM ad_group_ad`,
    );
    return rows.map((r) => ({
      providerAdId: String(r.adGroupAd.ad.id),
      providerAdSetId: String(r.adGroup.id),
      name: r.adGroupAd.ad.name ?? `Ad ${r.adGroupAd.ad.id}`,
      status: mapStatus(r.adGroupAd.status),
      landingUrl: r.adGroupAd.ad.finalUrls?.[0],
    }));
  }

  private async insights(
    accessToken: string,
    customerId: string,
    level: MarketingEntityLevel,
    since: string,
    until: string,
  ): Promise<LevelInsightRow[]> {
    const from =
      level === 'campaign'
        ? 'campaign'
        : level === 'adset'
          ? 'ad_group'
          : 'ad_group_ad';
    const idField =
      level === 'campaign'
        ? 'campaign.id'
        : level === 'adset'
          ? 'ad_group.id'
          : 'ad_group_ad.ad.id';
    const rows = await this.gaql(
      accessToken,
      customerId,
      `SELECT ${idField}, segments.date, metrics.impressions, metrics.clicks, metrics.ctr, metrics.average_cpc, metrics.average_cpm, metrics.cost_micros, metrics.conversions, metrics.conversions_value FROM ${from} WHERE segments.date BETWEEN '${since}' AND '${until}'`,
    );
    return rows.map((r) => {
      const entityId =
        level === 'campaign'
          ? r.campaign.id
          : level === 'adset'
            ? r.adGroup.id
            : r.adGroupAd.ad.id;
      const spend = Number(r.metrics?.costMicros ?? 0) / 1e6;
      const purchaseValue = Number(r.metrics?.conversionsValue ?? 0);
      return {
        entityId: String(entityId),
        date: r.segments.date,
        impressions: Number(r.metrics?.impressions ?? 0),
        reach: 0, // Google Ads has no reach metric at these levels
        clicks: Number(r.metrics?.clicks ?? 0),
        ctr: Number(r.metrics?.ctr ?? 0) * 100,
        cpc: Number(r.metrics?.averageCpc ?? 0) / 1e6,
        cpm: Number(r.metrics?.averageCpm ?? 0) / 1e6,
        spend,
        frequency: 0,
        purchases: Math.round(Number(r.metrics?.conversions ?? 0)),
        purchaseValue,
        roas: spend > 0 ? purchaseValue / spend : 0,
      };
    });
  }

  async fetchInsights(
    accessToken: string,
    customerId: string,
    dateRange: { since: string; until: string },
  ): Promise<InsightRow[]> {
    const rows = await this.insights(
      accessToken,
      customerId,
      'campaign',
      dateRange.since,
      dateRange.until,
    );
    return rows.map((r) => ({ ...r, campaignId: r.entityId }));
  }

  async fetchAdSetInsights(
    accessToken: string,
    customerId: string,
    dateRange: { since: string; until: string },
  ): Promise<LevelInsightRow[]> {
    return this.insights(accessToken, customerId, 'adset', dateRange.since, dateRange.until);
  }

  async fetchAdInsights(
    accessToken: string,
    customerId: string,
    dateRange: { since: string; until: string },
  ): Promise<LevelInsightRow[]> {
    return this.insights(accessToken, customerId, 'ad', dateRange.since, dateRange.until);
  }

  async pauseCampaign(accessToken: string, providerCampaignId: string) {
    // Campaign mutate needs the customer id, which pauseCampaign's
    // legacy signature lacks; entity-status path supplies it via ctx.
    throw new ProviderError(
      'Use setEntityStatus with the ad account context for Google Ads.',
      ProviderErrorCategory.INVALID_REQUEST,
      this.providerSlug,
    );
  }

  async resumeCampaign(accessToken: string, providerCampaignId: string) {
    return this.pauseCampaign(accessToken, providerCampaignId);
  }

  async setEntityStatus(
    accessToken: string,
    level: MarketingEntityLevel,
    providerEntityId: string,
    status: 'ACTIVE' | 'PAUSED',
    ctx: { providerAccountId: string; providerParentId?: string },
  ): Promise<void> {
    const customerId = ctx.providerAccountId;
    const googleStatus = status === 'ACTIVE' ? 'ENABLED' : 'PAUSED';
    const resource =
      level === 'campaign'
        ? {
            path: `customers/${customerId}/campaigns:mutate`,
            resourceName: `customers/${customerId}/campaigns/${providerEntityId}`,
          }
        : level === 'adset'
          ? {
              path: `customers/${customerId}/adGroups:mutate`,
              resourceName: `customers/${customerId}/adGroups/${providerEntityId}`,
            }
          : {
              path: `customers/${customerId}/adGroupAds:mutate`,
              resourceName: `customers/${customerId}/adGroupAds/${ctx.providerParentId}~${providerEntityId}`,
            };
    if (level === 'ad' && !ctx.providerParentId) {
      throw new ProviderError(
        'Google ad status change needs the parent ad group id.',
        ProviderErrorCategory.INVALID_REQUEST,
        this.providerSlug,
      );
    }
    await this.request(accessToken, resource.path, {
      method: 'POST',
      body: {
        operations: [
          {
            update: { resourceName: resource.resourceName, status: googleStatus },
            updateMask: 'status',
          },
        ],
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
      // Google access tokens live ~1 h: refresh-and-retry is the norm.
      const refreshed = await refreshLongLivedToken(connection.id);
      if (!refreshed) throw err;
      const { token: newToken } = getDecryptedToken(refreshed);
      this.logger.log(`Google token refreshed for connection ${connection.id}; retrying`);
      return fn(newToken);
    }
  }
}
