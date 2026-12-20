// Mock injected services: unit spec must not load their module graphs.
jest.mock('../../../prisma/prisma.service', () => ({ PrismaService: class {} }));
jest.mock('../../../blocked-entries/blocked-entries.service', () => ({
  BlockedEntriesService: class {},
}));
jest.mock('../../../customers/customers.service', () => ({
  CustomersService: class {},
}));

import { runWithTenant } from '../../../tenancy/tenant-context';
import {
  StoreBridgeCompanionService,
  normalizeWordpressCompanion,
  normalizeCompanionCod,
  normalizeCompanionThankYou,
} from '../store-bridge-companion.service';

function makeSvc(opts: {
  blockData?: unknown;
  orderCount?: number;
  blockedPhone?: boolean;
  leadExisting?: boolean;
}) {
  const calls: Array<{ sql: string; params: any[] }> = [];
  const query = jest.fn(async (sql: string, params: any[] = []) => {
    calls.push({ sql, params });
    if (sql.includes('"BlockSettings"')) return [{ data: opts.blockData ?? {} }];
    if (sql.includes('COUNT(*)')) return [{ c: opts.orderCount ?? 0 }];
    if (sql.includes('SELECT l.id FROM "CheckoutLead"')) {
      return opts.leadExisting ? [{ id: 'lead1' }] : [];
    }
    if (sql.includes("status = $4")) return [{ id: 'a' }, { id: 'b' }];
    return [];
  });
  const db: any = {
    withTenant: async (_t: string, fn: any) => fn({ query }),
  };
  const prisma: any = { calls, query };
  const blocked: any = {
    findOrderBlockedIp: jest.fn(async () => null),
    findBlockedPhone: jest.fn(async () => (opts.blockedPhone ? {} : null)),
  };
  const customers: any = { isPhoneBlocked: jest.fn(async () => false) };
  const raw = new StoreBridgeCompanionService(blocked, customers, db);
  const svc: any = raw;
  for (const m of ['restrictionCheck', 'incompleteOrder', 'settings']) {
    const orig = raw[m].bind(raw);
    svc[m] = (...a: any[]) =>
      runWithTenant(
        { tenantId: '11111111-1111-4111-8111-111111111111', slug: 't', status: 'ACTIVE' },
        () => orig(...a),
      );
  }
  return { svc, prisma };
}

const GLOBAL_ON = {
  wordpressCompanion: {
    orderRestriction: {
      enabled: true,
      mode: 'global',
      maxOrders: 1,
      timeWindowMinutes: 1440,
      message: 'Wait please',
      supportPhone: '01700000000',
    },
  },
};

describe('normalizeWordpressCompanion', () => {
  it('defaults when absent (old tenant rows)', () => {
    const s = normalizeWordpressCompanion({});
    expect(s.orderRestriction).toMatchObject({
      enabled: false,
      mode: 'global',
      maxOrders: 1,
    });
    expect(s.incompleteCapture.enabled).toBe(true);
  });
  it('rejects junk mode/numbers', () => {
    const s = normalizeWordpressCompanion({
      wordpressCompanion: {
        orderRestriction: { mode: 'evil', maxOrders: -5 },
      },
    });
    expect(s.orderRestriction.mode).toBe('global');
    expect(s.orderRestriction.maxOrders).toBe(1);
  });
});

describe('restrictionCheck', () => {
  it('global: refuses when tenant-wide count reaches max', async () => {
    const { svc, prisma } = makeSvc({ blockData: GLOBAL_ON, orderCount: 1 });
    const v = await svc.restrictionCheck('01712345678', '');
    expect(v.allowed).toBe(false);
    expect(v.reason).toBe('order_restriction');
    expect(v.message).toBe('Wait please');
    // Global count covers customer link + guest + snapshot phone.
    const countCall = prisma.calls.find((c: any) => c.sql.includes('COUNT(*)'));
    expect(countCall.sql).toContain('cp.phone = ANY');
    expect(countCall.sql).toContain('o."guestPhone" = ANY');
    expect(countCall.sql).toContain('o."customerPhone" = ANY');
    expect(countCall.sql).toContain("o.kind = 'SALE'");
  });
  it('global: allows below max', async () => {
    const { svc } = makeSvc({ blockData: GLOBAL_ON, orderCount: 0 });
    expect((await svc.restrictionCheck('01712345678', '')).allowed).toBe(true);
  });
  it('site_only: defers count to plugin, no order query', async () => {
    const data = JSON.parse(JSON.stringify(GLOBAL_ON));
    data.wordpressCompanion.orderRestriction.mode = 'site_only';
    const { svc, prisma } = makeSvc({ blockData: data, orderCount: 99 });
    const v = await svc.restrictionCheck('01712345678', '');
    expect(v).toMatchObject({ allowed: true, deferToSite: true });
    expect(prisma.calls.some((c: any) => c.sql.includes('COUNT(*)'))).toBe(false);
  });
  it('manual block applies in site_only mode too', async () => {
    const data = JSON.parse(JSON.stringify(GLOBAL_ON));
    data.wordpressCompanion.orderRestriction.mode = 'site_only';
    const { svc } = makeSvc({ blockData: data, blockedPhone: true });
    const v = await svc.restrictionCheck('01712345678', '');
    expect(v).toMatchObject({ allowed: false, reason: 'phone_blocked' });
  });
  it('disabled restriction still reports manual blocks only', async () => {
    const { svc } = makeSvc({ blockData: {}, orderCount: 99 });
    const v = await svc.restrictionCheck('01712345678', '');
    expect(v).toMatchObject({ allowed: true, enabled: false });
  });
});

describe('incompleteOrder', () => {
  it('capture creates lead with store-namespaced fingerprint', async () => {
    const { svc, prisma } = makeSvc({});
    const r = await svc.incompleteOrder('store-1', {
      action: 'capture',
      phone: '+8801712345678',
      fingerprint: 'abc123',
      items: [{ id: 'p1', quantity: 2, price: 100 }],
    });
    expect(r).toEqual({ accepted: true, status: 'created' });
    const insert = prisma.calls.find((c: any) =>
      c.sql.includes('INSERT INTO "CheckoutLead"'),
    );
    expect(insert.params).toContain('wp:store-1:abc123');
    expect(String(insert.params[2])).toContain('1712345678');
    expect(JSON.parse(insert.params[7]).source).toBe('wordpress_companion');
  });
  it('capture updates existing pending lead', async () => {
    const { svc } = makeSvc({ leadExisting: true });
    const r = await svc.incompleteOrder('s', {
      phone: '01712345678',
      fingerprint: 'x',
    });
    expect(r.status).toBe('updated');
  });
  it('invalid phone never captured', async () => {
    const { svc, prisma } = makeSvc({});
    const r = await svc.incompleteOrder('s', { phone: '123' });
    expect(r).toEqual({ accepted: false, status: 'invalid_phone' });
    expect(prisma.calls.some((c: any) => c.sql.includes('INSERT INTO "CheckoutLead"'))).toBe(false);
  });
  it('complete supersedes pending leads (never CONVERTED)', async () => {
    const { svc, prisma } = makeSvc({});
    const r = await svc.incompleteOrder('s', {
      action: 'complete',
      phone: '01712345678',
    });
    expect(r.status).toBe('superseded:2');
    const upd = prisma.calls.find((c: any) =>
      c.sql.includes('UPDATE "CheckoutLead"'),
    );
    expect(upd.params).toContain('SUPERSEDED');
  });
});

describe('companion cod projection', () => {
  it('safe defaults: both modes, fail-open, optional district/thana, no upsell', () => {
    expect(normalizeWordpressCompanion({}).cod).toEqual({
      mode: 'both',
      popupEnabled: true,
      nativeEnabled: true,
      failClosed: false,
      districtField: 'optional',
      thanaField: 'optional',
      upsell: { enabled: false, variantId: null, label: '' },
    });
  });

  it('reads tenant cod settings (mode/failClosed/district/thana/upsell)', () => {
    const s = normalizeWordpressCompanion({
      shopifyCompanion: {
        cod: {
          mode: 'cod_popup',
          failClosed: true,
          districtField: 'required',
          thanaField: 'disabled',
          upsell: { enabled: true, variantId: 12345, label: 'Add socks' },
        },
      },
    });
    expect(s.cod).toEqual({
      mode: 'cod_popup',
      popupEnabled: true,
      nativeEnabled: false,
      failClosed: true,
      districtField: 'required',
      thanaField: 'disabled',
      upsell: { enabled: true, variantId: '12345', label: 'Add socks' },
    });
  });

  it('mode aliases + legacy enabled:false; junk degrades per-field', () => {
    expect(normalizeCompanionCod({ mode: 'popup' }).mode).toBe('cod_popup');
    expect(normalizeCompanionCod({ mode: 'native-checkout' }).mode).toBe('native');
    expect(normalizeCompanionCod({ enabled: false }).mode).toBe('native');
    const junk = normalizeCompanionCod({
      mode: 'evil',
      failClosed: 'yes',
      district: true,
      thana: false,
      upsell: { enabled: true }, // no variant yet: app renders nothing
    });
    expect(junk.mode).toBe('both');
    expect(junk.failClosed).toBe(false);
    expect(junk.districtField).toBe('required');
    expect(junk.thanaField).toBe('disabled');
    expect(junk.upsell).toEqual({ enabled: true, variantId: null, label: '' });
  });

  it('shopifyCompanion cod wins field-by-field; wordpress guard settings beside it survive', () => {
    const s = normalizeWordpressCompanion({
      wordpressCompanion: {
        orderRestriction: { enabled: true, mode: 'site_only', supportPhone: '01700000000' },
        cod: { mode: 'native', districtField: 'required' },
      },
      shopifyCompanion: { cod: { mode: 'both' } },
    });
    expect(s.orderRestriction.mode).toBe('site_only');
    expect(s.cod.mode).toBe('both');
    expect(s.cod.districtField).toBe('required');
    // Support phone falls back to the order-restriction phone.
    expect(s.thankYou.supportPhone).toBe('01700000000');
  });
});

describe('companion thankYou projection', () => {
  it('safe defaults: enabled, COD copy generic, no invented support/delivery/tracking/upsell', () => {
    const t = normalizeWordpressCompanion({}).thankYou;
    expect(t.enabled).toBe(true);
    expect(t.showCodAmount).toBe(true);
    expect(t.codMessage).toContain('{amount}');
    expect(t.deliveryGuidance).toBe('');
    expect(t.supportPhone).toBe('');
    expect(t.supportEmail).toBe('');
    expect(t.trackingUrlTemplate).toBe('');
    expect(t.upsells).toEqual([]);
  });

  it('reads tenant support/delivery/tracking/upsell settings', () => {
    const t = normalizeCompanionThankYou({
      heading: 'Thank you!',
      deliveryGuidance: 'Delivery in 2-3 days.',
      supportPhone: '01712345678',
      supportWhatsapp: '01712345678',
      supportEmail: 'support@example.com',
      supportHours: '9am-9pm',
      trackingUrlTemplate: 'https://example.com/track/{order}',
      trackingLabel: 'Track parcel',
      upsells: [
        { title: 'Socks', url: '/products/socks', price: 199, variantId: 'v1' },
        { title: 'Cap', url: 'https://example.com/products/cap', compareAtPrice: 499 },
      ],
    });
    expect(t.heading).toBe('Thank you!');
    expect(t.deliveryGuidance).toBe('Delivery in 2-3 days.');
    expect(t.supportEmail).toBe('support@example.com');
    expect(t.trackingUrlTemplate).toBe('https://example.com/track/{order}');
    expect(t.trackingLabel).toBe('Track parcel');
    expect(t.upsells).toHaveLength(2);
    expect(t.upsells[0]).toMatchObject({ title: 'Socks', price: 199, variantId: 'v1' });
    expect(t.upsells[1].price).toBeNull();
  });

  it('drops unsafe tracking/upsell URLs, invalid email, and caps upsells at 4', () => {
    const t = normalizeCompanionThankYou({
      supportEmail: 'not-an-email',
      trackingUrlTemplate: 'javascript:alert(1)//{order}',
      upsells: [
        { title: 'Evil', url: 'javascript:alert(1)' },
        { title: 'No destination' },
        ...Array.from({ length: 6 }, (_, i) => ({
          title: `Item ${i}`,
          url: `/products/item-${i}`,
        })),
      ],
    });
    expect(t.supportEmail).toBe('');
    expect(t.trackingUrlTemplate).toBe('');
    expect(t.upsells).toHaveLength(4);
    expect(t.upsells.map((u) => u.title)).not.toContain('Evil');
  });

  it('explicit off switches are honoured', () => {
    const t = normalizeCompanionThankYou({
      enabled: false,
      showCodAmount: false,
      manualPaymentIsCod: false,
    });
    expect(t.enabled).toBe(false);
    expect(t.showCodAmount).toBe(false);
    expect(t.manualPaymentIsCod).toBe(false);
  });
});
