// EcoMate Shopify app server — minimal, dependency-free Node >= 20.
//
// Distribution: CUSTOM APP first (one shop, env-configured, Admin API token
// from Shopify admin). The OAuth routes + per-shop registry below are the
// public-app path, ready but not required for custom installs.
//
// Order sync is NOT done here: EcoMate backend already ingests Shopify
// orders (apps/backend stores/providers/shopify.provider.ts webhooks
// orders/create|updated|delete + products/update). This server only adds
// what the backend cannot do from outside Shopify: web pixel, checkout
// guards, attribution attach, incomplete capture, config distribution.
//
// Env (see .env.example): SHOPIFY_API_KEY, SHOPIFY_API_SECRET, APP_URL,
// and per-shop EcoMate link: ECOMATE_API_BASE, ECOMATE_STORE_ID,
// ECOMATE_BRIDGE_SECRET, SHOP_DOMAIN, SHOPIFY_ADMIN_TOKEN (custom app).
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { BridgeClient } from './lib/bridge.mjs';
import { normalizeBridgeConfig, pixelSettings, functionConfig, publicConfig } from './lib/config.mjs';
import { buildEvent, metaCapiPayload, tiktokPayload, ga4Payload, serverMode, NEVER_SEND } from './lib/events.mjs';
import { attributionFromNoteAttributes, hasAttribution, sanitizeAttribution } from './lib/attribution.mjs';
import { consentAllows, checkoutDecision, validPhoneForCheckout, siteOnlyRestriction, duplicateWarnings, clientIpFrom } from './lib/guards.mjs';
import { normalizeBdPhone } from './lib/phone.mjs';
import {
  verifyWebhookHmac, verifyOAuthHmac, installUrl, exchangeCodeForToken,
  isValidShopDomain, syncWebPixel, syncGuardMetafield, recentOrders, adminGraphql,
} from './lib/shopify.mjs';

const env = process.env;
const CONFIG_TTL_MS = 5 * 60_000; // downgrade/config refresh bound (model risk note)

// Per-shop registry. Custom-app mode seeds one shop from env. TODO(public):
// replace the in-memory map with durable storage before App Store listing.
const shops = new Map();
if (env.SHOP_DOMAIN && env.SHOPIFY_ADMIN_TOKEN) {
  shops.set(env.SHOP_DOMAIN, {
    shop: env.SHOP_DOMAIN,
    accessToken: env.SHOPIFY_ADMIN_TOKEN,
    ecomate: {
      baseUrl: env.ECOMATE_API_BASE, storeId: env.ECOMATE_STORE_ID, secret: env.ECOMATE_BRIDGE_SECRET,
    },
    configCache: null,
  });
}

function bridgeFor(entry) {
  return new BridgeClient(entry.ecomate);
}

async function getConfig(entry, force = false) {
  const now = Date.now();
  if (!force && entry.configCache && now - entry.configCache.at < CONFIG_TTL_MS) {
    return entry.configCache.config;
  }
  const raw = await bridgeFor(entry).config();
  const config = normalizeBridgeConfig(raw);
  entry.configCache = { at: now, config };
  return config;
}

/** Push fresh EcoMate config into pixel settings + function metafield. */
export async function syncShop(entry) {
  const config = await getConfig(entry, true);
  const settings = pixelSettings(config, { appServerUrl: env.APP_URL, shop: entry.shop });
  const pixel = await syncWebPixel({ shop: entry.shop, accessToken: entry.accessToken, settingsJson: settings });
  await syncGuardMetafield({ shop: entry.shop, accessToken: entry.accessToken, configObj: functionConfig(config) });
  return { config, pixel };
}

const sha256 = (v) => createHash('sha256').update(String(v).trim().toLowerCase()).digest('hex');

async function sendDirectServerEvent(entry, config, ev, reqMeta) {
  const tokens = config.serverTokens ?? {};
  const sends = [];
  const user = ev.userData ?? {};
  const hashes = {
    emailHash: user.email ? sha256(user.email) : undefined,
    phoneHash: user.phone ? sha256(normalizeBdPhone(user.phone) ?? user.phone) : undefined,
  };
  if (config.platforms.meta.enabled && tokens.metaDestinations?.length) {
    // Per-destination token: each pixel/dataset has its own credential.
    for (const { pixelId, accessToken } of tokens.metaDestinations) {
      sends.push(fetch(`https://graph.facebook.com/v21.0/${pixelId}/events?access_token=${encodeURIComponent(accessToken)}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(metaCapiPayload(ev, { fbp: user.fbp, fbc: user.fbc, ...reqMeta, ...hashes })),
      }));
    }
  }
  if (config.platforms.tiktok.enabled && tokens.tiktokAccessToken && config.platforms.tiktok.pixelCode) {
    sends.push(fetch('https://business-api.tiktok.com/open_api/v1.3/event/track/', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'access-token': tokens.tiktokAccessToken },
      body: JSON.stringify(tiktokPayload(ev, { pixelCode: config.platforms.tiktok.pixelCode, ttclid: user.ttclid, ...reqMeta, ...hashes })),
    }));
  }
  if (config.platforms.ga4.enabled && tokens.ga4ApiSecret && config.platforms.ga4.measurementId) {
    sends.push(fetch(`https://www.google-analytics.com/mp/collect?measurement_id=${config.platforms.ga4.measurementId}&api_secret=${encodeURIComponent(tokens.ga4ApiSecret)}`, {
      method: 'POST', body: JSON.stringify(ga4Payload(ev, { clientId: user.gaClientId })),
    }));
  }
  const results = await Promise.allSettled(sends);
  return results.map((r) => (r.status === 'fulfilled' ? r.value.status : 'error'));
}

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

export async function handle(req, res) {
  const url = new URL(req.url, env.APP_URL || 'http://localhost');
  const path = url.pathname;
  try {
    if (path === '/health') return json(res, 200, { ok: true, shops: shops.size });

    // --- OAuth (public-app path; custom apps skip this) ---
    if (path === '/auth') {
      const shop = url.searchParams.get('shop');
      if (!isValidShopDomain(shop)) return json(res, 400, { error: 'invalid shop' });
      const { url: target, state } = installUrl({
        shop, apiKey: env.SHOPIFY_API_KEY, redirectUri: `${env.APP_URL}/auth/callback`,
      });
      res.writeHead(302, { location: target, 'set-cookie': `ecomate_oauth_state=${state}; HttpOnly; Secure; SameSite=Lax; Path=/` });
      return res.end();
    }
    if (path === '/auth/callback') {
      const q = Object.fromEntries(url.searchParams);
      if (!verifyOAuthHmac(q, env.SHOPIFY_API_SECRET)) return json(res, 401, { error: 'bad hmac' });
      const token = await exchangeCodeForToken({
        shop: q.shop, apiKey: env.SHOPIFY_API_KEY, apiSecret: env.SHOPIFY_API_SECRET, code: q.code,
      });
      // EcoMate link (storeId/bridge secret) is entered in the app home page
      // after install — the app only activates once linked (model rule 5).
      shops.set(q.shop, { shop: q.shop, accessToken: token.access_token, ecomate: null, configCache: null });
      return json(res, 200, { installed: q.shop, next: 'Link EcoMate store in app settings' });
    }

    // --- Shopify webhooks (app-level; order SYNC stays in EcoMate backend) ---
    if (path === '/webhooks' && req.method === 'POST') {
      const raw = await readBody(req);
      if (!verifyWebhookHmac(raw, req.headers['x-shopify-hmac-sha256'], env.SHOPIFY_API_SECRET)) {
        return json(res, 401, { error: 'bad hmac' });
      }
      const topic = req.headers['x-shopify-topic'];
      const shop = req.headers['x-shopify-shop-domain'];
      const payload = JSON.parse(raw.toString('utf8') || '{}');
      const entry = shops.get(shop);
      if (topic === 'app/uninstalled') shops.delete(shop);
      if (entry?.ecomate && topic === 'orders/create') {
        // Close the incomplete lead; attribution rides note_attributes for
        // EcoMate ingest. No order creation here — backend already syncs.
        const attr = attributionFromNoteAttributes(payload.note_attributes);
        await bridgeFor(entry).incompleteOrder({
          action: 'complete',
          phone: payload.phone ?? payload.customer?.phone ?? payload.shipping_address?.phone,
          fingerprint: attr.ctx_id,
          externalOrderId: String(payload.id ?? ''),
        }).catch(() => {});
      }
      if (entry?.ecomate && (topic === 'checkouts/create' || topic === 'checkouts/update')) {
        // Abandoned-checkout capture. Phone/email need protected-customer-data
        // approval; without it Shopify redacts them and capture no-ops.
        const phone = payload.phone ?? payload.shipping_address?.phone ?? payload.billing_address?.phone;
        if (phone) {
          await bridgeFor(entry).incompleteOrder({
            action: 'capture', phone,
            name: [payload.shipping_address?.first_name, payload.shipping_address?.last_name].filter(Boolean).join(' '),
            email: payload.email,
            items: (payload.line_items ?? []).map((li) => ({
              id: String(li.variant_id ?? li.product_id ?? ''), sku: li.sku, name: li.title,
              price: Number(li.price), quantity: li.quantity,
            })),
            fingerprint: `checkout:${payload.token ?? payload.id}`,
            url: payload.abandoned_checkout_url,
          }).catch(() => {});
        }
      }
      // GDPR mandatory webhooks: customers/data_request, customers/redact,
      // shop/redact — acknowledged; this app stores no customer PII beyond
      // transient forwarding to EcoMate.
      return json(res, 200, { ok: true });
    }

    // --- Pixel server mirror (pre-purchase only) ---
    if (path === '/api/pixel-event' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      if (NEVER_SEND.has(body.shopifyEventName) || NEVER_SEND.has(body.eventName)) {
        return json(res, 200, { accepted: false, status: 'purchase_never_sent_by_app' });
      }
      const entry = shops.get(body.shop);
      if (!entry?.ecomate) return json(res, 404, { error: 'shop not linked' });
      const config = await getConfig(entry);
      if (!consentAllows({ required: config.consentRequired, ...body.consent })) {
        return json(res, 200, { accepted: false, status: 'consent_declined' });
      }
      const ev = buildEvent(body);
      // SKU-missing fallback is never silent: surface it on every response
      // so onboarding can see variants without SKUs (content_id rule).
      const skuWarning = ev.skuMissingCount
        ? { skuMissingCount: ev.skuMissingCount, warning: 'sku_missing_fallback_content_id' }
        : {};
      const mode = serverMode(config, env.SERVER_EVENTS_MODE);
      if (mode === 'off') return json(res, 200, { accepted: false, status: 'server_events_off', eventId: ev.eventId, ...skuWarning });
      if (mode === 'direct-unconfigured') {
        // Honest inert state when no entitled platform token is configured
        // in EcoMate (serverCredentials empty) — never a silent bridge send.
        return json(res, 200, { accepted: false, status: 'direct_tokens_not_in_config_yet', eventId: ev.eventId, ...skuWarning });
      }
      if (mode === 'bridge') {
        const out = await bridgeFor(entry).trackingEvent({
          eventName: ev.bridgeEventName, eventId: ev.eventId, eventTime: ev.eventTime,
          ctxId: ev.ctxId, consent: { optedOut: false },
          customData: {
            currency: ev.currency, value: ev.value, content_ids: ev.contentIds,
            contents: ev.contents, num_items: ev.numItems, search_string: ev.searchString,
          },
          userData: ev.userData,
        });
        return json(res, 200, { ...out, mode, ...skuWarning });
      }
      const statuses = await sendDirectServerEvent(entry, config, ev, {
        clientIp: req.headers['x-forwarded-for']?.split(',')[0]?.trim(),
        userAgent: req.headers['user-agent'],
      });
      return json(res, 200, { accepted: true, status: 'direct_sent', eventId: ev.eventId, statuses, ...skuWarning });
    }

    // --- Checkout guard verdict for the checkout UI extension ---
    if (path === '/api/checkout-check' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const entry = shops.get(body.shop);
      if (!entry?.ecomate) return json(res, 200, { allowed: true, reason: 'not_linked_fail_open' });
      const config = await getConfig(entry).catch(() => null);
      const phone = normalizeBdPhone(body.phone ?? '') ?? body.phone ?? '';
      const phoneValid = validPhoneForCheckout(body.phone, config?.guards.phoneValidation);
      // Buyer IP: checkout extension has no IP API, but its fetch arrives
      // from the buyer — request IP is the signal (see guards.clientIpFrom).
      const ip = clientIpFrom({
        bodyIp: body.ip,
        forwardedFor: req.headers['x-forwarded-for'],
        remoteAddress: req.socket?.remoteAddress,
      });
      let contact; let restriction; let bridgeError = false;
      try {
        const bridge = bridgeFor(entry);
        [contact, restriction] = await Promise.all([
          bridge.contactCheck(phone, ip),
          bridge.restrictionCheck(phone, ip),
        ]);
        if (restriction?.deferToSite && restriction.enabled) {
          const since = new Date(Date.now() - restriction.timeWindowMinutes * 60_000).toISOString();
          const orders = await recentOrders({ shop: entry.shop, accessToken: entry.accessToken, sinceIso: since });
          const local = siteOnlyRestriction({
            orders, phone, maxOrders: restriction.maxOrders, timeWindowMinutes: restriction.timeWindowMinutes,
          });
          if (!local.allowed) {
            restriction = { ...restriction, allowed: false, reason: 'order_restriction' };
          }
        }
      } catch {
        bridgeError = true;
      }
      const decision = checkoutDecision({
        contact, restriction, phoneValid, bridgeError,
        failClosed: env.FAIL_CLOSED === 'true',
        messages: {
          orderBlockPhone: config?.blockingMessages.orderBlockPhone,
          ip_blocked: config?.blockingMessages.orderBlockIp,
        },
      });
      return json(res, 200, decision);
    }

    // --- Incomplete capture from checkout UI extension ---
    if (path === '/api/incomplete' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const entry = shops.get(body.shop);
      if (!entry?.ecomate) return json(res, 404, { error: 'shop not linked' });
      const config = await getConfig(entry);
      if (!config.guards.incompleteCapture.enabled) return json(res, 200, { accepted: false, status: 'disabled' });
      const out = await bridgeFor(entry).incompleteOrder({
        action: body.action === 'complete' ? 'complete' : 'capture',
        phone: body.phone, name: body.name, email: body.email,
        address: body.address, items: body.items ?? [],
        fingerprint: body.fingerprint, ctxId: body.ctxId, url: body.url,
        paymentMethod: body.paymentMethod,
      });
      return json(res, 200, out);
    }

    // --- Public config for checkout/theme extensions ---
    if (path === '/api/config') {
      const entry = shops.get(url.searchParams.get('shop'));
      if (!entry?.ecomate) return json(res, 404, { error: 'shop not linked' });
      return json(res, 200, publicConfig(await getConfig(entry)));
    }

    // --- Onboarding status: config, duplicate warnings, sync action ---
    if (path === '/api/admin/status') {
      const entry = shops.get(url.searchParams.get('shop'));
      if (!entry) return json(res, 404, { error: 'shop not installed' });
      if (!entry.ecomate) return json(res, 200, { linked: false, next: 'Enter EcoMate store ID + bridge secret' });
      const config = await getConfig(entry, url.searchParams.get('refresh') === '1');
      let warnings = duplicateWarnings({});
      try {
        const data = await adminGraphql({
          shop: entry.shop, accessToken: entry.accessToken,
          query: `query { webPixels(first: 20) { nodes { id app { id title } } } scriptTags(first: 50) { nodes { src } } }`,
        });
        warnings = duplicateWarnings({
          webPixels: data.webPixels?.nodes ?? [],
          scriptTags: data.scriptTags?.nodes ?? [],
        });
      } catch { /* warnings stay manual-check only */ }
      return json(res, 200, {
        linked: true, config: publicConfig(config),
        platforms: config.platforms, serverMode: serverMode(config, env.SERVER_EVENTS_MODE),
        warnings,
      });
    }
    if (path === '/api/admin/sync' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const entry = shops.get(body.shop);
      if (!entry?.ecomate) return json(res, 404, { error: 'shop not linked' });
      const { pixel } = await syncShop(entry);
      return json(res, 200, { synced: true, webPixelId: pixel.webPixelId });
    }

    if (path === '/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<!doctype html><title>EcoMate</title><h1>EcoMate Shopify app</h1>'
        + '<p>Link this shop to EcoMate, turn Shopify built-in data sharing OFF, '
        + 'then sync config. See README onboarding checklist.</p>');
    }
    return json(res, 404, { error: 'not found' });
  } catch (err) {
    return json(res, 500, { error: String(err?.message ?? err) });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(env.PORT) || 3000;
  createServer(handle).listen(port, () => console.log(`ecomate-shopify-app listening on ${port}`));
}
