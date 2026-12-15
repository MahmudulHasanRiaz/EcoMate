// Shopify app-server helpers: webhook HMAC, OAuth (public App Store
// app), Admin GraphQL client, web-pixel + metafield sync.
import { createHmac, timingSafeEqual, randomBytes } from 'node:crypto';

export const API_VERSION = '2025-10';
// Must stay in sync with shopify.app.toml [access_scopes] (tested).
// Least-privilege set for the public listing; every scope needs a
// stated purpose for App Store review + protected-data approval.
export const SCOPES = [
  'read_orders',           // site_only count + attribution + order tracking lookup (protected data)
  'read_draft_orders',     // COD-form draft order read-back / dedupe
  'write_draft_orders',    // COD popup form creates + completes draft orders
  'read_products',         // COD form variant/SKU/price lookup
  'read_checkouts',        // incomplete-checkout capture (protected data approval needed)
  'write_pixels',          // web pixel extension activation
  'read_customer_events',  // required alongside write_pixels
  'read_script_tags',      // duplicate-pixel detection (onboarding warnings)
  // Deliberately NOT requested: write_orders, read_customers.
  // (phone arrives via checkout/webhook; no customer lookup needed).
];

export function isValidShopDomain(shop) {
  return /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i.test(String(shop ?? ''));
}

/** Verify Shopify webhook HMAC (base64 SHA-256 of raw body, app secret). */
export function verifyWebhookHmac(rawBody, hmacHeader, secret) {
  if (!hmacHeader || !secret) return false;
  const digest = createHmac('sha256', secret).update(rawBody).digest('base64');
  const a = Buffer.from(digest);
  const b = Buffer.from(String(hmacHeader));
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Verify OAuth callback query HMAC (hex SHA-256 over sorted params). */
export function verifyOAuthHmac(query, secret) {
  const { hmac, signature, ...rest } = query ?? {};
  if (!hmac || !secret) return false;
  const message = Object.keys(rest).sort().map((k) => `${k}=${rest[k]}`).join('&');
  const digest = createHmac('sha256', secret).update(message).digest('hex');
  const a = Buffer.from(digest);
  const b = Buffer.from(String(hmac));
  return a.length === b.length && timingSafeEqual(a, b);
}

export function installUrl({ shop, apiKey, redirectUri, scopes = SCOPES, state = randomBytes(16).toString('hex') }) {
  if (!isValidShopDomain(shop)) throw new Error('Invalid shop domain');
  const qs = new URLSearchParams({
    client_id: apiKey, scope: scopes.join(','), redirect_uri: redirectUri, state,
  });
  return { url: `https://${shop}/admin/oauth/authorize?${qs}`, state };
}

export async function exchangeCodeForToken({ shop, apiKey, apiSecret, code, fetchImpl = fetch }) {
  const res = await fetchImpl(`https://${shop}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: apiKey, client_secret: apiSecret, code }),
  });
  if (!res.ok) throw new Error(`Shopify token exchange HTTP ${res.status}`);
  return res.json(); // {access_token, scope}
}

export async function adminGraphql({ shop, accessToken, query, variables, fetchImpl = fetch }) {
  const res = await fetchImpl(`https://${shop}/admin/api/${API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-shopify-access-token': accessToken },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`Shopify GraphQL HTTP ${res.status}`);
  const json = await res.json();
  if (json.errors?.length) throw new Error(`Shopify GraphQL: ${json.errors.map((e) => e.message).join('; ')}`);
  return json.data;
}

const WEB_PIXEL_QUERY = `query { webPixels(first: 20) { nodes { id settings app { id title } } } }`;

/** Create-or-update this app's web pixel with fresh EcoMate config settings. */
export async function syncWebPixel({ shop, accessToken, settingsJson, fetchImpl = fetch }) {
  const data = await adminGraphql({ shop, accessToken, query: WEB_PIXEL_QUERY, fetchImpl });
  const pixels = data?.webPixels?.nodes ?? [];
  const own = pixels[0]; // app-scoped query returns this app's pixels first; verify on live store
  const mutation = own
    ? `mutation($id: ID!, $settings: JSON!) { webPixelUpdate(id: $id, webPixel: { settings: $settings }) { webPixel { id } userErrors { message } } }`
    : `mutation($settings: JSON!) { webPixelCreate(webPixel: { settings: $settings }) { webPixel { id } userErrors { message } } }`;
  const variables = own ? { id: own.id, settings: settingsJson } : { settings: settingsJson };
  const out = await adminGraphql({ shop, accessToken, query: mutation, variables, fetchImpl });
  const result = out.webPixelUpdate ?? out.webPixelCreate;
  if (result?.userErrors?.length) throw new Error(result.userErrors.map((e) => e.message).join('; '));
  return { webPixelId: result?.webPixel?.id, allPixels: pixels };
}

/** Write a JSON shop metafield (Functions + thank-you extension read these). */
export async function syncShopMetafield({ shop, accessToken, namespace = 'ecomate', key, configObj, fetchImpl = fetch }) {
  const shopData = await adminGraphql({ shop, accessToken, query: `query { shop { id } }`, fetchImpl });
  const mutation = `mutation($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) { metafields { id } userErrors { message } } }`;
  const out = await adminGraphql({
    shop, accessToken, query: mutation, fetchImpl,
    variables: {
      metafields: [{
        ownerId: shopData.shop.id, namespace, key,
        type: 'json', value: JSON.stringify(configObj),
      }],
    },
  });
  const errors = out.metafieldsSet?.userErrors;
  if (errors?.length) throw new Error(errors.map((e) => e.message).join('; '));
  return out.metafieldsSet?.metafields?.[0]?.id;
}

/** Recent orders for site_only restriction counting (phone + createdAt only). */
export async function recentOrders({ shop, accessToken, sinceIso, fetchImpl = fetch }) {
  const query = `query($q: String!) {
    orders(first: 100, query: $q, sortKey: CREATED_AT, reverse: true) {
      nodes { createdAt phone customer { phone } shippingAddress { phone } }
    } }`;
  const data = await adminGraphql({
    shop, accessToken, query, fetchImpl,
    variables: { q: `created_at:>=${sinceIso}` },
  });
  return data?.orders?.nodes ?? [];
}

/** Guard config metafield (ecomate.guards) — Shopify Functions read it. */
export function syncGuardMetafield(args) {
  return syncShopMetafield({ ...args, key: 'guards' });
}

/** Thank-you config metafield (ecomate.thank_you) — extension fallback. */
export function syncThankYouMetafield(args) {
  return syncShopMetafield({ ...args, key: 'thank_you' });
}
