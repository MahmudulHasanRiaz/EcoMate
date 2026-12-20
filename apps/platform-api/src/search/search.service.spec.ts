import { BadRequestException } from '@nestjs/common';
import { SearchService } from './search.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

function mockModel() {
  return { findMany: jest.fn().mockResolvedValue([]) };
}

const prisma: any = {
  tenant: mockModel(),
  platformUser: mockModel(),
  plan: mockModel(),
  invoice: mockModel(),
  payment: mockModel(),
  paymentProof: mockModel(),
  subscription: mockModel(),
  coupon: mockModel(),
  creditNote: mockModel(),
  paymentMethod: mockModel(),
  lead: mockModel(),
  tenantDomain: mockModel(),
  auditLog: mockModel(),
  platformUserInvite: mockModel(),
  landingContent: mockModel(),
};

const jobs = {
  status: jest.fn().mockReturnValue({
    jobs: [
      {
        name: 'trial-expiry',
        lastRunAt: '2026-11-18T07:00:00.000Z',
        lastResult: { counts: { trialsExpired: 1 }, errors: [] },
        lastError: null,
      },
      {
        name: 'reminders',
        lastRunAt: null,
        lastResult: null,
        lastError: 'SMTP not configured',
      },
    ],
  }),
};

const service = withActor(new SearchService(jobs as any, attachSqlFake(prisma) as any));

beforeEach(() => {
  jest.clearAllMocks();
  prisma.__sqlReset?.();
  // mockResolvedValue set inside one test survives clearAllMocks, so
  // re-apply the empty default to every model before each test.
  for (const model of Object.values(prisma)) {
    (model as any).findMany.mockResolvedValue([]);
  }
  jobs.status.mockReturnValue({
    jobs: [
      {
        name: 'trial-expiry',
        lastRunAt: '2026-11-18T07:00:00.000Z',
        lastResult: { counts: { trialsExpired: 1 }, errors: [] },
        lastError: null,
      },
      {
        name: 'reminders',
        lastRunAt: null,
        lastResult: null,
        lastError: 'SMTP not configured',
      },
    ],
  });
});

describe('SearchService', () => {
  it('returns grouped results with type, title, subtitle and link', async () => {
    prisma.tenant.findMany.mockResolvedValue([
      {
        id: 't-1',
        name: 'Fixround2 Store',
        slug: 'fixround2',
        ownerEmail: 'owner@example.com',
        status: 'TRIAL',
      },
    ]);
    const result = await service.search('fixround2', 'SUPERADMIN', {
      types: ['tenant'],
    });
    expect(result.q).toBe('fixround2');
    expect(result.total).toBe(1);
    expect(result.groups).toEqual([
      {
        type: 'tenant',
        label: 'Tenants',
        items: [
          {
            type: 'tenant',
            id: 't-1',
            title: 'Fixround2 Store',
            subtitle: 'fixround2 · owner@example.com',
            status: 'TRIAL',
            link: '/tenants/t-1',
          },
        ],
      },
    ]);
  });

  it('searches tenants by name, slug, owner email and phone', async () => {
    await service.search('01700', 'SUPERADMIN', { types: ['tenant'] });
    const call = prisma.__sqlCalls.find((c: any) => c.sql.includes('"Tenant"'));
    expect(call.sql).toMatch(/name.*ILIKE/i);
    expect(call.sql).toMatch(/slug.*ILIKE/i);
    expect(call.sql).toMatch(/ownerEmail.*ILIKE/i);
    expect(call.sql).toMatch(/ownerPhone.*ILIKE/i);
    expect(call.params.join(' ')).toContain('01700');
  });

  it('matches a query that IS a status value against the status column', async () => {
    await service.search('OPEN', 'SUPERADMIN', { types: ['invoice'] });
    const call = prisma.__sqlCalls.find((c: any) => c.sql.includes('"Invoice"'));
    expect(call.sql).toMatch(/status/i);
    expect(call.params).toContain('OPEN');
  });

  it('applies the status filter and skips types without that status', async () => {
    prisma.tenant.findMany.mockResolvedValue([
      { id: 't-1', name: 'A', slug: 'a', ownerEmail: 'a@x', status: 'TRIAL' },
    ]);
    const result = await service.search('acme', 'SUPERADMIN', {
      types: ['tenant', 'payment'],
      status: 'TRIAL',
    });
    expect(prisma.__sqlCalls.some((c: any) => c.sql.includes('"Tenant"') && c.params.includes('TRIAL'))).toBe(true);
    // Payments have no status vocabulary — never queried with a filter.
    expect(prisma.__sqlCalls.some((c: any) => c.sql.includes('"Payment"'))).toBe(false);
    expect(result.groups.map((g) => g.type)).toEqual(['tenant']);
  });

  it('derives plan/coupon/method status from isActive', async () => {
    await service.search('gold', 'SUPERADMIN', {
      types: ['plan'],
      status: 'INACTIVE',
    });
    expect(prisma.__sqlCalls.some((c: any) => c.sql.includes('"Plan"') && (c.sql.includes('false') || c.params.includes(false)))).toBe(true);
  });

  it('never queries Users-area types for BILLING or SUPPORT', async () => {
    for (const role of ['BILLING', 'SUPPORT']) {
      jest.clearAllMocks();
      await service.search('admin', role);
      expect(prisma.__sqlCalls.some((c: any) => c.sql.includes('FROM "PlatformUser"'))).toBe(false);
      expect(prisma.__sqlCalls.some((c: any) => c.sql.includes('FROM "PlatformUserInvite"'))).toBe(false);
      expect(prisma.__sqlCalls.some((c: any) => c.sql.includes('"Tenant"'))).toBe(true);
      prisma.__sqlReset?.();
    }
  });

  it('returns nothing for an unknown role', async () => {
    const result = await service.search('fixround2', 'NOPE');
    expect(result.groups).toEqual([]);
    expect(result.total).toBe(0);
    expect(prisma.__sqlCalls.some((c: any) => c.sql.includes('"Tenant"'))).toBe(false);
  });

  it('rejects queries that are too short, too long, or blank', async () => {
    await expect(service.search('a', 'SUPERADMIN')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(service.search('   ', 'SUPERADMIN')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      service.search('x'.repeat(101), 'SUPERADMIN'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects unknown types and statuses', async () => {
    await expect(
      service.search('ab', 'SUPERADMIN', { types: ['widget'] }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.search('ab', 'SUPERADMIN', {
        types: ['tenant'],
        status: 'BOGUS',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('clamps the per-type limit to 1..20', async () => {
    await service.search('ab', 'SUPERADMIN', {
      types: ['tenant'],
      limit: 100,
    });
    expect(prisma.__sqlCalls.find((c: any) => c.sql.includes('"Tenant"')).params).toContain(20);
    await service.search('ab', 'SUPERADMIN', {
      types: ['tenant'],
      limit: 0,
    });
    expect(prisma.__sqlCalls.filter((c: any) => c.sql.includes('"Tenant"'))[1].params).toContain(5);
  });

  it('searches billing jobs in memory by name, label and status', async () => {
    const byName = await service.search('trial-expiry', 'SUPERADMIN', {
      types: ['job'],
    });
    expect(byName.groups[0].items).toEqual([
      expect.objectContaining({
        type: 'job',
        id: 'trial-expiry',
        title: 'Trial expiry',
        status: 'OK',
        link: '/billing?tab=jobs',
      }),
    ]);

    const byLabel = await service.search('reminders', 'SUPERADMIN', {
      types: ['job'],
    });
    expect(byLabel.groups[0].items[0].status).toBe('ERROR');

    const byStatus = await service.search('ERROR', 'SUPERADMIN', {
      types: ['job'],
      status: 'ERROR',
    });
    expect(byStatus.groups[0].items.map((i) => i.id)).toEqual(['reminders']);
  });

  it('derives invite status and filters it in memory', async () => {
    prisma.platformUserInvite.findMany.mockResolvedValue([
      {
        id: 'i-1',
        email: 'pending@example.com',
        name: 'Pending',
        role: 'SUPPORT',
        expiresAt: new Date(Date.now() + 86400000),
        usedAt: null,
      },
      {
        id: 'i-2',
        email: 'used@example.com',
        name: 'Used',
        role: 'BILLING',
        expiresAt: new Date(Date.now() + 86400000),
        usedAt: new Date(),
      },
    ]);
    const result = await service.search('example', 'SUPERADMIN', {
      types: ['invite'],
      status: 'PENDING',
    });
    expect(result.groups[0].items.map((i) => i.id)).toEqual(['i-1']);
    expect(result.groups[0].items[0].status).toBe('PENDING');
  });

  it('searches landing content by key, section and copy text', async () => {
    prisma.landingContent.findMany.mockResolvedValue([
      {
        id: 'lc-1',
        section: 'hero',
        key: 'hero.title',
        locale: 'en',
        value: { text: 'Sell more, stress less' },
        isActive: true,
      },
      {
        id: 'lc-2',
        section: 'faq',
        key: 'faq.1.q',
        locale: 'en',
        value: { text: 'How do refunds work?' },
        isActive: true,
      },
    ]);
    const result = await service.search('stress less', 'SUPERADMIN', {
      types: ['landing'],
    });
    expect(result.groups[0].items.map((i) => i.id)).toEqual(['lc-1']);
    expect(result.groups[0].items[0].subtitle).toBe('hero · en');
  });

  it('links billing entities to their billing tab', async () => {
    prisma.invoice.findMany.mockResolvedValue([
      {
        id: 'inv-1',
        number: 'INV-2611-0001',
        status: 'OPEN',
        total: '500.00',
        currency: 'BDT',
        tenant: { name: 'Fixround2 Store', slug: 'fixround2' },
      },
    ]);
    prisma.paymentMethod.findMany.mockResolvedValue([
      { id: 'm-1', name: 'bKash', type: 'BKASH', accountNumber: '01700', isActive: true },
    ]);
    const result = await service.search('00', 'SUPERADMIN', {
      types: ['invoice', 'method'],
    });
    const byType = Object.fromEntries(
      result.groups.map((g) => [g.type, g.items[0].link]),
    );
    expect(byType.invoice).toBe('/billing?tab=invoices');
    expect(byType.method).toBe('/settings/payment-methods');
  });

  it('orders every Prisma leg with the Drizzle id tiebreaker', async () => {
    // Tied createdAt/sortOrder rows must order identically on both
    // legs (run90 search.reads groups[7] id/subtitle diff): each
    // Prisma orderBy ends with the unique id key in the same
    // direction as search.drizzle.ts ORDER BY.
    await service.search('acme', 'SUPERADMIN');
    const selects = prisma.__sqlCalls.filter((c: any) => /^SELECT/i.test(c.sql.trim()));
    expect(selects.length).toBeGreaterThanOrEqual(15);
    for (const c of selects) {
      expect(c.sql).toMatch(/ORDER BY[\s\S]*\bid\b/i);
    }
  });

  it('omits empty groups and totals only returned items', async () => {
    const result = await service.search('zzz-no-match', 'SUPERADMIN');
    expect(result.groups).toEqual([]);
    expect(result.total).toBe(0);
  });
});
