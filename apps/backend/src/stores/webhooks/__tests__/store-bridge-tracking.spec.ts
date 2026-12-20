/**
 * Store bridge Phase 2 — signed tracking ingestion + config endpoint.
 *
 * Covers: HMAC auth (incl. cross-route transplant resistance), generic
 * 401s, the external-site model (site-sent Purchase acknowledged +
 * dropped — EcoMate sends Purchase only; pre-purchase events captured),
 * BR-24 external-store gating (Refund), entitlement provider filtering,
 * canonical Refund dedup identity, opt-out, event-time window, and
 * config credential shapes (canonical serverCredentials + Woo platforms.*
 * mirror, entitled+enabled only).
 */
import { createHash, createHmac } from 'crypto';
import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { StoreBridgeController } from '../store-bridge.controller';
import {
  StoreBridgeTrackingService,
  buildPhoneBlocklistSnapshot,
  canonicalBdPhone,
} from '../store-bridge-tracking.service';
import { isStoreWebhookPath } from '../../raw-body-capture';
import { runWithTenant } from '../../../tenancy/tenant-context';

const TENANT = '11111111-1111-4111-8111-111111111111';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 't', status: 'ACTIVE' }, fn);
function fakeDb(query: (sql: string, params: any[]) => Promise<any[]>) {
  return {
    withTenant: async (_t: string, fn: any) => fn({ query }),
  } as any;
}

const SECRET = 'bridge-secret-for-tests';
const STORE_ID = 'store-1';

function sign(message: string): string {
  return createHmac('sha256', SECRET).update(message).digest('hex');
}
function nowTs(): string {
  return String(Math.floor(Date.now() / 1000));
}

function makeService(overrides: Record<string, any> = {}) {
  const prisma: any = {
    systemSetting: {
      findFirst: jest.fn(async ({ where }: any) =>
        where.key === 'tracking_send_external_store_orders'
          ? { value: 'true' }
          : null,
      ),
    },
    order: { findFirst: jest.fn(async () => null) },
    blockSettings: { findFirst: jest.fn(async () => null) },
    ...overrides.prisma,
  };
  const capture: any = {
    capture: jest.fn(async () => ({
      status: 'CAPTURED',
      snapshotId: 'snap-1',
    })),
    ...overrides.capture,
  };
  const settings: any = {
    buildConfigSnapshot: jest.fn(async () => ({
      enabledProviders: ['meta', 'tiktok'],
      destinations: [
        { provider: 'meta', destinationId: 'default', pixelId: '111' },
      ],
      currency: 'BDT',
    })),
    getMetaDestinations: jest.fn(async () => [
      {
        id: 'default',
        label: 'Main',
        pixelId: '111',
        accessToken: 'META-SECRET-TOKEN',
        enabled: true,
        browserPixelEnabled: true,
        mode: 'instant',
      },
    ]),
    isEnabled: jest.fn(async () => true),
    get: jest.fn(
      async (key: string) =>
        (
          ({
            tracking_tiktok_pixel_code: 'TTPIXEL',
            tracking_tiktok_access_token: 'TT-SECRET-TOKEN',
            tracking_google_ads_conversion_id: 'AW-123',
            tracking_google_ads_conversion_label: 'PURCHASE-LABEL',
            tracking_google_ads_label_page_view: 'PV-LABEL',
            tracking_google_ads_label_add_to_cart: 'ATC-LABEL',
            // Copy-pasted Purchase label + invalid token: both must drop.
            tracking_google_ads_label_view_content: 'PURCHASE-LABEL',
            tracking_google_ads_label_search: 'bad label!',
          }) as Record<string, string>
        )[key] ?? null,
    ),
    getPublicPlatforms: jest.fn(async () => ({
      ga4: { measurementId: 'G-ABC123' },
      clarity: null,
    })),
    getGa4ServerConfig: jest.fn(async () => ({
      enabled: true,
      measurementId: 'G-ABC123',
      apiSecret: 'GA4-SECRET',
    })),
    isEnabledOrDefault: jest.fn(async () => false),
    ...overrides.settings,
  };
  const context: any = {
    upsertContext: jest.fn(async () => undefined),
    ...overrides.context,
  };
  const featureFlags: any = overrides.featureFlags ?? {
    canUse: jest.fn(() => true),
  };
  const blockedEntries =
    overrides.blockedPhones !== undefined
      ? {
          listBlockedPhones: jest.fn(async () => overrides.blockedPhones),
        }
      : undefined;
  const db = fakeDb(async (sql: string, params: any[]) => {
    if (sql.includes('"SystemSetting"')) {
      const row = await prisma.systemSetting.findFirst({
        where: { key: params[1] },
      });
      return row ? [row] : [];
    }
    if (sql.includes('"BlockSettings"')) {
      const row = await prisma.blockSettings.findFirst();
      return row ? [row] : [];
    }
    if (sql.includes('"Order"')) {
      const row = await prisma.order.findFirst({
        where: { idempotencyKey: params[1] },
      });
      return row ? [row] : [];
    }
    return [];
  });
  const service = new StoreBridgeTrackingService(
    capture,
    settings,
    context,
    featureFlags,
    blockedEntries as any,
    db,
  );
  const ingest = service.ingest.bind(service);
  service.ingest = ((...a: any[]) => inTenant(() => ingest(...(a as [string, unknown])))) as any;
  const config = service.config.bind(service);
  service.config = ((...a: any[]) => inTenant(() => config(...(a as [string])))) as any;
  return { service, prisma, capture, settings, context, featureFlags };
}

function makeController(
  service: StoreBridgeTrackingService,
  overrides: Record<string, any> = {},
) {
  const prisma: any = {
    store: {
      findUnique: jest.fn(async () => ({
        id: STORE_ID,
        kind: 'WOOCOMMERCE',
        status: 'CONNECTED',
      })),
    },
    ...overrides.prisma,
  };
  const stores: any = {
    loadSecrets: jest.fn(async () => ({ webhookSecret: SECRET })),
  };
  const db = fakeDb(async (sql: string) => {
    if (sql.includes('"Store"')) {
      const row = await prisma.store.findUnique();
      return row ? [{ kind: row.kind, status: row.status }] : [];
    }
    return [];
  });
  const resolver: any = {
    resolveStore: jest.fn(async () => ({ tenantId: TENANT })),
  };
  const controller = new StoreBridgeController(
    stores,
    { findOrderBlockedIp: jest.fn(), findBlockedPhone: jest.fn() } as any,
    { isPhoneBlocked: jest.fn() } as any,
    resolver,
    service,
    undefined,
    db,
  );
  return { controller, prisma, stores };
}

const addToCartBody = {
  eventName: 'add_to_cart',
  eventId: 'atc_woo_123',
  ctxId: 'ctx-1',
  customData: { value: 1500, currency: 'bdt', content_ids: ['sku-1'] },
  userData: { email: 'a@example.com', phone: '01700000000', fbp: 'fb.1.2.3' },
};

const refundBody = {
  eventName: 'refund',
  eventId: 'refund_woo_123',
  externalOrderId: '123',
  customData: { value: 1500, currency: 'bdt', content_ids: ['sku-1'] },
  userData: { email: 'a@example.com', phone: '01700000000', fbp: 'fb.1.2.3' },
};

const purchaseBody = {
  eventName: 'purchase',
  eventId: 'purchase_woo_123',
  externalOrderId: '123',
  customData: { value: 1500, currency: 'bdt', content_ids: ['sku-1'] },
  userData: { email: 'a@example.com', phone: '01700000000', fbp: 'fb.1.2.3' },
};

describe('bridge tracking ingestion auth', () => {
  it('accepts a correctly signed raw body and captures via the pipeline', async () => {
    const { service, capture } = makeService();
    const { controller } = makeController(service);
    const raw = Buffer.from(JSON.stringify(addToCartBody));
    const ts = nowTs();
    const sig = createHmac('sha256', SECRET)
      .update(`${STORE_ID}.${ts}.`)
      .update(raw)
      .digest('hex');
    const res = await controller.trackingEvent(STORE_ID, ts, sig, {
      rawBody: raw,
    });
    expect(res).toEqual({
      accepted: true,
      status: 'CAPTURED',
      eventId: 'atc_woo_123',
    });
    const input = capture.capture.mock.calls[0][0];
    expect(input.eventType).toBe('AddToCart');
    expect(input.orderId).toBeUndefined();
    expect(input.configSnapshot.source).toBe('external_store');
    expect(input.configSnapshot.enabledProviders).toEqual(['meta', 'tiktok']);
    expect(input.payload.currency).toBe('BDT');
    expect(input.payload.content_ids).toEqual(['sku-1']);
  });

  it('site-sent Purchase is acknowledged and dropped, never captured (EcoMate sends Purchase only)', async () => {
    const { service, capture } = makeService();
    const res = await service.ingest(STORE_ID, purchaseBody);
    expect(res).toEqual({
      accepted: false,
      status: 'purchase_sent_by_ecomate_only',
      eventId: 'purchase_woo_123',
    });
    expect(capture.capture).not.toHaveBeenCalled();
  });

  it('rejects a tampered body, a stale timestamp and a missing raw body with generic 401', async () => {
    const { service } = makeService();
    const { controller } = makeController(service);
    const raw = Buffer.from(JSON.stringify(purchaseBody));
    const ts = nowTs();
    const sig = createHmac('sha256', SECRET)
      .update(`${STORE_ID}.${ts}.`)
      .update(raw)
      .digest('hex');
    const tampered = Buffer.from(
      JSON.stringify({ ...purchaseBody, customData: { value: 1 } }),
    );
    await expect(
      controller.trackingEvent(STORE_ID, ts, sig, { rawBody: tampered }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    const stale = String(Math.floor(Date.now() / 1000) - 3600);
    const staleSig = createHmac('sha256', SECRET)
      .update(`${STORE_ID}.${stale}.`)
      .update(raw)
      .digest('hex');
    await expect(
      controller.trackingEvent(STORE_ID, stale, staleSig, { rawBody: raw }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(
      controller.trackingEvent(STORE_ID, ts, sig, {}),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('a contact-check signature cannot be transplanted onto config or tracking', async () => {
    const { service } = makeService();
    const { controller } = makeController(service);
    const ts = nowTs();
    const contactSig = sign(`01700000000.1.2.3.4.${ts}`);
    await expect(
      controller.config(STORE_ID, ts, contactSig),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    const raw = Buffer.from(JSON.stringify(purchaseBody));
    await expect(
      controller.trackingEvent(STORE_ID, ts, contactSig, { rawBody: raw }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('raw-body capture is scoped to the exact bridge tracking route', () => {
    expect(
      isStoreWebhookPath('/api/store-bridge/v1/tracking/events?storeId=x'),
    ).toBe(true);
    expect(isStoreWebhookPath('/api/store-bridge/v1/contact-check')).toBe(
      false,
    );
    expect(isStoreWebhookPath('/api/store-bridge/v1/config')).toBe(false);
    expect(isStoreWebhookPath('/api/tracking/events')).toBe(false);
  });
});

describe('bridge tracking gating + dedup identity', () => {
  it('BR-24: refund is skipped (not captured) while external-store tracking is off; purchase drops regardless', async () => {
    const { service, capture } = makeService({
      prisma: {
        systemSetting: { findFirst: jest.fn(async () => null) },
        order: { findFirst: jest.fn(async () => null) },
        blockSettings: { findFirst: jest.fn(async () => null) },
      },
    });
    const res = await service.ingest(STORE_ID, refundBody);
    expect(res).toEqual({
      accepted: false,
      status: 'external_store_tracking_disabled',
      eventId: 'refund_woo_123',
    });
    const purchase = await service.ingest(STORE_ID, purchaseBody);
    expect(purchase.status).toBe('purchase_sent_by_ecomate_only');
    expect(capture.capture).not.toHaveBeenCalled();
  });

  it('pre-order events are not BR-24 gated', async () => {
    const { service, capture } = makeService({
      prisma: {
        systemSetting: { findFirst: jest.fn(async () => null) },
        order: { findFirst: jest.fn(async () => null) },
        blockSettings: { findFirst: jest.fn(async () => null) },
      },
    });
    const res = await service.ingest(STORE_ID, {
      eventName: 'add_to_cart',
      eventId: 'atc_1',
      ctxId: 'ctx-1',
      customData: { value: 100, currency: 'BDT' },
      userData: { fbp: 'fb.1.2.3', url: 'https://shop.example/p/1' },
    });
    expect(res.accepted).toBe(true);
    expect(capture.capture).toHaveBeenCalledTimes(1);
  });

  it('canonicalises refund to the EcoMate order identity when already ingested', async () => {
    const { service, capture, prisma } = makeService();
    prisma.order.findFirst.mockResolvedValue({ id: 'order-uuid-1' });
    const res = await service.ingest(STORE_ID, refundBody);
    expect(res.eventId).toBe('refund_order-uuid-1');
    const input = capture.capture.mock.calls[0][0];
    expect(input.orderId).toBe('order-uuid-1');
    expect(prisma.order.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { idempotencyKey: `store:${STORE_ID}:order:123` },
      }),
    );
  });

  it('entitlement filter drops unentitled providers; none left → no snapshot', async () => {
    const { service, capture } = makeService({
      featureFlags: {
        canUse: jest.fn((k: string) => k === 'integration_tiktok'),
      },
    });
    await service.ingest(STORE_ID, refundBody);
    expect(
      capture.capture.mock.calls[0][0].configSnapshot.enabledProviders,
    ).toEqual(['tiktok']);

    const none = makeService({
      featureFlags: { canUse: jest.fn(() => false) },
    });
    const res = await none.service.ingest(STORE_ID, refundBody);
    expect(res.status).toBe('no_eligible_provider');
    expect(none.capture.capture).not.toHaveBeenCalled();
  });

  it('opt-out and stale eventTime are acknowledged without capture', async () => {
    const { service, capture } = makeService();
    const opted = await service.ingest(STORE_ID, {
      ...refundBody,
      consent: { trackingOptOut: true },
    });
    expect(opted.status).toBe('opted_out');
    const stale = await service.ingest(STORE_ID, {
      ...refundBody,
      eventTime: Math.floor(Date.now() / 1000) - 8 * 24 * 3600,
    });
    expect(stale.status).toBe('event_time_out_of_window');
    expect(capture.capture).not.toHaveBeenCalled();
  });

  it('requires deterministic eventId and known eventName', async () => {
    const { service } = makeService();
    await expect(
      service.ingest(STORE_ID, { eventName: 'purchase', externalOrderId: '1' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.ingest(STORE_ID, { eventName: 'bogus', eventId: 'x1' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.ingest(STORE_ID, { eventName: 'refund', eventId: 'r1' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    // Purchase drops before the externalOrderId check (EcoMate-only send).
    const dropped = await service.ingest(STORE_ID, {
      eventName: 'purchase',
      eventId: 'p1',
    });
    expect(dropped.status).toBe('purchase_sent_by_ecomate_only');
  });
});

describe('bridge config endpoint', () => {
  it('emits canonical serverCredentials AND Woo platforms.* token shape', async () => {
    const { service } = makeService();
    const { controller } = makeController(service);
    const ts = nowTs();
    const res: any = await controller.config(
      STORE_ID,
      ts,
      sign(`config.${STORE_ID}.${ts}`),
    );
    expect(res.platforms.meta.pixelIds).toEqual(['111']);
    expect(res.platforms.tiktok.pixelCode).toBe('TTPIXEL');
    expect(res.platforms.ga4.measurementId).toBe('G-ABC123');
    expect(res.serverEvents.externalStoreOrders).toBe(true);
    expect(res.externalTracking.suppressPurchaseOnSite).toBe(true);
    // Canonical shape (Shopify app / future consumers).
    expect(res.serverCredentials.meta).toEqual([
      { pixelId: '111', accessToken: 'META-SECRET-TOKEN' },
    ]);
    expect(res.serverCredentials.tiktok).toEqual({
      pixelCode: 'TTPIXEL',
      accessToken: 'TT-SECRET-TOKEN',
    });
    expect(res.serverCredentials.ga4.apiSecret).toBe('GA4-SECRET');
    expect(res.serverCredentials.googleAds).toEqual({
      conversionId: 'AW-123',
      conversionLabel: 'PURCHASE-LABEL',
      // Per-event pre-purchase labels from tracking_google_ads_label_*
      // settings; the Purchase-label copy and invalid token dropped.
      labels: { page_view: 'PV-LABEL', add_to_cart: 'ATC-LABEL' },
    });
    // Woo companion v0.3.0 shape (tokens inside platforms.*).
    expect(res.platforms.meta.destinations).toEqual([
      { pixelId: '111', accessToken: 'META-SECRET-TOKEN' },
    ]);
    expect(res.platforms.tiktok.accessToken).toBe('TT-SECRET-TOKEN');
    expect(res.platforms.ga4.apiSecret).toBe('GA4-SECRET');
    // Google Ads: entitled + conversion id = enabled; conversionLabel
    // is the Purchase label (EcoMate-sent, never a site beacon) and
    // labels carries only pre-purchase per-event labels.
    expect(res.platforms.googleAds).toEqual({
      entitled: true,
      enabled: true,
      conversionId: 'AW-123',
      conversionLabel: 'PURCHASE-LABEL',
      labels: { page_view: 'PV-LABEL', add_to_cart: 'ATC-LABEL' },
    });
    expect(Object.values(res.platforms.googleAds.labels)).not.toContain(
      'PURCHASE-LABEL',
    );
    // The bridge secret itself is never in the payload.
    expect(JSON.stringify(res)).not.toContain(SECRET);
  });

  it('unentitled platforms expose no pixel ids and no credentials', async () => {
    const { service } = makeService({
      featureFlags: { canUse: jest.fn(() => false) },
    });
    const res: any = await service.config(STORE_ID);
    expect(res.platforms.meta).toEqual({
      entitled: false,
      enabled: false,
      pixelIds: [],
      destinations: [],
    });
    expect(res.platforms.tiktok.pixelCode).toBeNull();
    expect(res.platforms.tiktok.accessToken).toBeNull();
    expect(res.platforms.ga4.apiSecret).toBeNull();
    expect(res.platforms.googleAds.enabled).toBe(false);
    expect(res.platforms.googleAds.conversionId).toBeNull();
    expect(res.platforms.googleAds.labels).toEqual({});
    expect(res.serverCredentials).toEqual({
      meta: [],
      tiktok: null,
      ga4: null,
      googleAds: null,
    });
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('META-SECRET-TOKEN');
    expect(serialized).not.toContain('TT-SECRET-TOKEN');
    expect(serialized).not.toContain('GA4-SECRET');
    expect(serialized).not.toContain('ATC-LABEL');
    expect(serialized).not.toContain('PV-LABEL');
    // No blocked-phone lister wired: snapshot is null (unknown), and
    // the synced guard must fail open — never a fabricated empty list.
    expect(res.blocking.phoneBlocklist).toBeNull();
  });

  it('emits companion.cod + companion.thankYou from tenant settings (wordpressCompanion alias identical)', async () => {
    const { service } = makeService({
      prisma: {
        blockSettings: {
          findFirst: jest.fn(async () => ({
            data: {
              wordpressCompanion: {
                orderRestriction: { supportPhone: '01700000000' },
              },
              shopifyCompanion: {
                cod: {
                  mode: 'cod_popup',
                  failClosed: true,
                  districtField: 'required',
                  thanaField: 'optional',
                  upsell: { enabled: true, variantId: 'v9', label: 'Add socks' },
                },
                thankYou: {
                  deliveryGuidance: 'Delivery in 2-3 days.',
                  trackingUrlTemplate: 'https://example.com/track/{order}',
                  upsells: [{ title: 'Socks', url: '/products/socks' }],
                },
              },
            },
          })),
        },
      },
    });
    const res: any = await service.config(STORE_ID);
    expect(res.companion.cod).toEqual({
      mode: 'cod_popup',
      popupEnabled: true,
      nativeEnabled: false,
      failClosed: true,
      districtField: 'required',
      thanaField: 'optional',
      upsell: { enabled: true, variantId: 'v9', label: 'Add socks' },
    });
    expect(res.companion.thankYou.deliveryGuidance).toBe(
      'Delivery in 2-3 days.',
    );
    expect(res.companion.thankYou.trackingUrlTemplate).toBe(
      'https://example.com/track/{order}',
    );
    expect(res.companion.thankYou.upsells).toHaveLength(1);
    // Support phone falls back to the order-restriction phone.
    expect(res.companion.thankYou.supportPhone).toBe('01700000000');
    expect(res.wordpressCompanion).toEqual(res.companion);
  });

  it('companion cod/thankYou carry safe defaults when the tenant configured none', async () => {
    const { service } = makeService();
    const res: any = await service.config(STORE_ID);
    expect(res.companion.cod.mode).toBe('both');
    expect(res.companion.cod.failClosed).toBe(false);
    expect(res.companion.thankYou.enabled).toBe(true);
    expect(res.companion.thankYou.deliveryGuidance).toBe('');
    expect(res.companion.thankYou.upsells).toEqual([]);
  });

  it('emits a hashed, expiring phone-blocklist snapshot (no plaintext)', async () => {
    const { service } = makeService({
      blockedPhones: [
        '01712345678',
        '+880 1812-345678',
        '01712345678', // duplicate collapses
        'not-a-phone', // skipped, never hashed into the snapshot
      ],
    });
    const res: any = await service.config(STORE_ID);
    const snap = res.blocking.phoneBlocklist;
    const sha = (v: string) => createHash('sha256').update(v).digest('hex');
    expect(snap.version).toBe(1);
    expect(snap.algorithm).toBe('sha256');
    expect(snap.phoneHashes).toEqual(
      [sha('+8801712345678'), sha('+8801812345678')].sort(),
    );
    expect(snap.truncated).toBe(false);
    expect(
      Date.parse(snap.expiresAt) - Date.parse(snap.generatedAt),
    ).toBe(72 * 60 * 60 * 1000);
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('01712345678');
    expect(serialized).not.toContain('+8801712345678');
  });
});

describe('phone blocklist snapshot builder', () => {
  it('canonicalises BD forms and rejects non-BD numbers', () => {
    expect(canonicalBdPhone('01712345678')).toBe('+8801712345678');
    expect(canonicalBdPhone('8801712345678')).toBe('+8801712345678');
    expect(canonicalBdPhone('008801712345678')).toBe('+8801712345678');
    expect(canonicalBdPhone('01212345678')).toBeNull();
    expect(canonicalBdPhone('+14155552671')).toBeNull();
    expect(canonicalBdPhone(1712345678)).toBeNull();
  });

  it('caps the snapshot and flags truncation instead of hiding it', () => {
    const phones = Array.from(
      { length: 2005 },
      (_, i) => `017${String(10000000 + i)}`,
    );
    const snap = buildPhoneBlocklistSnapshot(
      phones,
      new Date('2026-12-13T00:00:00.000Z'),
    );
    expect(snap.phoneHashes).toHaveLength(2000);
    expect(snap.truncated).toBe(true);
    expect(snap.expiresAt).toBe('2026-12-16T00:00:00.000Z');
  });
});
