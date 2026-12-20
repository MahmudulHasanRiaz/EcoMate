// Admin-action authentication for the embedded app home. NO unauthenticated
// admin endpoints: every /api/admin/* route requires one of —
//
//   1. Shopify session/ID token (embedded app): App Bridge mints a ~1-minute
//      HS256 JWT signed with the app secret; sent as Authorization: Bearer.
//      Verified per Shopify docs: signature (constant-time), alg pinned to
//      HS256, aud == our client id, exp in future, nbf in past, and
//      iss == https://{shop}/admin with dest == https://{shop}. The shop
//      comes from the TOKEN, never from the request body — a token for shop
//      A can never act on shop B (claimed-shop mismatch => 403).
//   2. Operator HMAC (server-to-server / custom-app ops, e.g. scripted
//      config sync): x-ecomate-admin-timestamp + x-ecomate-admin-hmac =
//      hex HMAC-SHA256(app secret, `v1.{method}.{path}.{shop}.{ts}.{rawBody}`),
//      5-minute window. Same secret Shopify already trusts for webhooks.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { isValidShopDomain } from './shopify.mjs';

export class AuthError extends Error {
  constructor(message, status = 401, code = 'unauthorized') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const b64urlJson = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

export function verifySessionToken(token, { apiKey, apiSecret, nowSec = Math.floor(Date.now() / 1000), leewaySec = 5 } = {}) {
  if (!apiKey || !apiSecret) throw new AuthError('app credentials not configured', 500, 'auth_not_configured');
  const parts = String(token ?? '').split('.');
  if (parts.length !== 3) throw new AuthError('malformed session token');
  let header; let payload;
  try {
    header = b64urlJson(parts[0]);
    payload = b64urlJson(parts[1]);
  } catch {
    throw new AuthError('malformed session token');
  }
  if (header.alg !== 'HS256') throw new AuthError('unexpected session token alg');
  const expected = createHmac('sha256', apiSecret).update(`${parts[0]}.${parts[1]}`).digest();
  let actual;
  try { actual = Buffer.from(parts[2], 'base64url'); } catch { throw new AuthError('bad session token signature'); }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new AuthError('bad session token signature');
  }
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(apiKey)) throw new AuthError('session token audience mismatch');
  if (!Number.isFinite(payload.exp) || payload.exp <= nowSec - leewaySec) {
    throw new AuthError('session token expired');
  }
  if (Number.isFinite(payload.nbf) && payload.nbf > nowSec + leewaySec) {
    throw new AuthError('session token not yet valid');
  }
  let dest; let iss;
  try { dest = new URL(payload.dest); iss = new URL(payload.iss); } catch {
    throw new AuthError('session token iss/dest malformed');
  }
  const shop = dest.hostname;
  if (dest.protocol !== 'https:' || dest.pathname !== '/'
    || iss.protocol !== 'https:' || iss.hostname !== shop || iss.pathname !== '/admin'
    || !isValidShopDomain(shop)) {
    throw new AuthError('session token iss/dest mismatch');
  }
  return { shop, sub: payload.sub ?? null, sid: payload.sid ?? null, via: 'session_token' };
}

export function signAdminRequest(secret, { method, path, shop, timestamp, rawBody = '' }) {
  return createHmac('sha256', secret)
    .update(`v1.${String(method).toUpperCase()}.${path}.${shop}.${timestamp}.`)
    .update(rawBody)
    .digest('hex');
}

export function verifyAdminHmac(headers, { method, path, shop, rawBody = '', apiSecret, nowSec = Math.floor(Date.now() / 1000), windowSec = 300 } = {}) {
  if (!apiSecret) throw new AuthError('app credentials not configured', 500, 'auth_not_configured');
  const ts = Number(headers?.['x-ecomate-admin-timestamp']);
  const given = String(headers?.['x-ecomate-admin-hmac'] ?? '');
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > windowSec) {
    throw new AuthError('admin HMAC timestamp outside window');
  }
  if (!isValidShopDomain(shop)) throw new AuthError('admin HMAC requires a valid shop');
  const expected = signAdminRequest(apiSecret, { method, path, shop, timestamp: ts, rawBody });
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new AuthError('bad admin HMAC');
  return { shop, sub: null, sid: null, via: 'admin_hmac' };
}

/**
 * Authorise one admin request. `claimedShop` is whatever the client asked
 * for (query/body); the authenticated shop wins and mismatch is refused.
 */
export function authorizeAdmin({ headers = {}, method, path, rawBody = '', claimedShop, env = {}, nowSec } = {}) {
  const apiKey = env.SHOPIFY_API_KEY;
  const apiSecret = env.SHOPIFY_API_SECRET;
  const auth = String(headers.authorization ?? '');
  let identity;
  if (/^Bearer\s+/i.test(auth)) {
    identity = verifySessionToken(auth.replace(/^Bearer\s+/i, '').trim(), { apiKey, apiSecret, nowSec });
  } else if (headers['x-ecomate-admin-hmac']) {
    identity = verifyAdminHmac(headers, {
      method, path, shop: claimedShop, rawBody, apiSecret, nowSec,
    });
  } else {
    throw new AuthError('admin endpoints require a Shopify session token or operator HMAC');
  }
  if (claimedShop && claimedShop !== identity.shop) {
    throw new AuthError('authenticated shop does not match requested shop', 403, 'shop_mismatch');
  }
  return identity;
}
