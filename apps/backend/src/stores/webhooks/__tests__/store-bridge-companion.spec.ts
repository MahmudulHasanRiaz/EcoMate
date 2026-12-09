// Mock injected services: unit spec must not load their module graphs.
jest.mock('../../../prisma/prisma.service', () => ({ PrismaService: class {} }));
jest.mock('../../../blocked-entries/blocked-entries.service', () => ({
  BlockedEntriesService: class {},
}));
jest.mock('../../../customers/customers.service', () => ({
  CustomersService: class {},
}));

import {
  StoreBridgeCompanionService,
  normalizeWordpressCompanion,
} from '../store-bridge-companion.service';

function makeSvc(opts: {
  blockData?: unknown;
  orderCount?: number;
  blockedPhone?: boolean;
  leadExisting?: boolean;
}) {
  const prisma: any = {
    blockSettings: {
      findFirst: jest.fn(async () => ({ data: opts.blockData ?? {} })),
    },
    order: { count: jest.fn(async () => opts.orderCount ?? 0) },
    checkoutLead: {
      findFirst: jest.fn(async () =>
        opts.leadExisting ? { id: 'lead1' } : null,
      ),
      create: jest.fn(async () => ({ id: 'lead2' })),
      update: jest.fn(async () => ({ id: 'lead1' })),
      updateMany: jest.fn(async () => ({ count: 2 })),
    },
  };
  const blocked: any = {
    findOrderBlockedIp: jest.fn(async () => null),
    findBlockedPhone: jest.fn(async () => (opts.blockedPhone ? {} : null)),
  };
  const customers: any = { isPhoneBlocked: jest.fn(async () => false) };
  return {
    svc: new StoreBridgeCompanionService(prisma, blocked, customers),
    prisma,
  };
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
    const where = prisma.order.count.mock.calls[0][0].where;
    expect(where.OR).toHaveLength(3);
    expect(where.kind).toBe('SALE');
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
    expect(prisma.order.count).not.toHaveBeenCalled();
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
    const arg = prisma.checkoutLead.create.mock.calls[0][0].data;
    expect(arg.fingerprint).toBe('wp:store-1:abc123');
    expect(arg.phone).toContain('1712345678');
    expect(arg.payload.source).toBe('wordpress_companion');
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
    expect(prisma.checkoutLead.create).not.toHaveBeenCalled();
  });
  it('complete supersedes pending leads (never CONVERTED)', async () => {
    const { svc, prisma } = makeSvc({});
    const r = await svc.incompleteOrder('s', {
      action: 'complete',
      phone: '01712345678',
    });
    expect(r.status).toBe('superseded:2');
    expect(prisma.checkoutLead.updateMany.mock.calls[0][0].data).toEqual({
      status: 'SUPERSEDED',
    });
  });
});
