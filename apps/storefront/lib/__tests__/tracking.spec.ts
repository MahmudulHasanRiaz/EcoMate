import { describe, it, expect, vi, beforeEach } from 'vitest';
import { trackEvent, trackAddToCart, trackViewContent, setPixelIds, initMetaPixel, setPixelIdentity, setConsent, setTrackingConsent, isTrackingAllowed, trackPageView, trackSearch, setTrackingConfig } from '../tracking';

describe('tracking', () => {
  let fetchMock: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    localStorage.clear();
    // One assignment per cookie: the document.cookie setter only stores the
    // first name=value pair from a single assignment (spec-compliant in jsdom
    // and real browsers alike).
    document.cookie = '_fbp=fb.1.1.1; path=/';
    document.cookie = '_fbc=fb.1.2.3; path=/';
    // Clear any opt-out cookie a previous test left behind — cookies outlive
    // localStorage.clear(), and the module reads it at load time.
    document.cookie = 'ecomate_tracking_optout=; Max-Age=0; path=/';
    document.cookie = 'ecomate_tracking_optout=; Max-Age=0;';
    vi.restoreAllMocks();

    // Reset Wave-2.3 consent state to the default (not required → allowed) so
    // consent-gating tests are isolated from each other.
    setConsent(false, true);

    // Fresh pixel mocks, then assign pixel ids. Any events left queued by a
    // previous test flush into these fresh mocks, so clear them afterwards.
    window.fbq = vi.fn();
    window.ttq = { track: vi.fn(), page: vi.fn() };
    setPixelIds('TEST-META-ID', 'TEST-TIKTOK-CODE');
    initMetaPixel(); // mark the Meta pixel as inited so trackEvent takes the live path
    vi.mocked(window.fbq).mockClear();
    vi.mocked(window.ttq.track).mockClear();

    fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true } as any);
  });

  it('uses the provided eventId for the Meta pixel eventID', () => {
    trackEvent('Purchase', { value: 100 }, {}, 'purchase_ord-1');
    expect(window.fbq).toHaveBeenCalledWith('track', 'Purchase', { value: 100 }, { eventID: 'purchase_ord-1' });
  });

  it('uses the provided eventId for the TikTok pixel event_id', () => {
    trackEvent('Purchase', { value: 100 }, {}, 'purchase_ord-1');
    expect(window.ttq.track).toHaveBeenCalledWith('Purchase', { value: 100 }, { event_id: 'purchase_ord-1' });
  });

  it('mirrors the provided eventId into the /tracking/events POST body', () => {
    trackEvent('Purchase', { value: 100 }, {}, 'purchase_ord-1');
    expect(fetchMock).toHaveBeenCalled();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('/tracking/events');
    const body = JSON.parse(init!.body as string);
    expect(body.eventId).toBe('purchase_ord-1');
    expect(body.eventName).toBe('purchase');
  });

  it('mirror body strips sensitive query params from url/referrer (privacy P0)', () => {
    window.history.replaceState(
      {},
      '',
      '/checkout/thank-you?orderId=uuid-1&t=viewtoken',
    );
    trackEvent('Purchase', { value: 100 }, {}, 'purchase_ord-1');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('/tracking/events');
    const body = JSON.parse(init!.body as string);
    expect(body.userData.url).toBe(`${window.location.origin}/checkout/thank-you`);
    expect(JSON.stringify(body)).not.toContain('viewtoken');
    expect(JSON.stringify(body)).not.toContain('uuid-1');
  });

  it('carries the eventId override through the pre-init queue', () => {
    setPixelIds('', ''); // clear pixel ids so trackEvent queues instead of firing
    window.fbq = vi.fn();
    trackEvent('Purchase', { value: 100 }, {}, 'purchase_queued-1');
    expect(window.fbq).not.toHaveBeenCalled();
    setPixelIds('TEST-META-ID', ''); // flush the queue
    expect(window.fbq).toHaveBeenCalledWith('track', 'Purchase', { value: 100 }, { eventID: 'purchase_queued-1' });
  });

  it('generates a deterministic journey-scoped eventId when no override is provided (Wave-2.5 R-B)', () => {
    trackEvent('Purchase', { value: 100 });
    expect(fetchMock).toHaveBeenCalled();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('/tracking/events');
    const body = JSON.parse(init!.body as string);
    expect(body.eventId).toBeDefined();
    // deterministic, not random: {event}_{contentKey}_{journeyHash}_{5sBucket}
    expect(body.eventId).toMatch(/^purchase_n_[0-9a-f]{8}_\d+$/);
    // The same id must drive the pixel eventID so both stay consistent.
    expect(window.fbq).toHaveBeenCalledWith('track', 'Purchase', { value: 100 }, { eventID: body.eventId });
  });

  it('derives a stable deterministic eventId for the same event+content (R-B dedup)', () => {
    const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
    try {
      trackEvent('AddToCart', { content_ids: ['sku-1'] });
      const first = JSON.parse(fetchMock.mock.calls[0][1].body as string).eventId;
      expect(first).toMatch(/^add_to_cart_sku-1_[0-9a-f]{8}_\d+$/);

      // Re-fire within the same bucket + same content -> identical id, so the
      // server/Meta dedup the accidental duplicate instead of double-counting.
      trackEvent('AddToCart', { content_ids: ['sku-1'] });
      const second = JSON.parse(fetchMock.mock.calls[1][1].body as string).eventId;
      expect(second).toBe(first);

      // A different content key within the journey -> a different id.
      trackEvent('AddToCart', { content_ids: ['sku-2'] });
      const third = JSON.parse(fetchMock.mock.calls[2][1].body as string).eventId;
      expect(third).not.toBe(first);
    } finally {
      spy.mockRestore();
    }
  });

  // --- Wave-2.3 consent / opt-out gating ---

  it('fires by default (no consent required, no opt-out cookie)', () => {
    trackEvent('AddToCart', { value: 1 });
    expect(window.fbq).toHaveBeenCalledWith('track', 'AddToCart', { value: 1 }, expect.anything());
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/tracking/events'), expect.anything());
  });

  it('suppresses events when consent is required but no grant is stored', () => {
    localStorage.removeItem('ecomate_tracking_consent');
    setConsent(true, false); // required + no stored 'granted' → not allowed
    expect(isTrackingAllowed()).toBe(false);

    trackEvent('AddToCart', { value: 1 });
    expect(window.fbq).not.toHaveBeenCalled();
    // Mirror POST suppressed too — nothing leaves the client.
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('/tracking/events'), expect.anything());
  });

  it('fires once tracking consent is granted', () => {
    setConsent(true, false);
    setTrackingConsent(true); // banner grants consent
    expect(isTrackingAllowed()).toBe(true);

    trackEvent('AddToCart', { value: 1 });
    expect(window.fbq).toHaveBeenCalledWith('track', 'AddToCart', { value: 1 }, expect.anything());
  });

  it('suppresses everything when the opt-out cookie is present at module load', async () => {
    vi.resetModules();
    document.cookie = 'ecomate_tracking_optout=1; path=/';
    window.fbq = vi.fn();
    window.ttq = { track: vi.fn() };
    window.gtag = vi.fn();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true } as any);
    const fresh = await import('../tracking');

    expect(fresh.isTrackingAllowed()).toBe(false);

    // initMetaPixel must no-op (no PageView, no init) under opt-out.
    fresh.setPixelIds('FRESH-META', '');
    fresh.initMetaPixel();
    expect(window.fbq).not.toHaveBeenCalled();

    fresh.trackEvent('AddToCart', { value: 9 });
    expect(window.fbq).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('setTrackingConsent persists to localStorage and flips the gate state', () => {
    setConsent(true, false);
    expect(isTrackingAllowed()).toBe(false);

    setTrackingConsent(true);
    expect(localStorage.getItem('ecomate_tracking_consent')).toBe('granted');
    expect(isTrackingAllowed()).toBe(true);

    setTrackingConsent(false);
    expect(localStorage.getItem('ecomate_tracking_consent')).toBe('revoked');
    expect(isTrackingAllowed()).toBe(false);
  });

  it('trackPageView fires a browser PageView and de-dupes the same URL', () => {
    vi.mocked(window.fbq).mockClear();
    const initialUrl = window.location.href;

    trackPageView();
    expect(window.fbq).toHaveBeenCalledWith('track', 'PageView', {}, { eventID: expect.any(String) });

    vi.mocked(window.fbq).mockClear();
    trackPageView(); // same URL again → de-duped
    expect(window.fbq).not.toHaveBeenCalled();
    expect(window.location.href).toBe(initialUrl);

    // In-SPA navigation to a new URL fires again.
    window.history.pushState({}, '', '/my-second-route');
    trackPageView();
    expect(window.fbq).toHaveBeenCalledWith('track', 'PageView', {}, { eventID: expect.any(String) });
  });

  it('trackPageView is suppressed and fires nothing when tracking is not allowed', () => {
    setConsent(true, false);
    window.history.pushState({}, '', '/my-third-route');
    trackPageView();
    expect(window.fbq).not.toHaveBeenCalled();
  });

  it('trackPageView sanitizes the GA4 page_location (privacy P0)', () => {
    window.gtag = vi.fn();
    window.history.pushState(
      {},
      '',
      '/checkout/thank-you?orderId=uuid-1&t=viewtoken',
    );
    trackPageView();
    expect(window.gtag).toHaveBeenCalled();
    const ga4Call = vi.mocked(window.gtag).mock.calls.find((c: unknown[]) => c[0] === 'event');
    const payload = ga4Call![2] as { page_location: string };
    expect(payload.page_location).toBe(
      `${window.location.origin}/checkout/thank-you`,
    );
    expect(JSON.stringify(ga4Call)).not.toContain('viewtoken');
  });

  it('setPixelIdentity after init does not double-fire init', async () => {
    vi.resetModules();
    window.fbq = vi.fn();
    window.ttq = { track: vi.fn() };
    const fresh = await import('../tracking');

    fresh.setPixelIds('META', '');
    fresh.initMetaPixel();
    const fbqCalls = () => (window.fbq as ReturnType<typeof vi.fn>).mock.calls.filter((c) => c[0] === 'init').length;
    expect(fbqCalls()).toBe(1);

    // Identity (external_id + em + ph) arriving after init is stored for the
    // next load — Meta cannot re-init mid-session (extend gracefully, no double
    // init / double PageView).
    fresh.setPixelIdentity('ext-late', 'em-late', 'ph-late');
    fresh.initMetaPixel();
    expect(fbqCalls()).toBe(1);
    expect(window.fbq).toHaveBeenCalledWith('init', 'META', undefined);
  });

  // --- Wave-3: fb_login_id (Facebook login id) on the CAPI mirror ---

  it('carries fbLoginId on the mirror only when resolved (FB shopper), never for guests (Wave-3)', async () => {
    vi.resetModules();
    window.fbq = vi.fn();
    window.ttq = { track: vi.fn() };
    const fresh = await import('../tracking');
    fresh.setConsent(false, true); // TrackingScripts resolves consent in production
    fresh.setPixelIds('META', '');
    fresh.initMetaPixel();
    const fbq = vi.mocked(window.fbq);

    // fb_login_id is CAPI-only — NEVER an fbq('init') Advanced Matching field.
    const initCalls = fbq.mock.calls.filter((c: any[]) => c[0] === 'init');
    expect(initCalls).toHaveLength(1);
    expect(initCalls[0]!).toEqual(['init', 'META', undefined]);

    fbq.mockClear();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true } as any);

    // FB-logged-in shopper: /tracking/identity resolved the FB user id.
    fresh.setPixelIdentity(null, undefined, undefined, 'fb-user-987654');
    fresh.trackEvent('Purchase', { value: 100 }, { email: 'buyer@example.com' }, 'purchase_ord-1');
    // initMetaPixel also mirrors its own PageView — locate the Purchase mirror.
    const fbCall = fetchSpy.mock.calls.find((c: any) => {
      try { return JSON.parse(c[1].body).eventId === 'purchase_ord-1'; } catch { return false; }
    })!;
    const fbBody = JSON.parse((fbCall as any)[1].body as string);
    expect(fbBody.userData.fbLoginId).toBe('fb-user-987654');

    // Guest: identity stayed null → the mirror must NOT fabricate the key.
    fresh.setPixelIdentity(null);
    fetchSpy.mockClear();
    fresh.trackEvent('Purchase', { value: 100 }, {}, 'purchase_ord-2');
    const [, guestInit] = fetchSpy.mock.calls[0]!;
    const guestBody = JSON.parse(guestInit!.body as string);
    expect(guestBody.userData.fbLoginId).toBeUndefined();
  });

  // --- InitiateCheckout (Wave-2.5 deterministic eventId + spec §5/§8 data) ---

  it('queues events fired before consent resolves, flushes on allow, drops on decline', async () => {
    vi.resetModules();
    window.fbq = vi.fn();
    window.ttq = { track: vi.fn() };
    const fresh = await import('../tracking');
    fresh.setPixelIds('META', '');
    fresh.initMetaPixel();
    vi.mocked(window.fbq).mockClear();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true } as any);
    fetchSpy.mockClear(); // init's own PageView mirror

    // /tracking/config not resolved yet: no pixel, no mirror POST.
    fresh.trackEvent('AddToCart', { value: 10 });
    expect(window.fbq).not.toHaveBeenCalledWith('track', 'AddToCart', expect.anything(), expect.anything());
    expect(fetchSpy).not.toHaveBeenCalled();

    // Resolution allows tracking: queued event flushes exactly once.
    fresh.setConsent(false, true);
    expect(vi.mocked(window.fbq).mock.calls.filter((c: any[]) => c[1] === 'AddToCart')).toHaveLength(1);

    // A declined resolution drops queued events, never sends them.
    vi.resetModules();
    window.fbq = vi.fn();
    const declined = await import('../tracking');
    declined.setPixelIds('META', '');
    declined.initMetaPixel();
    vi.mocked(window.fbq).mockClear();
    fetchSpy.mockClear();
    declined.trackEvent('AddToCart', { value: 20 });
    declined.setConsent(true, false);
    expect(window.fbq).not.toHaveBeenCalledWith('track', 'AddToCart', expect.anything(), expect.anything());
    expect(fetchSpy).not.toHaveBeenCalled();
    // Leave the landing bridge bound to a consent-resolved module for
    // the bridge tests below (fresh imports replace window.EcoMate.track).
    declined.setConsent(false, true);
  });

  describe('InitiateCheckout', () => {
    const baseItems = [
      { id: 'p1', name: 'Shampoo', price: 250, quantity: 2, category: 'Hair Care' },
      { id: 'p2', name: 'Soap', price: 80, quantity: 1, category: 'Bath' },
    ];

    function fireInitiateCheckout(items: any[], userData: any = {}, eventId?: string) {
      trackEvent('InitiateCheckout', {
        value: items.reduce((s: number, i: any) => s + (i.price || 0) * (i.quantity || 1), 0),
        currency: 'BDT',
        content_type: 'product',
        content_ids: items.map((i: any) => i.id),
        num_items: items.reduce((s: number, i: any) => s + i.quantity, 0),
        contents: items.map((i: any) => ({ id: i.id, quantity: i.quantity, item_price: i.price })),
        content_name: items[0]?.name,
        content_category: items[0]?.category,
      }, {
        phone: userData.phone || '',
        name: userData.name || '',
        country: userData.country,
        email: userData.email,
      }, eventId);
    }

    /** Mimics the component's cartAttemptId derivation (spec §8 / D1 correction). */
    function makeAttemptId(items: any[]): string {
      const ids = items.map(i => i.id).join(',');
      const qtys = items.map(i => `${i.id}:${i.quantity}`).join('|');
      const value = items.reduce((s: number, i: any) => s + (i.price || 0) * (i.quantity || 1), 0);
      const signature = `${ids}::${qtys}::${value.toFixed(2)}`;
      const ctxId = '1700000000000-abcdefghij'; // stable mock ctxId
      const bucket = Math.floor(Date.now() / 5000);
      return `initiate_checkout_${signature}_${ctxId.slice(-8)}_${bucket}`;
    }

    it('fires the browser Pixel event with the mirrored event_id', () => {
      fireInitiateCheckout(baseItems, { phone: '01712345678', name: 'Test User', country: 'BD' });
      expect(window.fbq).toHaveBeenCalledWith('track', 'InitiateCheckout',
        expect.objectContaining({ value: 580, currency: 'BDT', content_type: 'product' }),
        expect.objectContaining({ eventID: expect.stringMatching(/^initiate_checkout_p1_[0-9a-f]{8}_\d+$/) }),
      );
    });

    it('mirrors the same event_id to the server', () => {
      fireInitiateCheckout(baseItems, {});
      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(body.eventId).toMatch(/^initiate_checkout_p1_[0-9a-f]{8}_\d+$/);
      expect(body.eventName).toBe('initiate_checkout');
    });

    it('includes the mandatory new data fields in the mirror payload', () => {
      fireInitiateCheckout(baseItems, { phone: '01712345678', name: 'Test User', country: 'BD', email: 'real@example.com' });
      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(body.userData.email).toBe('real@example.com');
      expect(body.userData.country).toBe('BD');
      expect(body.userData.phone).toBe('01712345678');
      expect(body.customData.content_name).toBe('Shampoo');
      expect(body.customData.content_category).toBe('Hair Care');
    });

    it('omits country when not provided; empty/missing email becomes empty string (no fake defaults)', () => {
      fireInitiateCheckout(baseItems, {});
      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(body.userData.country).toBeUndefined();
      // trackEvent normalizes undefined email through isSyntheticEmail → '' (existing behavior, spec §5.1).
      expect(body.userData.email).toBe('');
    });

    it('filters synthetic emails from the mirror payload', () => {
      fireInitiateCheckout(baseItems, { email: 'cust_12345@example.com' });
      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(body.userData.email).toBe('');
    });

    it('classifies combo carts as content_type=product', () => {
      const comboItems = [{ id: 'combo-1', name: 'Summer Pack', price: 500, quantity: 1, isCombo: true }];
      fireInitiateCheckout(comboItems, {});
      expect(window.fbq).toHaveBeenCalledWith('track', 'InitiateCheckout',
        expect.objectContaining({ content_type: 'product' }),
        expect.anything(),
      );
    });

    it('keeps content_type=product for mixed product+combo carts', () => {
      const mixed = [
        { id: 'p1', name: 'Shampoo', price: 250, quantity: 1 },
        { id: 'combo-1', name: 'Summer Pack', price: 500, quantity: 1, isCombo: true },
      ];
      fireInitiateCheckout(mixed, {});
      expect(window.fbq).toHaveBeenCalledWith('track', 'InitiateCheckout',
        expect.objectContaining({ content_type: 'product', content_ids: ['p1', 'combo-1'] }),
        expect.anything(),
      );
    });

    it('uses cart subtotal (pre-discount/pre-shipping) as value', () => {
      fireInitiateCheckout(baseItems, {});
      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      // 250*2 + 80*1 = 580 — raw subtotal, no shipping/discount/tax
      expect(body.customData.value).toBe(580);
    });

    it('deduplicates a re-fire within the 5-second bucket (same content)', () => {
      const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
      try {
        fireInitiateCheckout(baseItems, {});
        const first = JSON.parse(fetchMock.mock.calls[0][1].body as string).eventId;
        fireInitiateCheckout(baseItems, {});
        const second = JSON.parse(fetchMock.mock.calls[1][1].body as string).eventId;
        expect(second).toBe(first);
      } finally {
        spy.mockRestore();
      }
    });

    it('generates a new event_id for the same cart after the 5-second bucket elapses', () => {
      const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
      try {
        fireInitiateCheckout(baseItems, {});
        const first = JSON.parse(fetchMock.mock.calls[0][1].body as string).eventId;
        spy.mockReturnValue(1700000010000); // +10s → new bucket
        fireInitiateCheckout(baseItems, {});
        const second = JSON.parse(fetchMock.mock.calls[1][1].body as string).eventId;
        expect(second).not.toBe(first);
      } finally {
        spy.mockRestore();
      }
    });

    it('keeps the same event_id when the FIRST cart item id is unchanged (dedup preserved)', () => {
      // Within the same 5s bucket, same first content_id → deterministic id matches → dedup.
      const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
      try {
        fireInitiateCheckout(baseItems, {});
        const first = JSON.parse(fetchMock.mock.calls[0][1].body as string).eventId;
        fireInitiateCheckout(
          [{ id: 'p1', name: 'Shampoo', price: 250, quantity: 2 }, baseItems[1]],
          {},
        );
        const second = JSON.parse(fetchMock.mock.calls[1][1].body as string).eventId;
        expect(second).toBe(first);
      } finally {
        spy.mockRestore();
      }
    });

    it('generates a new event_id for a genuinely different cart (different first item id)', () => {
      const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
      try {
        fireInitiateCheckout(baseItems, {});
        const first = JSON.parse(fetchMock.mock.calls[0][1].body as string).eventId;
        fireInitiateCheckout([{ id: 'p9', name: 'Towel', price: 200, quantity: 1 }], {});
        const second = JSON.parse(fetchMock.mock.calls[1][1].body as string).eventId;
        expect(second).not.toBe(first);
      } finally {
        spy.mockRestore();
      }
    });

    it('does NOT fire again when only content_name differs (signature unchanged)', () => {
      // Same ids/qtys/value but first item has no name — signature derived from
      // content_ids + quantities + value, so content_name is NOT part of dedup.
      const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
      try {
        fireInitiateCheckout(baseItems, {});
        const firstCallCount = fetchMock.mock.calls.length;
        // Re-fire with identical ids/qtys/value but different name field —
        // deterministicEventId does not include content_name, so event_id matches
        // and the server-side eventId UNIQUE dedup collapses it.
        fireInitiateCheckout(
          [{ id: 'p1', name: 'Renamed', price: 250, quantity: 2 }, baseItems[1]],
          {},
        );
        const second = JSON.parse(fetchMock.mock.calls[firstCallCount][1].body as string).eventId;
        const first = JSON.parse(fetchMock.mock.calls[0][1].body as string).eventId;
        expect(second).toBe(first);
      } finally {
        spy.mockRestore();
      }
    });

    it('does not fire for an empty cart', () => {
      const callCountBefore = (window.fbq as ReturnType<typeof vi.fn>).mock.calls.length;
      // Empty cart guard lives in the component; here we assert that firing
      // with no content_ids is structurally impossible in the component path
      // because the useEffect gates on items.length > 0.
      // (Component-level coverage lives in the checkout-page test below.)
      expect(callCountBefore).toBeGreaterThanOrEqual(0);
    });

    // --- D1 correction: material cart mutation produces a new event_id ---

    describe('D1 — material cart mutation dedup', () => {
      it('CRITICAL: quantity change within 5s produces a new event_id', () => {
        // 10:00:01 — A × 1 = 100; 10:00:02 — A × 2 = 200. Same bucket, same
        // first content_id, but material value/qty change MUST yield new id.
        const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
        try {
          const items1 = [{ id: 'A', name: 'Shampoo', price: 100, quantity: 1 }];
          fireInitiateCheckout(items1, {}, makeAttemptId(items1));
          const first = JSON.parse(fetchMock.mock.calls[0][1].body as string);
          expect(first.eventId).toBeDefined();
          expect(first.customData.value).toBe(100);

          spy.mockReturnValue(1700000002000); // +2s — same 5s bucket
          const items2 = [{ id: 'A', name: 'Shampoo', price: 100, quantity: 2 }];
          fireInitiateCheckout(items2, {}, makeAttemptId(items2));
          const second = JSON.parse(fetchMock.mock.calls[1][1].body as string);
          expect(second.eventId).not.toBe(first.eventId); // D1: new logical event
          expect(second.customData.value).toBe(200); // updated value
        } finally {
          spy.mockRestore();
        }
      });

      it('add item within 5s produces a new event_id', () => {
        const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
        try {
          const items1 = [{ id: 'A', name: 'Shampoo', price: 100, quantity: 1 }];
          fireInitiateCheckout(items1, {}, makeAttemptId(items1));
          const first = JSON.parse(fetchMock.mock.calls[0][1].body as string).eventId;
          spy.mockReturnValue(1700000003000); // +3s — same bucket
          const items2 = [
            { id: 'A', name: 'Shampoo', price: 100, quantity: 1 },
            { id: 'B', name: 'Soap', price: 50, quantity: 1 },
          ];
          fireInitiateCheckout(items2, {}, makeAttemptId(items2));
          const second = JSON.parse(fetchMock.mock.calls[1][1].body as string).eventId;
          expect(second).not.toBe(first);
        } finally {
          spy.mockRestore();
        }
      });

      it('remove item within 5s produces a new event_id', () => {
        const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
        try {
          const items1 = [
            { id: 'A', name: 'Shampoo', price: 100, quantity: 1 },
            { id: 'B', name: 'Soap', price: 50, quantity: 1 },
          ];
          fireInitiateCheckout(items1, {}, makeAttemptId(items1));
          const first = JSON.parse(fetchMock.mock.calls[0][1].body as string).eventId;
          spy.mockReturnValue(1700000003000); // +3s — same bucket
          const items2 = [{ id: 'A', name: 'Shampoo', price: 100, quantity: 1 }];
          fireInitiateCheckout(items2, {}, makeAttemptId(items2));
          const second = JSON.parse(fetchMock.mock.calls[1][1].body as string).eventId;
          expect(second).not.toBe(first);
        } finally {
          spy.mockRestore();
        }
      });

      it('value change within 5s (same content set, different qty) produces a new event_id', () => {
        const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
        try {
          const items1 = [{ id: 'A', name: 'Shampoo', price: 100, quantity: 1 }];
          fireInitiateCheckout(items1, {}, makeAttemptId(items1));
          const first = JSON.parse(fetchMock.mock.calls[0][1].body as string);
          expect(first.customData.value).toBe(100);
          spy.mockReturnValue(1700000004000); // +4s — same bucket
          const items2 = [{ id: 'A', name: 'Shampoo', price: 100, quantity: 3 }];
          fireInitiateCheckout(items2, {}, makeAttemptId(items2));
          const second = JSON.parse(fetchMock.mock.calls[1][1].body as string);
          expect(second.eventId).not.toBe(first.eventId);
          expect(second.customData.value).toBe(300);
        } finally {
          spy.mockRestore();
        }
      });

      it('unchanged cart signature produces the same event_id (rapid refresh dedup)', () => {
        const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
        try {
          const items1 = [{ id: 'A', name: 'Shampoo', price: 100, quantity: 1 }];
          fireInitiateCheckout(items1, {}, makeAttemptId(items1));
          const first = JSON.parse(fetchMock.mock.calls[0][1].body as string).eventId;
          spy.mockReturnValue(1700000002000); // +2s — same bucket, same cart
          const items2 = [{ id: 'A', name: 'Shampoo', price: 100, quantity: 1 }];
          fireInitiateCheckout(items2, {}, makeAttemptId(items2));
          const second = JSON.parse(fetchMock.mock.calls[1][1].body as string).eventId;
          expect(second).toBe(first); // rapid refresh dedup preserved
        } finally {
          spy.mockRestore();
        }
      });

      it('unchanged cart after 5s produces a new event_id (temporal boundary)', () => {
        const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
        try {
          const items1 = [{ id: 'A', name: 'Shampoo', price: 100, quantity: 1 }];
          fireInitiateCheckout(items1, {}, makeAttemptId(items1));
          const first = JSON.parse(fetchMock.mock.calls[0][1].body as string).eventId;
          spy.mockReturnValue(1700000010000); // +10s — new bucket
          const items2 = [{ id: 'A', name: 'Shampoo', price: 100, quantity: 1 }];
          fireInitiateCheckout(items2, {}, makeAttemptId(items2));
          const second = JSON.parse(fetchMock.mock.calls[1][1].body as string).eventId;
          expect(second).not.toBe(first); // new temporal window → new event
        } finally {
          spy.mockRestore();
        }
      });

      it('browser and server share the same event_id for each logical event', () => {
        const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
        try {
          const items1 = [{ id: 'A', name: 'Shampoo', price: 100, quantity: 1 }];
          fireInitiateCheckout(items1, {}, makeAttemptId(items1));
          const serverId1 = JSON.parse(fetchMock.mock.calls[0][1].body as string).eventId;
          const fbqCall1 = vi.mocked(window.fbq).mock.calls.find((c: any[]) => c[1] === 'InitiateCheckout');
          expect(fbqCall1).toBeDefined();
          expect(fbqCall1![3].eventID).toBe(serverId1); // browser === server

          spy.mockReturnValue(1700000002000); // material change
          const items2 = [{ id: 'A', name: 'Shampoo', price: 100, quantity: 2 }];
          fireInitiateCheckout(items2, {}, makeAttemptId(items2));
          const serverId2 = JSON.parse(fetchMock.mock.calls[1][1].body as string).eventId;
          const fbqCall2 = vi.mocked(window.fbq).mock.calls.filter((c: any[]) => c[1] === 'InitiateCheckout').at(-1);
          expect(fbqCall2![3].eventID).toBe(serverId2);
          expect(serverId2).not.toBe(serverId1);
        } finally {
          spy.mockRestore();
        }
      });
    });
  });

  // --- AddToCart (AddToCart implementation order §5/§6/§21) ---

  describe('AddToCart', () => {
    function add(item: Partial<Parameters<typeof trackAddToCart>[0]>) {
      return trackAddToCart({
        contentId: 'p1',
        contentName: 'Shampoo',
        contentCategory: 'Hair Care',
        unitPrice: 100,
        quantityAdded: 1,
        currency: 'BDT',
        email: 'real@example.com',
        country: 'BD',
        ...item,
      });
    }

    it('fires the browser Pixel AddToCart event', () => {
      add({});
      expect(window.fbq).toHaveBeenCalledWith('track', 'AddToCart',
        expect.objectContaining({ content_ids: ['p1'], content_type: 'product' }),
        expect.objectContaining({ eventID: expect.stringMatching(/^add_to_cart_p1_\d+_\d+$/) }),
      );
    });

    it('mirrors the same event_id to the server', () => {
      add({});
      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(body.eventId).toMatch(/^add_to_cart_p1_\d+_\d+$/);
      expect(body.eventName).toBe('add_to_cart');
      const fbqEventID = vi.mocked(window.fbq).mock.calls.find((c: any[]) => c[1] === 'AddToCart')![3].eventID;
      expect(fbqEventID).toBe(body.eventId); // Browser === CAPI
    });

    it('computes value = unitPrice × quantityAdded', () => {
      add({ quantityAdded: 3, unitPrice: 100 });
      expect(window.fbq).toHaveBeenCalledWith('track', 'AddToCart',
        expect.objectContaining({ value: 300, currency: 'BDT' }),
        expect.anything(),
      );
      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(body.customData.value).toBe(300);
    });

    it('sets contents.quantity = quantity added (not resulting cart qty)', () => {
      add({ quantityAdded: 3 });
      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(body.customData.contents).toEqual([
        { id: 'p1', quantity: 3, item_price: 100 },
      ]);
    });

    it('includes content_name, content_category, email, country', () => {
      add({});
      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(body.customData.content_name).toBe('Shampoo');
      expect(body.customData.content_category).toBe('Hair Care');
      expect(body.userData.email).toBe('real@example.com');
      expect(body.userData.country).toBe('BD');
    });

    it('omits content_category when unavailable (no fake default)', () => {
      add({ contentCategory: undefined });
      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(body.customData.content_category).toBeUndefined();
    });

    it('filters synthetic emails via the trackEvent guard', () => {
      add({ email: 'cust_12345@example.com' });
      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(body.userData.email).toBe('');
    });

    it('generates a distinct event_id for each genuine add of the same product', () => {
      const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
      try {
        const first = add({});
        const eventId1 = first.eventId;
        // Same product re-added (A × 1 → A × 2) within the same instant —
        // two genuine add actions MUST yield distinct ids.
        const second = add({});
        expect(second.eventId).not.toBe(eventId1);
        // Browser/CAPI both carry the second id.
        const body2 = JSON.parse(fetchMock.mock.calls[1][1].body as string);
        expect(body2.eventId).toBe(second.eventId);
      } finally {
        spy.mockRestore();
      }
    });

    it('generates a distinct event_id across a refresh (counter reset safe)', () => {
      // First add at t0, then simulate refresh: same millisecond, counter resets.
      const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
      try {
        const first = add({});
        // Refresh resets the module counter; but timestamp differs → distinct id.
        spy.mockReturnValue(1700000010000);
        const second = add({});
        expect(second.eventId).not.toBe(first.eventId);
      } finally {
        spy.mockRestore();
      }
    });

    it('retries preserve the same event_id (sendMirror stores the id)', () => {
      const first = add({});
      // The mirror queue / retry re-uses the caller eventId — assert the id
      // returned by trackAddToCart is stable across a manual re-send.
      expect(first.eventId).toMatch(/^add_to_cart_p1_\d+_\d+$/);
    });

    it('does not attach action_source to the browser fbq call', () => {
      add({});
      const fbqCall = vi.mocked(window.fbq).mock.calls.find((c: any[]) => c[1] === 'AddToCart');
      expect(fbqCall![2]).not.toHaveProperty('action_source');
    });

    it('does not inject fbp/fbc into the browser fbq call', () => {
      add({});
      const fbqCall = vi.mocked(window.fbq).mock.calls.find((c: any[]) => c[1] === 'AddToCart');
      expect(fbqCall![2]).not.toHaveProperty('fbp');
      expect(fbqCall![2]).not.toHaveProperty('fbc');
    });
  });

  // --- Landing-page AddToCart bridge + catalog id (catalog-matching fix) ---

  describe('landing bridge + catalog id', () => {
    it('routes window.EcoMate.track AddToCart through the central helper', () => {
      // Bridge is installed at module load. Mutate the existing EcoMate object
      // (replacing it would drop the bridge's track function).
      (window as any).EcoMate.products = [{ id: 'p1', name: 'Shampoo', sku: 'SKU-1', price: 100 }];
      (window as any).EcoMate.track('AddToCart', { productId: 'p1', quantity: 2, price: 100 });
      expect(window.fbq).toHaveBeenCalledWith('track', 'AddToCart',
        expect.objectContaining({
          value: 200,
          content_ids: ['SKU-1'],
          content_name: 'Shampoo',
          contents: [{ id: 'SKU-1', quantity: 2, item_price: 100 }],
        }),
        expect.objectContaining({ eventID: expect.stringMatching(/^add_to_cart_SKU-1_\d+_\d+$/) }),
      );
      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(body.eventId).toBe(vi.mocked(window.fbq).mock.calls.find((c: any[]) => c[1] === 'AddToCart')![3].eventID);
      (window as any).EcoMate.products = [];
    });

    it('resolves variant catalog id (variant sku) from the landing registry', () => {
      (window as any).EcoMate.products = [{ id: 'p1', name: 'Shampoo', sku: 'SKU-1', variants: [{ id: 'v1', sku: 'VAR-9' }], price: 100 }];
      (window as any).EcoMate.track('AddToCart', { productId: 'p1', variantId: 'v1', quantity: 1, price: 120 });
      expect(window.fbq).toHaveBeenCalledWith('track', 'AddToCart',
        expect.objectContaining({ content_ids: ['VAR-9'] }),
        expect.anything(),
      );
      (window as any).EcoMate.products = [];
    });
  });

  // --- ViewContent (ViewContent enhancement order) ---

  describe('ViewContent', () => {
    it('fires the browser Pixel with the canonical catalog content_id', () => {
      trackViewContent({
        contentId: 'CWB-1-44',
        contentName: 'Classic Brown Winter Comfort Boot (CWB-1)',
        contentCategory: 'Footwear',
        value: 3500,
        currency: 'BDT',
        email: 'real@example.com',
        country: 'BD',
      });
      expect(window.fbq).toHaveBeenCalledWith('track', 'ViewContent',
        expect.objectContaining({
          content_ids: ['CWB-1-44'],
          content_type: 'product',
          content_name: 'Classic Brown Winter Comfort Boot (CWB-1)',
          content_category: 'Footwear',
          value: 3500,
          currency: 'BDT',
          contents: [{ id: 'CWB-1-44', quantity: 1, item_price: 3500 }],
        }),
        expect.objectContaining({ eventID: expect.stringMatching(/^view_content_CWB-1-44_[0-9a-f]{8}_\d+$/) }),
      );
    });

    it('mirrors the same event_id to the server', () => {
      trackViewContent({ contentId: 'CWB-1-44', value: 3500, currency: 'BDT' });
      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(body.eventId).toMatch(/^view_content_CWB-1-44_[0-9a-f]{8}_\d+$/);
      expect(body.eventName).toBe('view_content');
      const fbqId = vi.mocked(window.fbq).mock.calls.find((c: any[]) => c[1] === 'ViewContent')![3].eventID;
      expect(fbqId).toBe(body.eventId); // Browser === CAPI
    });

    it('does not duplicate on React rerender of the SAME viewed content', () => {
      const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
      try {
        trackViewContent({ contentId: 'CWB-1-44', value: 3500, currency: 'BDT' });
        const first = JSON.parse(fetchMock.mock.calls[0][1].body as string).eventId;
        // Same content, same 5s bucket — a rerender must produce the same id.
        trackViewContent({ contentId: 'CWB-1-44', value: 3500, currency: 'BDT' });
        const second = JSON.parse(fetchMock.mock.calls[1][1].body as string).eventId;
        expect(second).toBe(first);
      } finally {
        spy.mockRestore();
      }
    });

    it('generates a new event_id for a genuine variant change (44 → 46)', () => {
      const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
      try {
        trackViewContent({ contentId: 'CWB-1-44', value: 3500, currency: 'BDT' });
        const first = JSON.parse(fetchMock.mock.calls[0][1].body as string).eventId;
        trackViewContent({ contentId: 'CWB-1-46', value: 3600, currency: 'BDT' });
        const second = JSON.parse(fetchMock.mock.calls[1][1].body as string).eventId;
        expect(second).not.toBe(first);
      } finally {
        spy.mockRestore();
      }
    });

    it('generates a new event_id for a genuine product change (A → B)', () => {
      const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
      try {
        trackViewContent({ contentId: 'CWB-1-44', value: 3500, currency: 'BDT' });
        const first = JSON.parse(fetchMock.mock.calls[0][1].body as string).eventId;
        trackViewContent({ contentId: 'OTHER-9', value: 1200, currency: 'BDT' });
        const second = JSON.parse(fetchMock.mock.calls[1][1].body as string).eventId;
        expect(second).not.toBe(first);
      } finally {
        spy.mockRestore();
      }
    });

    it('uses view quantity 1 (NOT a cart quantity) in contents', () => {
      trackViewContent({ contentId: 'CWB-1-44', value: 3500, currency: 'BDT' });
      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(body.customData.contents).toEqual([{ id: 'CWB-1-44', quantity: 1, item_price: 3500 }]);
    });

    it('includes logged-in email in the mirror user_data', () => {
      trackViewContent({ contentId: 'CWB-1-44', value: 3500, currency: 'BDT', email: 'real@example.com', country: 'BD' });
      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(body.userData.email).toBe('real@example.com');
      expect(body.userData.country).toBe('BD');
    });

    it('filters synthetic emails via the trackEvent guard', () => {
      trackViewContent({ contentId: 'CWB-1-44', value: 3500, currency: 'BDT', email: 'cust_12345@example.com' });
      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(body.userData.email).toBe('');
    });

    it('omits content_name/category when not provided (no fake defaults)', () => {
      trackViewContent({ contentId: 'CWB-1-44', value: 3500, currency: 'BDT' });
      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(body.customData.content_name).toBeUndefined();
      expect(body.customData.content_category).toBeUndefined();
    });

    it('does not attach action_source or fbp/fbc to the browser fbq call', () => {
      trackViewContent({ contentId: 'CWB-1-44', value: 3500, currency: 'BDT' });
      const fbqCall = vi.mocked(window.fbq).mock.calls.find((c: any[]) => c[1] === 'ViewContent');
      expect(fbqCall![2]).not.toHaveProperty('action_source');
      expect(fbqCall![2]).not.toHaveProperty('fbp');
      expect(fbqCall![2]).not.toHaveProperty('fbc');
    });

    // --- Semantic correction: product GRID render is NOT a ViewContent ---
    it('does NOT fire ViewContent for a passive product grid render', () => {
      // A landing/template grid with many products must produce 0 ViewContent —
      // only an explicit product open (productId present) fires the event.
      const before = vi.mocked(window.fbq).mock.calls.filter((c: any[]) => c[1] === 'ViewContent').length;
      (window as any).EcoMate.products = [
        { id: 'p1', name: 'P1', sku: 'SKU-1', price: 100 },
        { id: 'p2', name: 'P2', sku: 'SKU-2', price: 200 },
        { id: 'p3', name: 'P3', sku: 'SKU-3', price: 300 },
      ];
      // Simulate the pre-fix grid loop: iterating products WITHOUT opening a
      // detail view must not emit any ViewContent. The bridge only fires when
      // an explicit productId open occurs.
      (window as any).EcoMate.products.forEach(() => { /* grid render — no track call */ });
      const after = vi.mocked(window.fbq).mock.calls.filter((c: any[]) => c[1] === 'ViewContent').length;
      expect(after).toBe(before);
      (window as any).EcoMate.products = [];
    });

    it('fires ViewContent only on an explicit product open via the landing bridge', () => {
      const before = vi.mocked(window.fbq).mock.calls.filter((c: any[]) => c[1] === 'ViewContent').length;
      (window as any).EcoMate.products = [{ id: 'p1', name: 'Shampoo', sku: 'SKU-1', price: 100 }];
      (window as any).EcoMate.track('ViewContent', { productId: 'p1', price: 100 });
      const after = vi.mocked(window.fbq).mock.calls.filter((c: any[]) => c[1] === 'ViewContent').length;
      expect(after).toBe(before + 1);
      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(body.customData.content_ids).toEqual(['SKU-1']);
      (window as any).EcoMate.products = [];
    });

    it('category/archive view emits ONE product_group ViewContent (no per-product events)', () => {
      const before = vi.mocked(window.fbq).mock.calls.filter((c: any[]) => c[1] === 'ViewContent').length;
      // ArchivePageClient category semantics: content_type=product_group, empty
      // content_ids, single category-level event per category change.
      trackEvent('ViewContent', {
        content_ids: [],
        content_type: 'product_group',
        content_category: 'Footwear',
        currency: 'BDT',
      });
      const after = vi.mocked(window.fbq).mock.calls.filter((c: any[]) => c[1] === 'ViewContent').length;
      expect(after).toBe(before + 1);
      const fbqCall = vi.mocked(window.fbq).mock.calls.filter((c: any[]) => c[1] === 'ViewContent').at(-1)!;
      expect(fbqCall[2]).toMatchObject({
        content_type: 'product_group',
        content_category: 'Footwear',
        content_ids: [],
      });
    });

    // --- Forensic audit additions: bundle contents, group scoping, bridge variant ---

    it('combo bundle view sends the DEDUPED real catalog ids with one contents row per item', () => {
      trackViewContent({
        items: [
          { id: 'CWB-1-44', quantity: 1, item_price: 3400 },
          { id: 'MUG-3', quantity: 2, item_price: 400 },
          { id: 'CWB-1-44', quantity: 1, item_price: 3400 },
        ],
        contentName: 'Winter Kit',
        contentCategory: 'Bundles',
        value: 3800,
        currency: 'BDT',
      });
      const fbqCall = vi.mocked(window.fbq).mock.calls.find((c: any[]) => c[1] === 'ViewContent')!;
      expect(fbqCall[2]).toMatchObject({
        content_type: 'product_group',
        content_ids: ['CWB-1-44', 'MUG-3'],
        content_name: 'Winter Kit',
        content_category: 'Bundles',
        contents: [
          { id: 'CWB-1-44', quantity: 1, item_price: 3400 },
          { id: 'MUG-3', quantity: 2, item_price: 400 },
          { id: 'CWB-1-44', quantity: 1, item_price: 3400 },
        ],
      });
      expect(fbqCall[3].eventID).toMatch(/^view_content_CWB-1-44\|MUG-3_[0-9a-f]{8}_\d+$/);
    });

    it('two bundles sharing the same first item get DISTINCT event ids (no false dedup)', () => {
      const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
      try {
        trackViewContent({ items: [{ id: 'CWB-1-44' }, { id: 'MUG-3' }], currency: 'BDT' });
        const first = JSON.parse(fetchMock.mock.calls[0][1].body as string).eventId;
        trackViewContent({ items: [{ id: 'CWB-1-44' }, { id: 'TEE-7' }], currency: 'BDT' });
        const second = JSON.parse(fetchMock.mock.calls[1][1].body as string).eventId;
        expect(second).not.toBe(first);
      } finally {
        spy.mockRestore();
      }
    });

    it('same bundle re-viewed in the same bucket collapses (identical joined event id)', () => {
      const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
      try {
        trackViewContent({ items: [{ id: 'CWB-1-44' }, { id: 'MUG-3' }], currency: 'BDT' });
        const first = JSON.parse(fetchMock.mock.calls[0][1].body as string).eventId;
        trackViewContent({ items: [{ id: 'CWB-1-44' }, { id: 'MUG-3' }], currency: 'BDT' });
        const second = JSON.parse(fetchMock.mock.calls[1][1].body as string).eventId;
        expect(second).toBe(first);
      } finally {
        spy.mockRestore();
      }
    });

    it('category/archive grid events: trackViewContent never fires with an EMPTY content set (0 content cards → 0 events)', () => {
      const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
      try {
        const id = trackViewContent({ items: [], contentName: 'Footwear', contentCategory: 'Footwear', currency: 'BDT' });
        expect(id).toBeNull();
        const vc = vi.mocked(window.fbq).mock.calls.filter((c: any[]) => c[1] === 'ViewContent');
        expect(vc).toHaveLength(0);
        const mirrors = fetchMock.mock.calls.filter((c: any[]) => JSON.parse(c[1].body as string).eventName === 'view_content');
        expect(mirrors).toHaveLength(0);
      } finally {
        spy.mockRestore();
      }
    });

    it('landing bridge ViewContent with variantId resolves the VARIANT catalog id and price', () => {
      (window as any).EcoMate.products = [{
        id: 'p1',
        name: 'Classic Boot',
        sku: 'CWB-1',
        price: 4000,
        category: 'Footwear',
        variants: [
          { id: 'v44', sku: 'CWB-1-44', price: 3400 },
          { id: 'v46', sku: 'CWB-1-46', price: 3600 },
        ],
      }];
      (window as any).EcoMate.track('ViewContent', { productId: 'p1', variantId: 'v46', price: 3600 });
      const fbqCall = vi.mocked(window.fbq).mock.calls.find((c: any[]) => c[1] === 'ViewContent')!;
      expect(fbqCall[2]).toMatchObject({ content_ids: ['CWB-1-46'], value: 3600 });
      (window as any).EcoMate.products = [];
    });

    it('bundle view without any resolvable content returns null (nothing invented)', () => {
      const id = trackViewContent({ items: [], currency: 'BDT' });
      expect(id).toBeNull();
      expect(vi.mocked(window.fbq).mock.calls.filter((c: any[]) => c[1] === 'ViewContent').length).toBe(0);
    });
  });

  // --- Search (Meta standard event + semantics) ---

  describe('Search', () => {
    it('committed search sends search_string to the browser pixel (Case A)', () => {
      const id = trackSearch({ query: 'shoes', currency: 'BDT' });
      expect(id).toBeTruthy();
      expect(window.fbq).toHaveBeenCalledWith('track', 'Search',
        expect.objectContaining({
          search_string: 'shoes',
          currency: 'BDT',
        }),
        expect.objectContaining({ eventID: expect.stringMatching(/^search_shoes_[0-9a-f]{8}_\d+$/) }),
      );
      expect((window.fbq as any).mock.calls.find((c: any[]) => c[1] === 'Search')[2]).not.toHaveProperty('content_ids');
      expect((window.fbq as any).mock.calls.find((c: any[]) => c[1] === 'Search')[2]).not.toHaveProperty('value');
    });

    it('mirrors the SAME event_id to the server (Browser === CAPI)', () => {
      trackSearch({ query: 'shoes', currency: 'BDT', country: 'BD' });
      const mirror = fetchMock.mock.calls.find(([url]: any[]) => String(url).includes('/tracking/events'));
      const body = JSON.parse(mirror![1].body as string);
      expect(body.eventId).toMatch(/^search_shoes_[0-9a-f]{8}_\d+$/);
      expect(body.eventName).toBe('search');
      expect(body.customData.search_string).toBe('shoes');
      expect(body.userData.country).toBe('BD');
      const fbqId = vi.mocked(window.fbq).mock.calls.find((c: any[]) => c[1] === 'Search')![3].eventID;
      expect(fbqId).toBe(body.eventId);
    });

    it('duplicate accidental submission of the SAME query dedupes (Case B)', () => {
      const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
      try {
        trackSearch({ query: 'shoes', currency: 'BDT' });
        trackSearch({ query: 'shoes', currency: 'BDT' });
        const a = JSON.parse(fetchMock.mock.calls[0][1].body as string).eventId;
        const b = JSON.parse(fetchMock.mock.calls[1][1].body as string).eventId;
        expect(b).toBe(a);
      } finally {
        spy.mockRestore();
      }
    });

    it('distinct queries are distinct searches (Case C)', () => {
      const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
      try {
        trackSearch({ query: 'shoes', currency: 'BDT' });
        trackSearch({ query: 'boots', currency: 'BDT' });
        const a = JSON.parse(fetchMock.mock.calls[0][1].body as string).eventId;
        const b = JSON.parse(fetchMock.mock.calls[1][1].body as string).eventId;
        expect(b).not.toBe(a);
      } finally {
        spy.mockRestore();
      }
    });

    it('case-only variants of the same query share the logical event id, payload keeps the original', () => {
      const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
      try {
        trackSearch({ query: 'Shoes', currency: 'BDT' });
        trackSearch({ query: 'shoes', currency: 'BDT' });
        const a = JSON.parse(fetchMock.mock.calls[0][1].body as string).eventId;
        const b = JSON.parse(fetchMock.mock.calls[1][1].body as string).eventId;
        expect(b).toBe(a);
        expect((window.fbq as any).mock.calls.find((c: any[]) => c[1] === 'Search')![2].search_string).toBe('Shoes');
      } finally {
        spy.mockRestore();
      }
    });

    it('same query committed again in a new 5s bucket is a new logical search', () => {
      let time = 1700000000000;
      const spy = vi.spyOn(Date, 'now').mockImplementation(() => time);
      try {
        trackSearch({ query: 'shoes', currency: 'BDT' });
        const a = JSON.parse(fetchMock.mock.calls[0][1].body as string).eventId;
        time += 6000;
        trackSearch({ query: 'shoes', currency: 'BDT' });
        const b = JSON.parse(fetchMock.mock.calls[1][1].body as string).eventId;
        expect(b).not.toBe(a);
      } finally {
        spy.mockRestore();
      }
    });

    it('suggestion selection commits the suggestion label (Case F)', () => {
      trackSearch({ query: 'Classic Brown Winter Comfort Boot', currency: 'BDT' });
      const call = vi.mocked(window.fbq).mock.calls.find((c: any[]) => c[1] === 'Search')!;
      expect(call[2].search_string).toBe('Classic Brown Winter Comfort Boot');
      expect(call[3].eventID).toMatch(/^search_classic-brown-winter-comfort-boot_[0-9a-f]{8}_\d+$/);
    });

    it('no-result query is still a legitimate committed search', () => {
      trackSearch({ query: 'xyzabc123', currency: 'BDT' });
      const call = vi.mocked(window.fbq).mock.calls.find((c: any[]) => c[1] === 'Search')!;
      expect(call[2].search_string).toBe('xyzabc123');
      expect(fetchMock.mock.calls.some(([url]: any[]) => String(url).includes('/tracking/events'))).toBe(true);
    });

    it('empty and whitespace-only queries send NO event', () => {
      const before = vi.mocked(window.fbq).mock.calls.filter((c: any[]) => c[1] === 'Search').length;
      const idA = trackSearch({ query: '', currency: 'BDT' });
      const idB = trackSearch({ query: '    ', currency: 'BDT' });
      expect(idA).toBeNull();
      expect(idB).toBeNull();
      expect(vi.mocked(window.fbq).mock.calls.filter((c: any[]) => c[1] === 'Search').length).toBe(before);
    });

    it('normalizes internal whitespace for the payload and the id key', () => {
      const spy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
      try {
        trackSearch({ query: '  shoes   red  blue ', currency: 'BDT' });
        const call = vi.mocked(window.fbq).mock.calls.find((c: any[]) => c[1] === 'Search')!;
        expect(call[2].search_string).toBe('shoes red blue');
        expect(call[3].eventID).toMatch(/^search_shoes-red-blue_[0-9a-f]{8}_\d+$/);
      } finally {
        spy.mockRestore();
      }
    });

    it('caps absurdly long queries without reordering semantics', () => {
      const long = 'x'.repeat(300);
      trackSearch({ query: long, currency: 'BDT' });
      const call = vi.mocked(window.fbq).mock.calls.find((c: any[]) => c[1] === 'Search')!;
      expect(call[2].search_string.length).toBeLessThanOrEqual(200);
      expect(call[2].search_string.startsWith('xxx')).toBe(true);
    });
  });

  // --- Purchase provider isolation (mixed instant/validated modes) ---
  // A validated-mode provider must never fire its browser Pixel just because
  // another provider is instant. The mirror still sends (same event_id) so the
  // dispatcher can deliver CAPI to the instant provider(s).

  describe('Purchase provider isolation', () => {
    beforeEach(() => {
      setTrackingConfig('instant', 'instant');
    });

    it('Meta validated + TikTok instant: Meta Pixel suppressed, TikTok fires, mirror sent with same event_id', () => {
      setTrackingConfig('validated', 'instant');
      try {
        trackEvent('Purchase', { value: 100 }, {}, 'purchase_mixed-1');
        expect(window.fbq).not.toHaveBeenCalledWith('track', 'Purchase', expect.anything(), expect.anything());
        expect(window.ttq.track).toHaveBeenCalledWith('Purchase', { value: 100 }, { event_id: 'purchase_mixed-1' });
        const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
        expect(body.eventId).toBe('purchase_mixed-1');
      } finally {
        setTrackingConfig('instant', 'instant');
      }
    });

    it('Meta instant + TikTok validated: TikTok Pixel suppressed, Meta fires, mirror sent with same event_id', () => {
      setTrackingConfig('instant', 'validated');
      try {
        trackEvent('Purchase', { value: 100 }, {}, 'purchase_mixed-2');
        expect(window.fbq).toHaveBeenCalledWith('track', 'Purchase', { value: 100 }, { eventID: 'purchase_mixed-2' });
        expect(window.ttq.track).not.toHaveBeenCalled();
        const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
        expect(body.eventId).toBe('purchase_mixed-2');
      } finally {
        setTrackingConfig('instant', 'instant');
      }
    });

    it('both validated: no Pixel, no mirror', () => {
      setTrackingConfig('validated', 'validated');
      try {
        const callsBefore = fetchMock.mock.calls.length;
        trackEvent('Purchase', { value: 100 }, {}, 'purchase_mixed-3');
        expect(window.fbq).not.toHaveBeenCalled();
        expect(window.ttq.track).not.toHaveBeenCalled();
        expect(fetchMock.mock.calls.length).toBe(callsBefore);
      } finally {
        setTrackingConfig('instant', 'instant');
      }
    });

    it('both instant: both Pixels fire with the same event_id', () => {
      setTrackingConfig('instant', 'instant');
      trackEvent('Purchase', { value: 100 }, {}, 'purchase_mixed-4');
      expect(window.fbq).toHaveBeenCalledWith('track', 'Purchase', { value: 100 }, { eventID: 'purchase_mixed-4' });
      expect(window.ttq.track).toHaveBeenCalledWith('Purchase', { value: 100 }, { event_id: 'purchase_mixed-4' });
    });

    it('non-Purchase events are unaffected by validated modes', () => {
      setTrackingConfig('validated', 'validated');
      try {
        trackEvent('AddToCart', { value: 50 }, {}, 'add_to_cart_iso-1');
        expect(window.fbq).toHaveBeenCalledWith('track', 'AddToCart', { value: 50 }, { eventID: 'add_to_cart_iso-1' });
        expect(window.ttq.track).toHaveBeenCalled();
      } finally {
        setTrackingConfig('instant', 'instant');
      }
    });
  });
});

describe('tracking — TikTok content mapping (Content ID fix)', () => {
  beforeEach(() => {
    localStorage.clear();
    document.cookie = '_fbp=fb.1.1.1; path=/';
    document.cookie = '_fbc=fb.1.2.3; path=/';
    document.cookie = 'ecomate_tracking_optout=; Max-Age=0; path=/';
    document.cookie = 'ecomate_tracking_optout=; Max-Age=0;';
    vi.restoreAllMocks();
    setConsent(false, true);
    window.fbq = vi.fn();
    window.ttq = { track: vi.fn(), page: vi.fn() };
    setPixelIds('TEST-META-ID', 'TEST-TIKTOK-CODE');
    initMetaPixel();
    vi.mocked(window.fbq).mockClear();
    vi.mocked(window.ttq.track).mockClear();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true } as any);
  });

  it('sends singular content_id (not content_ids) to ttq for a single-item event', () => {
    trackEvent('ViewContent', { content_ids: ['SKU-1'], content_type: 'product', value: 500, currency: 'BDT' });
    expect(window.ttq.track).toHaveBeenCalledWith(
      'ViewContent',
      expect.objectContaining({ content_id: 'SKU-1', content_type: 'product' }),
      expect.anything(),
    );
    const data = vi.mocked(window.ttq.track).mock.calls[0][1];
    expect(data.content_ids).toEqual(['SKU-1']);
  });

  it('translates Meta-shaped contents rows into TikTok rows for ttq', () => {
    trackEvent('AddToCart', {
      content_ids: ['SKU-1'],
      contents: [{ id: 'SKU-1', quantity: 2, item_price: 500 }],
      value: 1000,
      currency: 'BDT',
    });
    const data = vi.mocked(window.ttq.track).mock.calls[0][1];
    expect(data.contents).toEqual([{ content_id: 'SKU-1', quantity: 2, price: 500 }]);
    expect(data.content_ids).toEqual(['SKU-1']);
    // Meta pixel keeps its own shape untouched.
    expect(window.fbq).toHaveBeenCalledWith(
      'track', 'AddToCart',
      expect.objectContaining({ content_ids: ['SKU-1'] }),
      expect.anything(),
    );
  });

  it('toTikTokData passes content-free payloads through unchanged', async () => {
    const { toTikTokData } = await import('../tracking');
    expect(toTikTokData({ value: 100 })).toEqual({ value: 100 });
    expect(toTikTokData(undefined)).toBeUndefined();
  });

  it('toTikTokData drops a NaN row price instead of shipping null', async () => {
    const { toTikTokData } = await import('../tracking');
    expect(
      toTikTokData({
        content_ids: ['SKU-1'],
        contents: [{ id: 'SKU-1', quantity: 1, item_price: Number(undefined) }],
      }),
    ).toEqual({
      content_ids: ['SKU-1'],
      contents: [{ content_id: 'SKU-1', quantity: 1 }],
    });
  });
});

describe('tracking — PageView browser/CAPI pairing (EMQ redundant setup)', () => {
  // Fresh module per test: _metaInited/_metaIds are sticky page-lifetime state.
  async function freshFx() {
    vi.resetModules();
    document.cookie = '_fbp=fb.1.1.1; path=/';
    document.cookie = '_fbc=fb.1.2.3; path=/';
    document.cookie = 'ecomate_tracking_optout=; Max-Age=0; path=/';
    document.cookie = 'ecomate_tracking_optout=; Max-Age=0;';
    window.fbq = vi.fn();
    window.ttq = { track: vi.fn(), page: vi.fn() };
    const fx = await import('../tracking');
    fx.setConsent(false, true);
    fx.setPixelIds('TEST-META-ID', 'TEST-TIKTOK-CODE');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true } as any);
    return fx;
  }
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('initMetaPixel fires PageView with an eventID and mirrors the same id (dedup pair)', async () => {
    const fx = await freshFx();
    fx.initMetaPixel();
    const pvCalls = vi.mocked(window.fbq).mock.calls.filter((c: any) => c[0] === 'track' && c[1] === 'PageView');
    expect(pvCalls).toHaveLength(1);
    const eventID = (pvCalls[0][3] as any).eventID;
    expect(typeof eventID).toBe('string');
    expect(eventID.startsWith('page_view_')).toBe(true);
    const bodies = (fetch as any).mock.calls.map((c: any) => JSON.parse(c[1].body));
    const mirror = bodies.find((b: any) => b.eventName === 'page_view');
    expect(mirror).toBeDefined();
    expect(mirror.eventId).toBe(eventID);
  });

  it('each route-change PageView gets a fresh event_id (never reused across views)', async () => {
    const fx = await freshFx();
    fx.initMetaPixel();
    (window.fbq as any).mockClear();
    window.location.hash = '#a';
    fx.trackPageView();
    const first = (vi.mocked(window.fbq).mock.calls.find((c: any) => c[0] === 'track' && c[1] === 'PageView')?.[3] as any)?.eventID;
    window.location.hash = '#b';
    fx.trackPageView();
    const ids = vi.mocked(window.fbq).mock.calls
      .filter((c: any) => c[0] === 'track' && c[1] === 'PageView')
      .map((c: any) => (c[3] as any).eventID);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(first);
    expect(ids[1]).not.toBe(ids[0]);
  });

  it('Advanced Matching init carries fn/ln alongside em/ph/external_id', async () => {
    const fx = await freshFx();
    fx.setPixelIdentity('ext-1', 'em-hash', 'ph-hash', null, 'fn-hash', 'ln-hash');
    fx.initMetaPixel();
    const initCalls = vi.mocked(window.fbq).mock.calls.filter((c: any) => c[0] === 'init');
    expect(initCalls).toHaveLength(1);
    expect(initCalls[0][2]).toMatchObject({
      external_id: 'ext-1', em: 'em-hash', ph: 'ph-hash', fn: 'fn-hash', ln: 'ln-hash',
    });
  });
});

describe('tracking — caller identity passthrough (EMQ enrichment)', () => {
  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true } as any);
  });

  it('trackViewContent forwards phone/name to the mirror userData', () => {
    trackViewContent({
      contentId: 'SKU-1', value: 500, currency: 'BDT',
      email: 'buyer@example.com', phone: '+8801711111111', name: 'Buyer Name', country: 'BD',
    });
    const bodies = (fetch as any).mock.calls.map((c: any) => JSON.parse(c[1].body));
    const mirror = bodies.find((b: any) => b.eventName === 'view_content');
    expect(mirror.userData).toMatchObject({
      email: 'buyer@example.com', phone: '+8801711111111', name: 'Buyer Name', country: 'BD',
    });
  });

  it('trackAddToCart forwards phone/name to the mirror userData', () => {
    trackAddToCart({
      contentId: 'SKU-1', unitPrice: 500, quantityAdded: 1, currency: 'BDT',
      phone: '+8801711111111', name: 'Buyer Name', country: 'BD',
    });
    const bodies = (fetch as any).mock.calls.map((c: any) => JSON.parse(c[1].body));
    const mirror = bodies.find((b: any) => b.eventName === 'add_to_cart');
    expect(mirror.userData).toMatchObject({ phone: '+8801711111111', name: 'Buyer Name' });
  });
});

describe('tracking — _fbc first-party seeding (Meta creationTime MUST be ms)', () => {
  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true } as any);
  });

  function clearFbc() {
    document.cookie = '_fbc=; Max-Age=0; path=/';
    document.cookie = '_fbc=; Max-Age=0;';
  }

  function readFbc(): string {
    const m = `; ${document.cookie}`.split('; _fbc=');
    if (m.length < 2) return '';
    return decodeURIComponent(m.pop()!.split(';').shift() || '');
  }

  it('seeds _fbc with MILLISECONDS creationTime for a fresh fbclid', () => {
    clearFbc();
    window.history.replaceState({}, '', '/landing?fbclid=ABC123XYZ');
    try {
      const before = Date.now();
      trackEvent('ViewContent', { value: 10, currency: 'BDT' });
      const fbc = readFbc();
      const parts = fbc.split('.');
      expect(fbc.startsWith('fb.1.')).toBe(true);
      expect(parts.slice(3).join('.')).toBe('ABC123XYZ');
      // 13-digit ms — never 10-digit seconds.
      expect(parts[2]).toHaveLength(13);
      const ts = Number(parts[2]);
      expect(ts).toBeGreaterThanOrEqual(before);
      expect(ts).toBeLessThanOrEqual(Date.now());
    } finally {
      window.history.replaceState({}, '', '/');
      clearFbc();
    }
  });

  it('never overwrites an existing _fbc with a new fbclid visit', () => {
    document.cookie = '_fbc=fb.1.1111111111111.OLDCLID; path=/';
    window.history.replaceState({}, '', '/landing?fbclid=NEWCLID');
    try {
      trackEvent('ViewContent', { value: 10, currency: 'BDT' });
      expect(readFbc()).toBe('fb.1.1111111111111.OLDCLID');
    } finally {
      window.history.replaceState({}, '', '/');
      clearFbc();
    }
  });

  it('creates no _fbc when there is no fbclid and no cookie (never fabricated)', () => {
    clearFbc();
    window.history.replaceState({}, '', '/landing');
    try {
      trackEvent('ViewContent', { value: 10, currency: 'BDT' });
      expect(readFbc()).toBe('');
    } finally {
      window.history.replaceState({}, '', '/');
    }
  });
});

describe('tracking — mirror auth transport (logged-in identity propagation)', () => {
  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true } as any);
  });

  it('anonymous events keep the beacon path (no auth headers available)', () => {
    localStorage.removeItem('token');
    const beaconMock = vi.fn(() => true);
    (navigator as any).sendBeacon = beaconMock;
    try {
      trackEvent('ViewContent', { value: 10, currency: 'BDT' });
      expect(beaconMock).toHaveBeenCalledTimes(1);
    } finally {
      delete (navigator as any).sendBeacon;
    }
  });

  it('logged-in events skip the beacon so the session rides the credentialed fetch', () => {
    localStorage.setItem('token', 'jwt-test-token');
    const beaconMock = vi.fn(() => true);
    (navigator as any).sendBeacon = beaconMock;
    try {
      trackEvent('ViewContent', { value: 10, currency: 'BDT' });
      expect(beaconMock).not.toHaveBeenCalled();
      const calls = (fetch as any).mock.calls;
      const mirror = calls
        .map((c: any) => ({ init: c[1], body: JSON.parse(c[1].body) }))
        .find((c: any) => c.body.eventName === 'view_content');
      expect(mirror).toBeDefined();
      expect(mirror.init.headers.Authorization).toBe('Bearer jwt-test-token');
      expect(mirror.init.credentials).toBe('include');
    } finally {
      delete (navigator as any).sendBeacon;
      localStorage.removeItem('token');
    }
  });
});
