/**
 * One-click store-connect OAuth state + app config (Boss D5/D18).
 *
 * The authorize/callback round-trip for Shopify OAuth and WooCommerce
 * wc-auth carries NO server-side session: the `state` token is a
 * self-contained, HMAC-signed payload (tenant + store identity +
 * expiry). Nothing is stored, so no schema change is needed for it —
 * a stolen or forged state fails closed (401), and an expired state
 * (15 min) is rejected outright. The signing secret reuses the
 * encryption-key chain (OAUTH_STATE_SECRET first, then the same
 * APP_ENCRYPTION_KEY / LICENSE_ENCRYPTION_KEY fallback the
 * EncryptionService honours).
 *
 * Shopify app credentials are the EcoMate Partner Dashboard app's
 * (custom install link distribution — no App Store review for a
 * per-store signed link). They are platform config set in the
 * console (Settings → OAuth → Shopify), never per-tenant data; see
 * shopify-oauth-app.client.ts for resolution + the legacy env
 * fallback.
 * The redirect URI registered in the Shopify app is
 * `{PUBLIC_API_BASE_URL}/api/stores/oauth/shopify/callback`.
 */
import { BadRequestException } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'crypto';
import { resolveWebhookCallbackBase } from '../webhooks/webhook-callback-base';

/** OAuth state lives 15 minutes — long enough for a merchant to approve, short enough to bound replay. */
export const OAUTH_STATE_TTL_MS = 15 * 60 * 1000;

/**
 * Admin API scopes requested on the Shopify authorize URL — the same
 * set the manual custom-app flow documents (Help Center Shopify
 * connect tutorial): products, orders, fulfillments, inventory,
 * locations. No scope beyond what the sync engine already uses.
 */
export const SHOPIFY_OAUTH_SCOPES = [
  'read_products',
  'write_products',
  'read_orders',
  'write_orders',
  'read_fulfillments',
  'write_fulfillments',
  'read_merchant_managed_fulfillment_orders',
  'write_merchant_managed_fulfillment_orders',
  'read_inventory',
  'write_inventory',
  'read_locations',
] as const;

/** WooCommerce wc-auth scope: the adapter needs read + write. */
export const WOOCOMMERCE_OAUTH_SCOPE = 'read_write';

export type OAuthProvider = 'shopify' | 'woocommerce';

export interface OAuthStatePayload {
  provider: OAuthProvider;
  /** Tenant the store is being connected for (from the authorize call's tenant context). */
  tenantId: string;
  /** Shopify shop domain (shopify only). */
  shop?: string;
  /** WooCommerce store base URL (woocommerce only). */
  storeUrl?: string;
  /** Operator-chosen display name for the store row. */
  name?: string;
  /** Random nonce — makes every state unique even for repeat connects. */
  nonce: string;
  /** Epoch ms expiry (see OAUTH_STATE_TTL_MS). */
  exp: number;
}

function base64urlEncode(input: string): string {
  return Buffer.from(input, 'utf8').toString('base64url');
}

function base64urlDecode(input: string): string {
  return Buffer.from(input, 'base64url').toString('utf8');
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/**
 * Resolve the state-signing secret (same key chain as EncryptionService
 * and inbox-state.ts): first NON-BLANK of OAUTH_STATE_SECRET,
 * APP_ENCRYPTION_KEY, LICENSE_ENCRYPTION_KEY. Compose passes
 * OAUTH_STATE_SECRET as an empty string when the stack env does not set
 * it, so a nullish chain would sign state with an empty (forgeable)
 * HMAC key — blank values must fall through, and no secret at all
 * fails closed instead of using a known default.
 */
export function resolveOAuthStateSecret(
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
    'OAUTH_STATE_SECRET / APP_ENCRYPTION_KEY is not configured; OAuth state cannot be signed',
  );
}

/** Sign a state payload: `base64url(json).hex-hmac`. */
export function signOAuthState(
  payload: OAuthStatePayload,
  secret: string = resolveOAuthStateSecret(),
): string {
  const encoded = base64urlEncode(JSON.stringify(payload));
  const sig = createHmac('sha256', secret).update(encoded).digest('hex');
  return `${encoded}.${sig}`;
}

/**
 * Verify a state token. Returns the payload, or null for ANY failure
 * (bad signature, bad encoding, missing fields, expired) — the caller
 * answers a generic 401 and never distinguishes the reason.
 */
export function verifyOAuthState(
  token: string | undefined,
  secret?: string,
  nowMs: number = Date.now(),
): OAuthStatePayload | null {
  if (!token) return null;
  // Unconfigured secret = verification failure (generic 401 upstream),
  // never a 500 and never a forgeable empty-key check.
  try {
    secret = secret ?? resolveOAuthStateSecret();
  } catch {
    return null;
  }
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const encoded = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = createHmac('sha256', secret).update(encoded).digest('hex');
  if (!safeEqual(sig, expected)) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(base64urlDecode(encoded));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Partial<OAuthStatePayload>;
  if (p.provider !== 'shopify' && p.provider !== 'woocommerce') return null;
  if (typeof p.tenantId !== 'string' || !p.tenantId) return null;
  if (typeof p.nonce !== 'string' || !p.nonce) return null;
  if (typeof p.exp !== 'number' || !Number.isFinite(p.exp) || p.exp <= nowMs) return null;
  if (p.provider === 'shopify' && (typeof p.shop !== 'string' || !p.shop)) return null;
  if (p.provider === 'woocommerce' && (typeof p.storeUrl !== 'string' || !p.storeUrl)) return null;
  return p as OAuthStatePayload;
}

/** The EcoMate Shopify OAuth app (Partner Dashboard) credentials. */
export interface ShopifyOAuthApp {
  clientId: string;
  clientSecret: string;
}

/**
 * Fail-closed when the OAuth app is not configured: the authorize
 * endpoint answers 400 with an actionable message instead of building
 * a redirect Shopify would refuse. Never logs or returns the secret.
 */
export function resolveShopifyOAuthApp(
  env: Record<string, string | undefined> = process.env,
): ShopifyOAuthApp {
  const clientId = String(env.SHOPIFY_OAUTH_CLIENT_ID ?? '').trim();
  const clientSecret = String(env.SHOPIFY_OAUTH_CLIENT_SECRET ?? '').trim();
  if (!clientId || !clientSecret) {
    throw new BadRequestException(
      'Shopify one-click connect is not configured (SHOPIFY_OAUTH_CLIENT_ID / SHOPIFY_OAUTH_CLIENT_SECRET). Use manual Client ID + Secret connect instead.',
    );
  }
  return { clientId, clientSecret };
}

/** The redirect URI registered in the Shopify app (must match exactly). */
export function shopifyOAuthRedirectUri(
  env: Record<string, string | undefined> = process.env,
): string {
  return `${resolveWebhookCallbackBase(env)}/api/stores/oauth/shopify/callback`;
}

/** WooCommerce wc-auth callback URL (Woo POSTs the generated keys here). */
export function wooCommerceOAuthCallbackUrl(
  env: Record<string, string | undefined> = process.env,
): string {
  return `${resolveWebhookCallbackBase(env)}/api/stores/oauth/woocommerce/callback`;
}

/** WooCommerce wc-auth return URL (merchant's browser lands here after approving). */
export function wooCommerceOAuthReturnUrl(
  env: Record<string, string | undefined> = process.env,
): string {
  return `${resolveWebhookCallbackBase(env)}/api/stores/oauth/woocommerce/return`;
}
