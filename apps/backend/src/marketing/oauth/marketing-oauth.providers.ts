/**
 * Provider OAuth clients for marketing ad-account connect: Meta,
 * Google Ads, TikTok. Pure functions over an injectable fetch so unit
 * tests never touch the network. No credential is ever logged or put
 * in an error message; provider error text is truncated and stripped
 * of anything token-shaped by the caller-facing wrapper.
 *
 * Provider notes (verified against provider docs, 2026-12-09):
 * - Meta: Facebook Login dialog → code → short-lived token →
 *   fb_exchange_token → long-lived (~60 d) user token. With a Login
 *   for Business config_id the configuration defines permissions and
 *   may issue a system-user token. Scopes: ads_read + ads_management
 *   (pause/resume needs management; sync/insights need read).
 * - Google Ads: standard OAuth2 web flow, scope
 *   https://www.googleapis.com/auth/adwords (+ openid for the user
 *   id), access_type=offline + prompt=consent so a refresh token is
 *   always issued. Every Ads API call also needs the developer-token
 *   header; accounts come from customers:listAccessibleCustomers and
 *   per-customer GAQL. Access tokens live ~1 h; refresh on demand.
 * - TikTok Marketing API: advertiser authorization URL (from My Apps)
 *   → auth_code (1 h, single use) → POST oauth2/access_token/ →
 *   long-term token (no expiry) + advertiser_ids. Token travels in
 *   the Access-Token header, not Authorization: Bearer.
 */
import { REQUEST_TIMEOUT_MS } from '../marketing.constants';
import {
  googleAdsApiVersion,
  metaGraphVersion,
  type MarketingOAuthApps,
} from './marketing-oauth-apps.client';
import type { MarketingOAuthProvider } from './marketing-oauth-state';

export interface OAuthTokenSet {
  accessToken: string;
  refreshToken: string | null;
  /** Seconds until access-token expiry; null = non-expiring (TikTok long-term / Meta system-user). */
  expiresIn: number | null;
  providerUserId: string | null;
  /** Google manager customer id / Meta business id when known. */
  providerBusinessId: string | null;
  tokenType: string;
  /** TikTok returns the advertiser ids the token can reach at exchange time. */
  advertiserIds?: string[];
}

export interface ProviderAdAccount {
  providerAccountId: string;
  name: string;
  currency: string | null;
  timezone: string | null;
  status: string;
}

export class MarketingOAuthProviderError extends Error {
  constructor(
    message: string,
    readonly provider: MarketingOAuthProvider,
    /** invalid_grant-style: reconnect required, retrying will not help. */
    readonly reconnectRequired = false,
  ) {
    super(message);
    this.name = 'MarketingOAuthProviderError';
  }
}

type FetchFn = typeof fetch;

async function fetchJson(
  provider: MarketingOAuthProvider,
  fetchFn: FetchFn,
  url: string,
  init: RequestInit = {},
): Promise<any> {
  let res: Response;
  try {
    res = await fetchFn(url, {
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new MarketingOAuthProviderError(
      err instanceof Error && err.name === 'TimeoutError'
        ? 'Provider request timed out. Please try again.'
        : 'Could not reach the provider. Please try again.',
      provider,
    );
  }
  const body: any = await res.json().catch(() => null);
  if (!res.ok) {
    const raw =
      body?.error?.message ??
      body?.error_description ??
      body?.message ??
      `HTTP ${res.status}`;
    const reconnect =
      body?.error === 'invalid_grant' ||
      body?.error?.code === 190 ||
      /invalid_grant|expired|revoked/i.test(String(raw));
    throw new MarketingOAuthProviderError(
      String(raw).slice(0, 300),
      provider,
      reconnect,
    );
  }
  return body;
}

// ── Authorize URLs ────────────────────────────────────────────────────

export function buildAuthorizeUrl(
  provider: MarketingOAuthProvider,
  apps: MarketingOAuthApps,
  redirectUri: string,
  state: string,
): string {
  switch (provider) {
    case 'facebook': {
      const url = new URL(
        `https://www.facebook.com/${metaGraphVersion(apps)}/dialog/oauth`,
      );
      url.searchParams.set('client_id', apps.facebook.appId!);
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('state', state);
      url.searchParams.set('response_type', 'code');
      if (apps.facebook.configId) {
        // Login for Business: the configuration defines permissions/assets.
        url.searchParams.set('config_id', apps.facebook.configId);
      } else {
        url.searchParams.set('scope', 'ads_read,ads_management');
      }
      return url.toString();
    }
    case 'google_ads': {
      const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      url.searchParams.set('client_id', apps.google_ads.clientId!);
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set(
        'scope',
        'https://www.googleapis.com/auth/adwords openid',
      );
      url.searchParams.set('access_type', 'offline');
      // Force consent so Google always returns a refresh token, even on
      // reconnect of an already-consented account.
      url.searchParams.set('prompt', 'consent');
      url.searchParams.set('state', state);
      return url.toString();
    }
    case 'tiktok': {
      const base =
        apps.tiktok.authUrl ?? 'https://business-api.tiktok.com/portal/auth';
      const url = new URL(base);
      if (!url.searchParams.get('app_id')) {
        url.searchParams.set('app_id', apps.tiktok.appId!);
      }
      url.searchParams.set('state', state);
      url.searchParams.set('redirect_uri', redirectUri);
      return url.toString();
    }
  }
}

// ── Code exchange ─────────────────────────────────────────────────────

export async function exchangeCode(
  provider: MarketingOAuthProvider,
  apps: MarketingOAuthApps,
  code: string,
  redirectUri: string,
  fetchFn: FetchFn = fetch,
): Promise<OAuthTokenSet> {
  switch (provider) {
    case 'facebook': {
      const v = metaGraphVersion(apps);
      const short = await fetchJson(
        provider,
        fetchFn,
        `https://graph.facebook.com/${v}/oauth/access_token?` +
          new URLSearchParams({
            client_id: apps.facebook.appId!,
            client_secret: apps.facebook.appSecret!,
            redirect_uri: redirectUri,
            code,
          }).toString(),
      );
      if (!short?.access_token) {
        throw new MarketingOAuthProviderError(
          'Meta did not return an access token.',
          provider,
        );
      }
      // Exchange for a long-lived token (~60 d). A system-user token
      // from a Login-for-Business config may already be non-expiring;
      // fb_exchange_token still returns a usable token for it, and if
      // the exchange fails we keep the original rather than lose the
      // connection the user just approved.
      let accessToken: string = short.access_token;
      let expiresIn: number | null =
        typeof short.expires_in === 'number' ? short.expires_in : null;
      try {
        const long = await fetchJson(
          provider,
          fetchFn,
          `https://graph.facebook.com/${v}/oauth/access_token?` +
            new URLSearchParams({
              grant_type: 'fb_exchange_token',
              client_id: apps.facebook.appId!,
              client_secret: apps.facebook.appSecret!,
              fb_exchange_token: short.access_token,
            }).toString(),
        );
        if (long?.access_token) {
          accessToken = long.access_token;
          expiresIn =
            typeof long.expires_in === 'number' ? long.expires_in : null;
        }
      } catch {
        /* keep short/system token; refresh path retries later */
      }
      const me = await fetchJson(
        provider,
        fetchFn,
        `https://graph.facebook.com/${v}/me?fields=id,name&access_token=${encodeURIComponent(accessToken)}`,
      ).catch(() => null);
      return {
        accessToken,
        refreshToken: null,
        expiresIn,
        providerUserId: me?.id ?? null,
        providerBusinessId: null,
        tokenType: apps.facebook.configId
          ? 'oauth-meta-business'
          : 'oauth-meta-long-lived',
      };
    }
    case 'google_ads': {
      const body = await fetchJson(
        provider,
        fetchFn,
        'https://oauth2.googleapis.com/token',
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            code,
            client_id: apps.google_ads.clientId!,
            client_secret: apps.google_ads.clientSecret!,
            redirect_uri: redirectUri,
            grant_type: 'authorization_code',
          }).toString(),
        },
      );
      if (!body?.access_token) {
        throw new MarketingOAuthProviderError(
          'Google did not return an access token.',
          provider,
        );
      }
      if (!body.refresh_token) {
        // Without a refresh token the connection dies in ~1 h. Fail the
        // connect now with an actionable message instead of storing a
        // doomed token.
        throw new MarketingOAuthProviderError(
          'Google did not return a refresh token. Remove EcoMate from your Google account permissions and connect again.',
          provider,
          true,
        );
      }
      return {
        accessToken: body.access_token,
        refreshToken: body.refresh_token,
        expiresIn: typeof body.expires_in === 'number' ? body.expires_in : 3600,
        providerUserId: decodeIdTokenSub(body.id_token),
        providerBusinessId: apps.google_ads.loginCustomerId,
        tokenType: 'oauth-google',
      };
    }
    case 'tiktok': {
      const body = await fetchJson(
        provider,
        fetchFn,
        'https://business-api.tiktok.com/open_api/v1.3/oauth2/access_token/',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            app_id: apps.tiktok.appId!,
            secret: apps.tiktok.secret!,
            auth_code: code,
          }),
        },
      );
      const data = body?.data ?? {};
      if (body?.code !== 0 || !data.access_token) {
        throw new MarketingOAuthProviderError(
          String(body?.message ?? 'TikTok did not return an access token.').slice(0, 300),
          provider,
          true,
        );
      }
      return {
        accessToken: data.access_token,
        refreshToken: data.refresh_token ?? null,
        expiresIn:
          typeof data.expires_in === 'number' ? data.expires_in : null,
        providerUserId: null,
        providerBusinessId: null,
        tokenType: 'oauth-tiktok-long-term',
        advertiserIds: Array.isArray(data.advertiser_ids)
          ? data.advertiser_ids.map(String)
          : [],
      };
    }
  }
}

function decodeIdTokenSub(idToken: unknown): string | null {
  // id_token arrived directly from Google's token endpoint over TLS in
  // the code exchange; decoding (not verifying) the sub claim to label
  // the connection is safe. It is never used for authentication.
  if (typeof idToken !== 'string') return null;
  try {
    const payload = JSON.parse(
      Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8'),
    );
    return typeof payload?.sub === 'string' ? payload.sub : null;
  } catch {
    return null;
  }
}

// ── List ad accounts ──────────────────────────────────────────────────

export async function listProviderAdAccounts(
  provider: MarketingOAuthProvider,
  apps: MarketingOAuthApps,
  accessToken: string,
  opts: { advertiserIds?: string[] } = {},
  fetchFn: FetchFn = fetch,
): Promise<ProviderAdAccount[]> {
  switch (provider) {
    case 'facebook': {
      const v = metaGraphVersion(apps);
      const out: ProviderAdAccount[] = [];
      let url: string | null =
        `https://graph.facebook.com/${v}/me/adaccounts?fields=id,name,currency,timezone_name,account_status&limit=250&access_token=${encodeURIComponent(accessToken)}`;
      while (url) {
        const body = await fetchJson(provider, fetchFn, url);
        for (const acc of body?.data ?? []) {
          out.push({
            providerAccountId: String(acc.id),
            name: acc.name ?? String(acc.id),
            currency: acc.currency ?? null,
            timezone: acc.timezone_name ?? null,
            status: acc.account_status === 1 ? 'ACTIVE' : String(acc.account_status ?? 'UNKNOWN'),
          });
        }
        url = body?.paging?.next ?? null;
      }
      return out;
    }
    case 'google_ads': {
      const v = googleAdsApiVersion(apps);
      const headers: Record<string, string> = {
        authorization: `Bearer ${accessToken}`,
        'developer-token': apps.google_ads.developerToken!,
      };
      const listed = await fetchJson(
        provider,
        fetchFn,
        `https://googleads.googleapis.com/${v}/customers:listAccessibleCustomers`,
        { headers },
      );
      const resourceNames: string[] = listed?.resourceNames ?? [];
      const out: ProviderAdAccount[] = [];
      for (const rn of resourceNames) {
        const customerId = rn.replace(/^customers\//, '');
        // Per-customer detail; one inaccessible customer must not sink
        // the whole list. login-customer-id: the configured manager if
        // set, else the customer itself (direct access).
        try {
          const rows = await fetchJson(
            provider,
            fetchFn,
            `https://googleads.googleapis.com/${v}/customers/${customerId}/googleAds:searchStream`,
            {
              method: 'POST',
              headers: {
                ...headers,
                'content-type': 'application/json',
                'login-customer-id':
                  apps.google_ads.loginCustomerId ?? customerId,
              },
              body: JSON.stringify({
                query:
                  'SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.time_zone, customer.status, customer.manager FROM customer',
              }),
            },
          );
          const customer = (Array.isArray(rows) ? rows[0] : rows)?.results?.[0]
            ?.customer;
          if (!customer) continue;
          out.push({
            providerAccountId: String(customer.id ?? customerId),
            name: customer.descriptiveName ?? `Google Ads ${customerId}`,
            currency: customer.currencyCode ?? null,
            timezone: customer.timeZone ?? null,
            status: customer.status ?? 'UNKNOWN',
          });
        } catch {
          continue;
        }
      }
      return out;
    }
    case 'tiktok': {
      let ids = opts.advertiserIds ?? [];
      if (ids.length === 0) {
        // The exchange-time advertiser_ids are not persisted (no column);
        // TikTok can re-list the advertisers a token reaches.
        const listed = await fetchJson(
          provider,
          fetchFn,
          'https://business-api.tiktok.com/open_api/v1.3/oauth2/advertiser/get/?' +
            new URLSearchParams({
              app_id: apps.tiktok.appId!,
              secret: apps.tiktok.secret!,
              access_token: accessToken,
            }).toString(),
        );
        if (listed?.code !== 0) {
          throw new MarketingOAuthProviderError(
            String(listed?.message ?? 'TikTok advertiser lookup failed.').slice(0, 300),
            provider,
          );
        }
        ids = (listed?.data?.list ?? []).map((a: any) =>
          String(a.advertiser_id),
        );
      }
      if (ids.length === 0) return [];
      const url =
        'https://business-api.tiktok.com/open_api/v1.3/advertiser/info/?advertiser_ids=' +
        encodeURIComponent(JSON.stringify(ids));
      const body = await fetchJson(provider, fetchFn, url, {
        headers: { 'Access-Token': accessToken },
      });
      if (body?.code !== 0) {
        throw new MarketingOAuthProviderError(
          String(body?.message ?? 'TikTok advertiser lookup failed.').slice(0, 300),
          provider,
        );
      }
      return (body?.data?.list ?? []).map((acc: any) => ({
        providerAccountId: String(acc.advertiser_id),
        name: acc.name ?? String(acc.advertiser_id),
        currency: acc.currency ?? null,
        timezone: acc.timezone ?? null,
        status: String(acc.status ?? 'UNKNOWN'),
      }));
    }
  }
}

// ── Refresh / revoke ──────────────────────────────────────────────────

/**
 * Refresh an access token. Returns null when the provider token does
 * not expire / cannot be refreshed (TikTok long-term, Meta system-user
 * without expiry) — the stored token stays as-is.
 */
export async function refreshProviderToken(
  provider: MarketingOAuthProvider,
  apps: MarketingOAuthApps,
  current: { accessToken: string; refreshToken: string | null },
  fetchFn: FetchFn = fetch,
): Promise<{ accessToken: string; refreshToken: string | null; expiresIn: number | null } | null> {
  switch (provider) {
    case 'facebook': {
      const v = metaGraphVersion(apps);
      const body = await fetchJson(
        provider,
        fetchFn,
        `https://graph.facebook.com/${v}/oauth/access_token?` +
          new URLSearchParams({
            grant_type: 'fb_exchange_token',
            client_id: apps.facebook.appId!,
            client_secret: apps.facebook.appSecret!,
            fb_exchange_token: current.accessToken,
          }).toString(),
      );
      if (!body?.access_token) return null;
      return {
        accessToken: body.access_token,
        refreshToken: null,
        expiresIn: typeof body.expires_in === 'number' ? body.expires_in : null,
      };
    }
    case 'google_ads': {
      if (!current.refreshToken) {
        throw new MarketingOAuthProviderError(
          'Google connection has no refresh token. Reconnect the account.',
          provider,
          true,
        );
      }
      const body = await fetchJson(
        provider,
        fetchFn,
        'https://oauth2.googleapis.com/token',
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            refresh_token: current.refreshToken,
            client_id: apps.google_ads.clientId!,
            client_secret: apps.google_ads.clientSecret!,
            grant_type: 'refresh_token',
          }).toString(),
        },
      );
      if (!body?.access_token) return null;
      return {
        accessToken: body.access_token,
        // Google usually omits refresh_token on refresh; keep the old one.
        refreshToken: body.refresh_token ?? current.refreshToken,
        expiresIn: typeof body.expires_in === 'number' ? body.expires_in : 3600,
      };
    }
    case 'tiktok': {
      if (!current.refreshToken) return null; // long-term token, no expiry
      const body = await fetchJson(
        provider,
        fetchFn,
        'https://business-api.tiktok.com/open_api/v1.3/oauth2/refresh_token/',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            app_id: apps.tiktok.appId!,
            secret: apps.tiktok.secret!,
            refresh_token: current.refreshToken,
          }),
        },
      );
      const data = body?.data ?? {};
      if (body?.code !== 0 || !data.access_token) {
        throw new MarketingOAuthProviderError(
          String(body?.message ?? 'TikTok token refresh failed.').slice(0, 300),
          provider,
          true,
        );
      }
      return {
        accessToken: data.access_token,
        refreshToken: data.refresh_token ?? current.refreshToken,
        expiresIn: typeof data.expires_in === 'number' ? data.expires_in : null,
      };
    }
  }
}

/** Best-effort provider-side revocation on disconnect. Never throws. */
export async function revokeProviderToken(
  provider: MarketingOAuthProvider,
  apps: MarketingOAuthApps,
  current: { accessToken: string; refreshToken: string | null },
  fetchFn: FetchFn = fetch,
): Promise<boolean> {
  try {
    switch (provider) {
      case 'facebook':
        // DELETE /me/permissions revokes the app for that user entirely
        // (all ad accounts). That is the correct disconnect semantics
        // for a user token; system-user tokens are revoked in Business
        // Settings by the owner, this call simply no-ops/fails there.
        await fetchJson(
          provider,
          fetchFn,
          `https://graph.facebook.com/${metaGraphVersion(apps)}/me/permissions?access_token=${encodeURIComponent(current.accessToken)}`,
          { method: 'DELETE' },
        );
        return true;
      case 'google_ads':
        await fetchJson(provider, fetchFn, 'https://oauth2.googleapis.com/revoke', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            token: current.refreshToken ?? current.accessToken,
          }).toString(),
        });
        return true;
      case 'tiktok': {
        const body = await fetchJson(
          provider,
          fetchFn,
          'https://business-api.tiktok.com/open_api/v1.3/oauth2/revoke_token/',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              app_id: apps.tiktok.appId!,
              secret: apps.tiktok.secret!,
              access_token: current.accessToken,
            }),
          },
        );
        return body?.code === 0;
      }
    }
  } catch {
    return false;
  }
}
