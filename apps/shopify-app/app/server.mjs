// EcoMate Shopify app server — minimal, dependency-free Node >= 20.
//
// Distribution: public App Store app (Boss decision 2026-12-13) with the
// same codebase serving custom-app installs. Embedded home = connection/
// sync status + main toggles only; detailed config lives in EcoMate tenant
// admin. Thank-you/order-status block is config-driven (bridge config +
// per-shop settings, mirrored to the ecomate.thank_you shop metafield).
//
// Durable shop registry: encrypted-at-rest file (AES-256-GCM, env key
// SHOP_REGISTRY_KEY, file SHOP_REGISTRY_FILE) — see lib/registry.mjs.
// No unauthenticated admin endpoints: /api/admin/* requires a Shopify
// session/ID token (App Bridge) or an operator HMAC — see lib/session.mjs.
// Tracking requires the merchant's built-in-data-sharing-OFF confirmation
// and is gated by it alone; COD/guards/orders never wait on it.
//
// Order sync is NOT done here: EcoMate backend already ingests Shopify
// orders (apps/backend stores/providers/shopify.provider.ts webhooks
// orders/create|updated|delete + products/update). This server only adds
// what the backend cannot do from outside Shopify: web pixel, checkout
// guards, attribution attach, incomplete capture, config distribution,
// thank-you/order-status content, embedded home.
//
// Env (see .env.example): SHOPIFY_API_KEY, SHOPIFY_API_SECRET, APP_URL,
// SHOP_REGISTRY_KEY, SHOP_REGISTRY_FILE, and for custom-app single-shop
// seeding: SHOP_DOMAIN, SHOPIFY_ADMIN_TOKEN, ECOMATE_API_BASE,
// ECOMATE_STORE_ID, ECOMATE_BRIDGE_SECRET.
import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { BridgeClient } from './lib/bridge.mjs';
import {
  normalizeBridgeConfig, normalizeCodConfig, pixelSettings, functionConfig, publicConfig, thankYouMetafieldConfig, phoneBlocklistStatus,
} from './lib/config.mjs';
import { buildEvent, metaCapiPayload, tiktokPayload, ga4Payload, serverMode, NEVER_SEND } from './lib/events.mjs';
import { attributionFromNoteAttributes } from './lib/attribution.mjs';
import { consentAllows, checkoutDecision, validPhoneForCheckout, siteOnlyRestriction, duplicateWarnings, clientIpFrom } from './lib/guards.mjs';
import { normalizeBdPhone } from './lib/phone.mjs';
import {
  verifyWebhookHmac, verifyOAuthHmac, installUrl, exchangeCodeForToken,
  isValidShopDomain, syncWebPixel, syncGuardMetafield, syncThankYouMetafield, recentOrders, adminGraphql,
} from './lib/shopify.mjs';
import { ShopRegistry } from './lib/registry.mjs';
import {
  defaultSettings, normalizeSettings, applySettingsPatch, trackingEffective, publicSettings, SettingsError,
} from './lib/settings.mjs';
import { mergeThankYouConfig } from './lib/thankyou.mjs';
import { authorizeAdmin, AuthError } from './lib/session.mjs';
import { renderEmbeddedHome } from './lib/home.mjs';
import { districtsPayload } from './lib/districts.mjs';
import { placeCodOrder, captureCodLead, RateLimiter, IdempotencyStore } from './lib/cod.mjs';
import { verifyAppProxySignature, lookupOrderTracking } from './lib/tracking.mjs';

const CONFIG_TTL_MS = 5 * 60_000; // downgrade/config refresh bound (model risk note)
const MAX_BODY_BYTES = 1_000_000;

function json(res, status, obj, { cors = true, headers = {} } = {}) {
  res.writeHead(status, {
    'content-type': 'application/json',
    ...(cors ? { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, idempotency-key' } : {}),
    ...headers,
  });
  res.end(JSON.stringify(obj));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY_BYTES) throw new Error('request body too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

const parseJson = (raw) => JSON.parse(raw.toString('utf8') || '{}');
const sha256 = (v) => createHash('sha256').update(String(v).trim().toLowerCase()).digest('hex');

/**
 * Build the app around a durable registry. Injectable env/fetch for tests;
 * production uses createDefaultApp() below.
 */
export function createApp({ registry, env = process.env, fetchImpl = fetch } = {}) {
  if (!registry) throw new Error('createApp: registry required');
  const configCache = new Map(); // transient only; credentials live in registry

  // Custom-app single-shop seed from env. Existing registry entry wins for
  // settings/tracking confirmation (merchant choices survive restarts and
  // env re-seeds); env still rotates the admin token + EcoMate link.
  if (env.SHOP_DOMAIN && env.SHOPIFY_ADMIN_TOKEN && isValidShopDomain(env.SHOP_DOMAIN)) {
    const prev = registry.get(env.SHOP_DOMAIN);
    const settings = prev?.settings
      ? normalizeSettings(prev.settings, env)
      : (() => {
        const s = defaultSettings(env);
        // Operator attestation for custom installs (merchant home page is
        // the normal path): both flags must be set explicitly.
        if (env.TRACKING_BUILTIN_OFF_CONFIRMED === 'true') {
          s.tracking.builtInDataSharingOffConfirmed = true;
          s.tracking.confirmedAt = new Date().toISOString();
          s.tracking.confirmedBy = 'env-operator-attestation';
          s.tracking.enabled = env.TRACKING_ENABLED === 'true';
        }
        return s;
      })();
    registry.set(env.SHOP_DOMAIN, {
      ...prev,
      shop: env.SHOP_DOMAIN,
      accessToken: env.SHOPIFY_ADMIN_TOKEN,
      ecomate: (env.ECOMATE_API_BASE && env.ECOMATE_STORE_ID && env.ECOMATE_BRIDGE_SECRET)
        ? { baseUrl: env.ECOMATE_API_BASE, storeId: env.ECOMATE_STORE_ID, secret: env.ECOMATE_BRIDGE_SECRET }
        : (prev?.ecomate ?? null),
      settings,
    });
  }

  const settingsOf = (entry) => normalizeSettings(entry?.settings, env);
  const bridgeFor = (entry) => new BridgeClient({ ...entry.ecomate, fetchImpl });

  async function getConfig(entry, force = false) {
    const now = Date.now();
    const cached = configCache.get(entry.shop);
    if (!force && cached && now - cached.at < CONFIG_TTL_MS) return cached.config;
    const config = normalizeBridgeConfig(await bridgeFor(entry).config());
    configCache.set(entry.shop, { at: now, config });
    return config;
  }

  const codOrderIpLimit = new RateLimiter({ limit: 10, windowMs: 10 * 60_000 });
  const codOrderPhoneLimit = new RateLimiter({ limit: 5, windowMs: 10 * 60_000 });
  const codLeadLimit = new RateLimiter({ limit: 20, windowMs: 10 * 60_000 });
  const codIdempotency = new IdempotencyStore();
  // Order tracking is a phone+number oracle if unthrottled: bound tries
  // per shop+IP and per shop+phone (generic not_found either way).
  const trackIpLimit = new RateLimiter({ limit: 20, windowMs: 10 * 60_000 });
  const trackPhoneLimit = new RateLimiter({ limit: 10, windowMs: 10 * 60_000 });
  async function codConfigFor(entry) {
    const settings = settingsOf(entry);
    try {
      const config = await getConfig(entry);
      // Merchant settings (embedded home) win for mode/fail posture.
      config.cod = normalizeCodConfig({ ...(config.cod ?? {}), mode: settings.codMode, failClosed: settings.failMode === 'closed' });
      return { config, configError: false };
    } catch {
      return { config: normalizeBridgeConfig({ companion: { cod: { mode: settings.codMode, failClosed: settings.failMode === 'closed' } } }), configError: true };
    }
  }

  /** Push fresh EcoMate config to pixel + guard metafield + thank-you metafield. */
  async function syncShop(entry) {
    const settings = settingsOf(entry);
    const config = await getConfig(entry, true);
    const pixel = await syncWebPixel({
      shop: entry.shop,
      accessToken: entry.accessToken,
      settingsJson: pixelSettings(config, { appServerUrl: env.APP_URL, shop: entry.shop, settings }),
      fetchImpl,
    });
    await syncGuardMetafield({
      shop: entry.shop, accessToken: entry.accessToken,
      configObj: functionConfig(config, settings), fetchImpl,
    });
    await syncThankYouMetafield({
      shop: entry.shop, accessToken: entry.accessToken,
      configObj: thankYouMetafieldConfig(config, settings), fetchImpl,
    });
    registry.update(entry.shop, { lastSyncAt: new Date().toISOString() });
    return { config, pixel, phoneBlocklist: phoneBlocklistStatus(config) };
  }

  async function sendDirectServerEvent(entry, config, ev, reqMeta) {
    const tokens = config.serverTokens ?? {};
    const sends = [];
    const user = ev.userData ?? {};
    const hashes = {
      emailHash: user.email ? sha256(user.email) : undefined,
      phoneHash: user.phone ? sha256(normalizeBdPhone(user.phone) ?? user.phone) : undefined,
    };
    if (config.platforms.meta.enabled && tokens.metaDestinations?.length) {
      for (const { pixelId, accessToken } of tokens.metaDestinations) {
        sends.push(fetchImpl(`https://graph.facebook.com/v21.0/${pixelId}/events?access_token=${encodeURIComponent(accessToken)}`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(metaCapiPayload(ev, { fbp: user.fbp, fbc: user.fbc, ...reqMeta, ...hashes })),
        }));
      }
    }
    if (config.platforms.tiktok.enabled && tokens.tiktokAccessToken && config.platforms.tiktok.pixelCode) {
      sends.push(fetchImpl('https://business-api.tiktok.com/open_api/v1.3/event/track/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'access-token': tokens.tiktokAccessToken },
        body: JSON.stringify(tiktokPayload(ev, { pixelCode: config.platforms.tiktok.pixelCode, ttclid: user.ttclid, ...reqMeta, ...hashes })),
      }));
    }
    if (config.platforms.ga4.enabled && tokens.ga4ApiSecret && config.platforms.ga4.measurementId) {
      sends.push(fetchImpl(`https://www.google-analytics.com/mp/collect?measurement_id=${config.platforms.ga4.measurementId}&api_secret=${encodeURIComponent(tokens.ga4ApiSecret)}`, {
        method: 'POST', body: JSON.stringify(ga4Payload(ev, { clientId: user.gaClientId })),
      }));
    }
    const results = await Promise.allSettled(sends);
    return results.map((r) => (r.status === 'fulfilled' ? r.value.status : 'error'));
  }

  async function handle(req, res) {
    const url = new URL(req.url, env.APP_URL || 'http://localhost');
    const path = url.pathname;
    try {
      if (path === '/health') return json(res, 200, { ok: true, shops: registry.size });

      // --- Embedded app home (shell only; data via authenticated admin API) ---
      if ((path === '/' || path === '/app') && req.method === 'GET') {
        const shop = url.searchParams.get('shop') || '';
        if (shop && !isValidShopDomain(shop)) return json(res, 400, { error: 'invalid shop' });
        // Shopify embedded loads are HMAC-signed; verify when present.
        if (url.searchParams.has('hmac')
          && !verifyOAuthHmac(Object.fromEntries(url.searchParams), env.SHOPIFY_API_SECRET)) {
          return json(res, 401, { error: 'bad hmac' });
        }
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': `frame-ancestors https://admin.shopify.com${shop ? ` https://${shop}` : ''};`,
          'x-content-type-options': 'nosniff',
        });
        return res.end(renderEmbeddedHome({ apiKey: env.SHOPIFY_API_KEY || '', shop }));
      }

      // --- OAuth install (public app; custom apps may skip) ---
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
        if (!isValidShopDomain(q.shop)) return json(res, 400, { error: 'invalid shop' });
        const cookieState = /(?:^|;\s*)ecomate_oauth_state=([^;]+)/.exec(req.headers.cookie || '')?.[1];
        const a = Buffer.from(String(cookieState || ''));
        const b = Buffer.from(String(q.state || ''));
        if (!cookieState || a.length !== b.length || !timingSafeEqual(a, b)) {
          return json(res, 401, { error: 'oauth state mismatch' });
        }
        const token = await exchangeCodeForToken({
          shop: q.shop, apiKey: env.SHOPIFY_API_KEY, apiSecret: env.SHOPIFY_API_SECRET, code: q.code, fetchImpl,
        });
        // Reinstall preserves EcoMate link + settings + tracking confirmation.
        const prev = registry.get(q.shop);
        registry.set(q.shop, {
          ...prev,
          shop: q.shop,
          accessToken: token.access_token,
          scope: token.scope ?? prev?.scope ?? null,
          ecomate: prev?.ecomate ?? null,
          settings: prev?.settings ? normalizeSettings(prev.settings, env) : defaultSettings(env),
        });
        // Land in the embedded home inside Shopify admin.
        res.writeHead(302, {
          location: `https://${q.shop}/admin/apps/${encodeURIComponent(env.SHOPIFY_API_KEY || '')}`,
          'set-cookie': 'ecomate_oauth_state=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0',
        });
        return res.end();
      }

      // --- Shopify webhooks (app-level; order SYNC stays in EcoMate backend) ---
      if (path === '/webhooks' && req.method === 'POST') {
        const raw = await readBody(req);
        if (!verifyWebhookHmac(raw, req.headers['x-shopify-hmac-sha256'], env.SHOPIFY_API_SECRET)) {
          return json(res, 401, { error: 'bad hmac' });
        }
        const topic = req.headers['x-shopify-topic'];
        const shop = req.headers['x-shopify-shop-domain'];
        const payload = parseJson(raw);
        const entry = registry.get(shop);
        if (topic === 'app/uninstalled' || topic === 'shop/redact') {
          registry.delete(shop); // credentials removed from disk, not just RAM
          configCache.delete(shop);
        }
        if (entry?.ecomate && topic === 'orders/create') {
          const attr = attributionFromNoteAttributes(payload.note_attributes);
          await bridgeFor(entry).incompleteOrder({
            action: 'complete',
            phone: payload.phone ?? payload.customer?.phone ?? payload.shipping_address?.phone,
            fingerprint: attr.ctx_id,
            externalOrderId: String(payload.id ?? ''),
          }).catch(() => {});
        }
        if (entry?.ecomate && (topic === 'checkouts/create' || topic === 'checkouts/update')) {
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
        // GDPR: customers/data_request, customers/redact acknowledged (no
        // customer PII stored beyond transient forwarding); shop/redact
        // deletes the registry entry above.
        return json(res, 200, { ok: true });
      }

      // --- Admin API (embedded home): session token or operator HMAC ONLY ---
      if (path.startsWith('/api/admin/')) {
        const raw = req.method === 'POST' ? await readBody(req) : Buffer.alloc(0);
        const body = raw.length ? parseJson(raw) : {};
        const claimedShop = body.shop || url.searchParams.get('shop') || undefined;
        const identity = authorizeAdmin({
          headers: req.headers, method: req.method, path, rawBody: raw, claimedShop, env,
        });
        const shop = identity.shop;
        let entry = registry.get(shop);
        // Session token proves a real installed shop user; a shop we have
        // never seen (e.g. registry restored from backup) gets a shell
        // entry so the merchant can link EcoMate — no token, no sync.
        if (!entry && identity.via === 'session_token') {
          entry = registry.set(shop, { shop, accessToken: null, ecomate: null, settings: defaultSettings(env) });
        }
        if (!entry) return json(res, 404, { error: 'shop not installed' }, { cors: false });
        const settings = settingsOf(entry);

        if (path === '/api/admin/status' && req.method === 'GET') {
          const base = {
            shop,
            installed: true,
            linked: !!entry.ecomate,
            storeId: entry.ecomate?.storeId ?? null,
            lastSyncAt: entry.lastSyncAt ?? null,
            settings: { ...settings, trackingEnabled: trackingEffective(settings) },
            next: entry.ecomate ? null : 'Link EcoMate store (store ID + bridge secret)',
          };
          if (!entry.ecomate) return json(res, 200, { ...base, warnings: duplicateWarnings({}) }, { cors: false });
          const config = await getConfig(entry, url.searchParams.get('refresh') === '1');
          let warnings = duplicateWarnings({});
          if (entry.accessToken) {
            try {
              const data = await adminGraphql({
                shop, accessToken: entry.accessToken, fetchImpl,
                query: `query { webPixels(first: 20) { nodes { id app { id title } } } scriptTags(first: 50) { nodes { src } } }`,
              });
              warnings = duplicateWarnings({
                webPixels: data.webPixels?.nodes ?? [],
                scriptTags: data.scriptTags?.nodes ?? [],
              });
            } catch { /* warnings stay manual-check only */ }
          }
          return json(res, 200, {
            ...base,
            config: publicConfig(config, settings),
            platforms: config.platforms,
            serverMode: trackingEffective(settings) ? serverMode(config, env.SERVER_EVENTS_MODE) : 'tracking_not_enabled',
            phoneBlocklist: phoneBlocklistStatus(config),
            warnings,
          }, { cors: false });
        }

        if (path === '/api/admin/link' && req.method === 'POST') {
          const baseUrl = String(body.baseUrl || '').replace(/\/+$/, '');
          const storeId = String(body.storeId || '').trim();
          const secret = String(body.secret || '');
          let parsed;
          try { parsed = new URL(baseUrl); } catch { parsed = null; }
          const localDev = parsed && ['localhost', '127.0.0.1'].includes(parsed.hostname);
          if (!parsed || (parsed.protocol !== 'https:' && !localDev) || !storeId || secret.length < 8) {
            return json(res, 400, { error: 'baseUrl (https), storeId and bridge secret (min 8 chars) required' }, { cors: false });
          }
          // Verify against EcoMate before persisting — a typo'd secret must
          // not silently inert the app. Nothing is stored on failure.
          try {
            await new BridgeClient({ baseUrl, storeId, secret, fetchImpl }).config();
          } catch (err) {
            return json(res, 422, { error: `EcoMate link verification failed: ${err.message}` }, { cors: false });
          }
          registry.update(shop, { ecomate: { baseUrl, storeId, secret } });
          configCache.delete(shop);
          return json(res, 200, { linked: true, storeId, next: 'Sync config to activate pixel, guards and thank-you block' }, { cors: false });
        }

        if (path === '/api/admin/settings' && req.method === 'POST') {
          const { shop: _claimed, ...patch } = body;
          const next = applySettingsPatch(settings, patch, { actor: identity.sub, env });
          registry.update(shop, { settings: next });
          // Push tracking/guard changes to pixel + metafields when possible;
          // a sync failure never rolls back the merchant's saved choice.
          let syncWarning = null;
          const fresh = registry.get(shop);
          if (fresh.ecomate && fresh.accessToken) {
            try { await syncShop(fresh); } catch (err) { syncWarning = String(err?.message ?? err); }
          }
          return json(res, 200, {
            settings: { ...next, trackingEnabled: trackingEffective(next) },
            ...(syncWarning ? { syncWarning, next: 'Settings saved; run Sync config to push them to Shopify' } : {}),
          }, { cors: false });
        }

        if (path === '/api/admin/sync' && req.method === 'POST') {
          if (!entry.ecomate) return json(res, 409, { error: 'shop not linked to EcoMate yet' }, { cors: false });
          if (!entry.accessToken) return json(res, 409, { error: 'no Shopify access token for this shop; reinstall the app' }, { cors: false });
          const { pixel, phoneBlocklist } = await syncShop(entry);
          return json(res, 200, { synced: true, webPixelId: pixel.webPixelId, phoneBlocklist }, { cors: false });
        }

        return json(res, 404, { error: 'not found' }, { cors: false });
      }

      // --- Pixel server mirror (pre-purchase only, tracking-gated) ---
      if (path === '/api/pixel-event' && req.method === 'POST') {
        const body = parseJson(await readBody(req));
        if (NEVER_SEND.has(body.shopifyEventName) || NEVER_SEND.has(body.eventName)) {
          return json(res, 200, { accepted: false, status: 'purchase_never_sent_by_app' });
        }
        const entry = registry.get(body.shop);
        if (!entry?.ecomate) return json(res, 404, { error: 'shop not linked' });
        if (!trackingEffective(settingsOf(entry))) {
          // The built-in-sharing-OFF confirmation gates tracking ONLY.
          return json(res, 200, { accepted: false, status: 'tracking_not_enabled' });
        }
        const config = await getConfig(entry);
        if (!consentAllows({ required: config.consentRequired, ...body.consent })) {
          return json(res, 200, { accepted: false, status: 'consent_declined' });
        }
        const ev = buildEvent(body);
        const skuWarning = ev.skuMissingCount
          ? { skuMissingCount: ev.skuMissingCount, warning: 'sku_missing_fallback_content_id' }
          : {};
        const mode = serverMode(config, env.SERVER_EVENTS_MODE);
        if (mode === 'off') return json(res, 200, { accepted: false, status: 'server_events_off', eventId: ev.eventId, ...skuWarning });
        if (mode === 'direct-unconfigured') {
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

      // --- Checkout guard verdict (never tracking-gated) ---
      if (path === '/api/checkout-check' && req.method === 'POST') {
        const body = parseJson(await readBody(req));
        const entry = registry.get(body.shop);
        if (!entry?.ecomate) return json(res, 200, { allowed: true, reason: 'not_linked_fail_open' });
        const settings = settingsOf(entry);
        const config = await getConfig(entry).catch(() => null);
        const phone = normalizeBdPhone(body.phone ?? '') ?? body.phone ?? '';
        const phoneValid = settings.guards.phoneValidation
          ? validPhoneForCheckout(body.phone, config?.guards.phoneValidation)
          : true;
        const ip = clientIpFrom({
          bodyIp: body.ip,
          forwardedFor: req.headers['x-forwarded-for'],
          remoteAddress: req.socket?.remoteAddress,
        });
        let contact; let restriction; let bridgeError = false;
        const needBridge = settings.guards.blocklist || settings.guards.orderRestriction;
        if (needBridge) {
          try {
            const bridge = bridgeFor(entry);
            [contact, restriction] = await Promise.all([
              settings.guards.blocklist ? bridge.contactCheck(phone, ip) : Promise.resolve(undefined),
              settings.guards.orderRestriction ? bridge.restrictionCheck(phone, ip) : Promise.resolve(undefined),
            ]);
            if (restriction?.deferToSite && restriction.enabled && entry.accessToken) {
              const since = new Date(Date.now() - restriction.timeWindowMinutes * 60_000).toISOString();
              const orders = await recentOrders({ shop: entry.shop, accessToken: entry.accessToken, sinceIso: since, fetchImpl });
              const local = siteOnlyRestriction({
                orders, phone, maxOrders: restriction.maxOrders, timeWindowMinutes: restriction.timeWindowMinutes,
              });
              if (!local.allowed) restriction = { ...restriction, allowed: false, reason: 'order_restriction' };
            }
          } catch {
            bridgeError = true;
          }
        }
        const decision = checkoutDecision({
          contact, restriction, phoneValid, bridgeError,
          failClosed: settings.failMode === 'closed',
          messages: {
            orderBlockPhone: config?.blockingMessages.orderBlockPhone,
            ip_blocked: config?.blockingMessages.orderBlockIp,
          },
        });
        return json(res, 200, { ...decision, codMode: settings.codMode });
      }

      // --- Incomplete capture from checkout UI extension ---
      if (path === '/api/incomplete' && req.method === 'POST') {
        const body = parseJson(await readBody(req));
        const entry = registry.get(body.shop);
        if (!entry?.ecomate) return json(res, 404, { error: 'shop not linked' });
        if (!settingsOf(entry).guards.incompleteCapture) {
          return json(res, 200, { accepted: false, status: 'disabled' });
        }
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

      // --- COD popup: districts, public mode config, lead, order ---
      if (path === '/api/cod/districts' && req.method === 'GET') {
        return json(res, 200, { districts: districtsPayload() }, { headers: { 'cache-control': 'public, max-age=86400' } });
      }
      if (path === '/api/cod/config' && req.method === 'GET') {
        const entry = registry.get(url.searchParams.get('shop'));
        if (!entry?.ecomate) return json(res, 404, { error: 'shop not linked' });
        const { config, configError } = await codConfigFor(entry);
        if (configError && config.cod.failClosed) return json(res, 503, { error: 'config_unavailable_fail_closed' });
        return json(res, 200, { currency: config.currency, cod: config.cod, codCeiling: config.guards.codCeiling, configError });
      }
      if (path === '/api/cod/lead' && req.method === 'POST') {
        const body = parseJson(await readBody(req));
        const entry = registry.get(body.shop);
        if (!entry?.ecomate) return json(res, 404, { error: 'shop not linked' });
        const ip = clientIpFrom({ forwardedFor: req.headers['x-forwarded-for'], remoteAddress: req.socket?.remoteAddress });
        const limit = codLeadLimit.check(`${body.shop}:${ip}`);
        if (!limit.allowed) return json(res, 429, { error: 'rate_limited' }, { headers: { 'retry-after': String(Math.ceil(limit.retryAfterMs / 1000)) } });
        const { config } = await codConfigFor(entry);
        const out = await captureCodLead({ bridge: bridgeFor(entry), config, body });
        return json(res, out.status, out.body);
      }
      if (path === '/api/cod/order' && req.method === 'POST') {
        const body = parseJson(await readBody(req));
        if (!body.idempotencyKey && req.headers['idempotency-key']) body.idempotencyKey = req.headers['idempotency-key'];
        const entry = registry.get(body.shop);
        if (!entry?.ecomate) return json(res, 404, { error: 'shop not linked' });
        const ip = clientIpFrom({ forwardedFor: req.headers['x-forwarded-for'], remoteAddress: req.socket?.remoteAddress });
        const phone = normalizeBdPhone(body.phone ?? '');
        for (const [limiter, key] of [[codOrderIpLimit, `${body.shop}:ip:${ip}`], ...(phone ? [[codOrderPhoneLimit, `${body.shop}:phone:${phone}`]] : [])]) {
          const limit = limiter.check(key);
          if (!limit.allowed) return json(res, 429, { ok: false, error: 'rate_limited' }, { headers: { 'retry-after': String(Math.ceil(limit.retryAfterMs / 1000)) } });
        }
        const { config, configError } = await codConfigFor(entry);
        if (configError && config.cod.failClosed) return json(res, 503, { ok: false, error: 'config_unavailable_fail_closed' });
        const out = await placeCodOrder({
          shop: entry.shop, accessToken: entry.accessToken, bridge: bridgeFor(entry), config, body, ip,
          failClosed: config.cod.failClosed, recentOrdersImpl: (a) => recentOrders({ ...a, fetchImpl }), idempotency: codIdempotency, fetchImpl,
        });
        return json(res, out.status, out.body);
      }

      // --- Public config for checkout/theme extensions (no secrets) ---
      if (path === '/api/config' && req.method === 'GET') {
        const entry = registry.get(url.searchParams.get('shop'));
        if (!entry?.ecomate) return json(res, 404, { error: 'shop not linked' });
        return json(res, 200, publicConfig(await getConfig(entry), settingsOf(entry)));
      }

      // --- Public thank-you/order-status config (no secrets, no order data) ---
      if (path === '/api/thankyou-config' && req.method === 'GET') {
        const entry = registry.get(url.searchParams.get('shop'));
        if (!entry) return json(res, 404, { error: 'shop not installed' });
        const settings = settingsOf(entry);
        const config = entry.ecomate ? await getConfig(entry).catch(() => null) : null;
        return json(res, 200, {
          currency: config?.currency ?? 'BDT',
          thankYou: mergeThankYouConfig(settings.thankYou, config?.thankYou),
          settings: publicSettings(settings),
        });
      }

      // --- Order tracking via Shopify app proxy (dual number + phone) ---
      // Storefront /apps/ecomate/track -> here as /proxy/track with a
      // signed query (shop/timestamp/signature). Works for standalone
      // theme stores too: EcoMate link NOT required, only the installed
      // shop + Admin token. EcoMate number/status are read from the
      // order tag/metafield when the backend has written them.
      if (path === '/proxy/track' && req.method === 'POST') {
        if (!verifyAppProxySignature(url.searchParams, env.SHOPIFY_API_SECRET)) {
          return json(res, 401, { error: 'bad signature' }, { cors: false });
        }
        const shop = url.searchParams.get('shop');
        if (!isValidShopDomain(shop)) return json(res, 400, { error: 'invalid shop' }, { cors: false });
        const entry = registry.get(shop);
        if (!entry?.accessToken) {
          return json(res, 404, { found: false, error: 'app_not_connected' }, { cors: false });
        }
        const body = parseJson(await readBody(req));
        const ip = clientIpFrom({ forwardedFor: req.headers['x-forwarded-for'], remoteAddress: req.socket?.remoteAddress });
        const phoneKey = normalizeBdPhone(body.phone ?? '') ?? 'invalid';
        for (const [limiter, key] of [[trackIpLimit, `${shop}:ip:${ip}`], [trackPhoneLimit, `${shop}:phone:${phoneKey}`]]) {
          const limit = limiter.check(key);
          if (!limit.allowed) {
            return json(res, 429, { found: false, error: 'rate_limited' },
              { cors: false, headers: { 'retry-after': String(Math.ceil(limit.retryAfterMs / 1000)), 'cache-control': 'no-store' } });
          }
        }
        const out = await lookupOrderTracking({
          shop, accessToken: entry.accessToken,
          orderNumber: body.orderNumber, phone: body.phone, fetchImpl,
        });
        return json(res, out.status, out.body, { cors: false, headers: { 'cache-control': 'no-store' } });
      }

      return json(res, 404, { error: 'not found' });
    } catch (err) {
      if (err instanceof AuthError || err instanceof SettingsError) {
        return json(res, err.status, { error: err.message, code: err.code }, { cors: false });
      }
      return json(res, 500, { error: String(err?.message ?? err) });
    }
  }

  return { handle, registry, syncShop, getConfig };
}

export function createDefaultApp(env = process.env) {
  const registry = new ShopRegistry({
    file: env.SHOP_REGISTRY_FILE || './data/shops.enc.json',
    key: env.SHOP_REGISTRY_KEY, // throws with instructions when missing/invalid
  });
  return createApp({ registry, env });
}

let defaultApp = null;
/** Back-compat entry point; builds the durable default app on first use. */
export async function handle(req, res) {
  defaultApp ??= createDefaultApp();
  return defaultApp.handle(req, res);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const app = createDefaultApp();
    const port = Number(process.env.PORT) || 3000;
    createServer(app.handle).listen(port, () => console.log(`ecomate-shopify-app listening on ${port}`));
    const syncMs = Number(process.env.SYNC_INTERVAL_MS) || 6 * 60 * 60_000;
    if (syncMs > 0) setInterval(() => {
      for (const entry of app.registry.list().map((s) => app.registry.get(s))) if (entry.ecomate && entry.accessToken) app.syncShop(entry).catch(() => {});
    }, syncMs).unref();
  } catch (err) {
    console.error(`ecomate-shopify-app failed to start: ${err.message}`);
    process.exit(1);
  }
}
