/**
 * Signed, self-contained OAuth `state` for marketing ad-account connect
 * (Meta / Google Ads / TikTok). Same pattern as inbox-state.ts and
 * store-oauth-state.ts: the provider callback arrives on the public API
 * host with no tenant session, so tenant + user MUST come from this
 * HMAC-signed payload — forged/expired state fails closed (generic 401).
 *
 * Signing secret reuses the encryption-key chain (OAUTH_STATE_SECRET
 * first, then APP_ENCRYPTION_KEY / LICENSE_ENCRYPTION_KEY). Blank values
 * fall through (compose passes empty strings); no secret at all throws
 * instead of signing with a forgeable empty key.
 */
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';

/** 15 min — long enough to approve at the provider, short enough to bound replay. */
export const MARKETING_OAUTH_STATE_TTL_MS = 15 * 60 * 1000;

export type MarketingOAuthProvider = 'facebook' | 'google_ads' | 'tiktok';

export const MARKETING_OAUTH_PROVIDERS: readonly MarketingOAuthProvider[] = [
  'facebook',
  'google_ads',
  'tiktok',
];

export function isMarketingOAuthProvider(
  value: string,
): value is MarketingOAuthProvider {
  return (MARKETING_OAUTH_PROVIDERS as readonly string[]).includes(value);
}

export interface MarketingOAuthState {
  kind: 'marketing-oauth';
  provider: MarketingOAuthProvider;
  tenantId: string;
  userId: string;
  /** Set only for an explicit reconnect of an existing connection.
   *  Absent = brand-new connection (multiple accounts unrestricted,
   *  incl. same provider user / multiple Business Managers). */
  reconnectConnectionId?: string;
  /** Absolute admin URL the callback redirects to with ?pendingId= /
   *  ?oauth_error= (full-page connect flow). Absent = popup HTML flow.
   *  Validated by isSafeMarketingOAuthReturnTo before signing and
   *  again before redirecting. */
  returnTo?: string;
  nonce: string;
  exp: number;
}

export function resolveMarketingOAuthStateSecret(
  env: Record<string, string | undefined> = process.env,
): string {
  for (const candidate of [
    env.OAUTH_STATE_SECRET,
    env.APP_ENCRYPTION_KEY,
    env.LICENSE_ENCRYPTION_KEY,
  ]) {
    if (candidate && candidate.trim()) return candidate;
  }
  throw new Error(
    'OAUTH_STATE_SECRET / APP_ENCRYPTION_KEY is not configured; marketing OAuth state cannot be signed',
  );
}

/**
 * A returnTo is only ever an absolute https URL (http allowed for
 * localhost dev), with no embedded credentials. Tenant admin lives on
 * tenant subdomains / custom domains, so no fixed host allowlist is
 * possible; the value is chosen by an authenticated manage_marketing
 * user and carried inside the HMAC-signed state, so it cannot be
 * forged by a third party.
 */
export function isSafeMarketingOAuthReturnTo(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  return (
    url.protocol === 'http:' &&
    (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
  );
}

export function signMarketingOAuthState(
  input: Omit<MarketingOAuthState, 'kind' | 'nonce' | 'exp'>,
  secret: string = resolveMarketingOAuthStateSecret(),
  nowMs: number = Date.now(),
): string {
  const payload: MarketingOAuthState = {
    kind: 'marketing-oauth',
    ...input,
    nonce: randomUUID(),
    exp: nowMs + MARKETING_OAUTH_STATE_TTL_MS,
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url',
  );
  const mac = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${mac}`;
}

/**
 * Verify a state token. Returns the payload, or null for ANY failure
 * (bad signature, bad encoding, missing fields, expired, unconfigured
 * secret) — the caller answers a generic 401 and never distinguishes.
 */
export function verifyMarketingOAuthState(
  token: string,
  secret?: string,
  nowMs: number = Date.now(),
): MarketingOAuthState | null {
  if (!token) return null;
  let key: string;
  try {
    key = secret ?? resolveMarketingOAuthStateSecret();
  } catch {
    return null;
  }
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  const expected = createHmac('sha256', key).update(body).digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Partial<MarketingOAuthState>;
  if (p.kind !== 'marketing-oauth') return null;
  if (!p.provider || !isMarketingOAuthProvider(p.provider)) return null;
  if (typeof p.tenantId !== 'string' || !p.tenantId) return null;
  if (typeof p.userId !== 'string' || !p.userId) return null;
  if (typeof p.nonce !== 'string' || !p.nonce) return null;
  if (p.returnTo !== undefined && !isSafeMarketingOAuthReturnTo(p.returnTo)) {
    return null;
  }
  if (
    p.reconnectConnectionId !== undefined &&
    typeof p.reconnectConnectionId !== 'string'
  ) {
    return null;
  }
  if (typeof p.exp !== 'number' || !Number.isFinite(p.exp) || p.exp <= nowMs) {
    return null;
  }
  return p as MarketingOAuthState;
}
