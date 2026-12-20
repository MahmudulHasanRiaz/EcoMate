import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
/**
 * BlockedEntriesService.listBlockedPhones — the manual phone-block
 * source for the store-bridge hashed snapshot. Injected/module-graph
 * deps are mocked; normalizePhone is a faithful BD canonicaliser
 * (01…/880…/+880… -> +880…) so legacy stored formats collapse.
 */
jest.mock('../../tenancy/tenant-context', () => ({
  tenantCompound: (v: unknown) => v,
  tenantStorage: { getStore: () => ({ tenantId: '11111111-1111-4111-8111-111111111111', slug: 'test' }), enterWith: () => undefined },
  runWithTenant: (_ctx: unknown, fn: () => unknown) => fn(),
  getTenantContext: () => ({ tenantId: '11111111-1111-4111-8111-111111111111', slug: 'test' }),
  getTenantId: () => '11111111-1111-4111-8111-111111111111',
  requireTenantId: () => '11111111-1111-4111-8111-111111111111',
}));
jest.mock('../../tenancy/tenant-job', () => ({
  runPerTenant: jest.fn(async () => undefined),
}));
jest.mock('../../tenancy/tenant-registry.service', () => ({
  TenantRegistryService: class {},
}));
jest.mock('../../prisma/prisma.service', () => ({ PrismaService: class {} }));
jest.mock('../../common/worker-mode', () => ({
  schedulersEnabled: () => false,
}));
jest.mock('../../common/utils/phone-utils', () => ({
  normalizePhone: (raw: unknown) => {
    if (typeof raw !== 'string') return null;
    let s = raw.replace(/[\s\-()]/g, '').replace(/^\+/, '').replace(/\D/g, '');
    if (s.startsWith('880')) s = '0' + s.slice(3);
    return /^01[3-9]\d{8}$/.test(s) ? `+88${s}` : null;
  },
}));

import { BlockedEntriesService } from '../blocked-entries.service';

function makeSvc(pages: Array<Array<{ phone: string }>>) {
  let offset = 0;
  const findMany = jest.fn(async (_args: any) => {
    const all = pages.flat();
    const rows = all.slice(offset, offset + 3);
    offset += rows.length;
    return rows;
  });
  const prisma: any = { blockedPhone: { findMany } };
  return { svc: new BlockedEntriesService(attachSqlFake(prisma), undefined, attachSqlFake(prisma) as never), findMany, prisma };
}

describe('listBlockedPhones', () => {
  it('queries active, non-whitelisted, manual, unexpired blocks only', async () => {
    const { svc, findMany, prisma } = makeSvc([[{ phone: '01712345678' }]]);
    await expect(svc.listBlockedPhones(2001)).resolves.toEqual([
      '+8801712345678',
    ]);
    const arg = findMany.mock.calls[0][0];
    expect(arg.where).toMatchObject({
      isActive: true,
      whitelisted: false,
      autoBlocked: false,
    });
    expect(prisma.__sqlCalls.some((c: any) => c.sql.includes('"expiresAt" IS NULL'))).toBe(true);
    expect(arg.select).toEqual({ phone: true });
    // No hand-rolled tenantId: tenant context scopes the read, exactly
    // like findBlockedPhone/findAll in the same service.
    expect(arg.where).not.toHaveProperty('tenantId');
  });

  it('canonicalises legacy formats, dedupes, and pages past duplicates to fill the limit', async () => {
    const { svc, findMany, prisma } = makeSvc([
      [
        { phone: '01712345678' },
        { phone: '+8801712345678' }, // same number, stored format differs
        { phone: 'not-a-phone' }, // never matches the BD guard: skipped
        { phone: '8801812345678' },
        { phone: '01912345678' },
      ],
    ]);
    await expect(svc.listBlockedPhones(3)).resolves.toEqual([
      '+8801712345678',
      '+8801812345678',
      '+8801912345678',
    ]);
    // First page (take=3) yielded one distinct number, so it paged on
    // instead of reporting a short, falsely-untruncated list.
    const pages = prisma.__sqlCalls.filter((c: any) => c.sql.includes('"BlockedPhone"'));
    expect(pages.length).toBeGreaterThan(1);
    expect(pages[1].params[3]).toBe(3);
  });

  it('respects the limit exactly (caller asks MAX+1 to detect truncation)', async () => {
    const { svc } = makeSvc([
      [
        { phone: '01712345678' },
        { phone: '01812345678' },
        { phone: '01912345678' },
      ],
    ]);
    await expect(svc.listBlockedPhones(2)).resolves.toHaveLength(2);
  });

  it('returns [] without querying for a non-positive or junk limit', async () => {
    const { svc, findMany, prisma } = makeSvc([[{ phone: '01712345678' }]]);
    await expect(svc.listBlockedPhones(0)).resolves.toEqual([]);
    await expect(svc.listBlockedPhones(-5)).resolves.toEqual([]);
    await expect(svc.listBlockedPhones(NaN)).resolves.toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('empty table is a known-empty list, not an error', async () => {
    const { svc } = makeSvc([[]]);
    await expect(svc.listBlockedPhones(10)).resolves.toEqual([]);
  });
});
