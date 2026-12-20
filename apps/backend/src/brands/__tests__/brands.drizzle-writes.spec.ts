import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { BrandsService } from '../brands.service';

/**
 * Dual-path write tests (packet17-D, 'brands.writes'). Real
 * ClosureFlagsService + injected registry; fakes for Prisma/
 * DatabaseService only — selection, SQL/params, error mapping.
 * Real-DB equivalence is the packet17d golden spec (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
installTenantContext(TENANT_ID);
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';
const REGISTRY = {
  'brands.reads': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'brands.writes': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  // packet66-B: known but never enabled here — slug gates stay Prisma.
  'brands.slug-existence': {
    owner: 'drizzle-migration',
    description: 'test registry entry (slug-existence closure, off)',
    expiry: 'test',
  },
};
const rawRow = {
  tenantId: TENANT_ID,
  id: 'brand-1',
  name: 'Acme',
  slug: 'acme',
  logo: null,
  isActive: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'brands.writes',
  });
type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
    options.push(opts);
    return (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}
function makePrisma() {
  return {
    brand: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue(rawRow),
      update: jest
        .fn()
        .mockResolvedValue({ ...rawRow, _count: { products: 0 } }),
      delete: jest.fn().mockResolvedValue(rawRow),
    },
  };
}
const inTenant = <T>(fn: () => Promise<T>, t = TENANT_ID) =>
  runWithTenant({ tenantId: t, slug: 'test' }, fn);
/** Pre-checks: slug empty, existence hit; count 0; writes return row. */
const happy: Handler = (text) =>
  text.includes('count(*)')
    ? [{ count: 0 }]
    : text.startsWith('SELECT b.id FROM')
      ? text.includes('b.slug')
        ? []
        : [{ id: 'brand-1', name: 'Acme' }]
      : [rawRow];

describe('BrandsService writes closure', () => {
  it('default off + master off + cohort mismatch: Prisma, db untouched; cohort match: Drizzle', async () => {
    const prisma = makePrisma();
    prisma.brand.findFirst.mockResolvedValue(null);
    const { database, withTenant } = makeDatabase(happy);
    const off = new BrandsService(
      attachSqlFake(prisma) as never,
      (database ?? attachSqlFake(prisma)) as never,
      makeFlags({}),
    );
    await inTenant(() => off.create({ name: 'Acme', slug: 'acme' }));
    const masterOff = new BrandsService(
      attachSqlFake(prisma) as never,
      (database ?? attachSqlFake(prisma)) as never,
      makeFlags({ DRIZZLE_CLOSURES: 'brands.writes' }),
    );
    await inTenant(() => masterOff.create({ name: 'Acme', slug: 'acme' }));
    const cohort = new BrandsService(
      attachSqlFake(prisma) as never,
      (database ?? attachSqlFake(prisma)) as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'brands.writes',
        DRIZZLE_CLOSURE_BRANDS_WRITES_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await inTenant(() => cohort.create({ name: 'Acme', slug: 'acme' }));
    expect(prisma.brand.create).toHaveBeenCalledTimes(3);
    expect(withTenant).not.toHaveBeenCalled();
    await inTenant(
      () => cohort.create({ name: 'Acme', slug: 'acme' }),
      OTHER_TENANT_ID,
    );
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant.mock.calls[0][0]).toBe(OTHER_TENANT_ID);
  });

  it('enabled create: slug check + INSERT AS b in one write tx, tenant_id=$1', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(happy);
    const svc = new BrandsService(
      attachSqlFake(prisma) as never,
      (database ?? attachSqlFake(prisma)) as never,
      enabled(),
    );
    await expect(
      inTenant(() => svc.create({ name: 'Acme', slug: 'acme' })),
    ).resolves.toEqual(rawRow);
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    expect(calls[0].params).toEqual([TENANT_ID, 'acme']);
    expect(calls[1].text).toContain('INSERT INTO "Brand" AS b');
    expect(calls[1].params?.[0]).toBe(TENANT_ID);
    expect(calls[1].params?.slice(2)).toEqual(['Acme', 'acme', null, true]);
    expect(prisma.brand.create).not.toHaveBeenCalled();
  });

  it('enabled create duplicate slug -> Conflict, no INSERT; 23505 race -> P2002 raw', async () => {
    const dup = makeDatabase(() => [{ id: 'brand-9' }]);
    const svc = new BrandsService(
      makePrisma() as never,
      dup.database as never,
      enabled(),
    );
    await expect(
      inTenant(() => svc.create({ name: 'Acme', slug: 'acme' })),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(dup.calls).toHaveLength(1);
    const race = makeDatabase((text) => {
      if (text.startsWith('INSERT'))
        throw Object.assign(new Error('dup'), { code: '23505' });
      return [];
    });
    const svc2 = new BrandsService(
      makePrisma() as never,
      race.database as never,
      enabled(),
    );
    await expect(
      inTenant(() => svc2.create({ name: 'Acme', slug: 'acme' })),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('enabled update: provided fields only, updatedAt bump, _count attached; missing -> NotFound', async () => {
    const { database, calls } = makeDatabase(happy);
    const svc = new BrandsService(
      makePrisma() as never,
      database as never,
      enabled(),
    );
    const result = await inTenant(() =>
      svc.update('brand-1', { name: 'Acme 2' }),
    );
    expect(result._count).toEqual({ products: 0 });
    const upd = calls.find((c) => c.text.startsWith('UPDATE'));
    expect(upd?.text).toContain('UPDATE "Brand" AS b SET name = $3');
    expect(upd?.text).toContain('"updatedAt" = (now() AT TIME ZONE');
    expect(upd?.params).toEqual([TENANT_ID, 'brand-1', 'Acme 2']);
    const missing = makeDatabase(() => []);
    const svc2 = new BrandsService(
      makePrisma() as never,
      missing.database as never,
      enabled(),
    );
    await expect(
      inTenant(() => svc2.update('nope', { name: 'x' })),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('enabled remove: products guard exact message, no DELETE; clean deletes', async () => {
    const blocked = makeDatabase((text) =>
      text.includes('count(*)')
        ? [{ count: 2 }]
        : [{ id: 'brand-1', name: 'Acme' }],
    );
    const svc = new BrandsService(
      makePrisma() as never,
      blocked.database as never,
      enabled(),
    );
    await expect(inTenant(() => svc.remove('brand-1'))).rejects.toThrow(
      'Cannot delete brand "Acme": 2 product(s) are associated with it',
    );
    expect(blocked.calls.some((c) => c.text.startsWith('DELETE'))).toBe(false);
    const clean = makeDatabase(happy);
    const svc2 = new BrandsService(
      makePrisma() as never,
      clean.database as never,
      enabled(),
    );
    await expect(inTenant(() => svc2.remove('brand-1'))).resolves.toEqual(
      rawRow,
    );
    expect(
      clean.calls.find((c) => c.text.startsWith('DELETE'))?.text,
    ).toContain('DELETE FROM "Brand" AS b');
  });

  it('enabled but unwired / Drizzle error: throws, never Prisma fallback', async () => {
    const prisma = makePrisma();
    const unwired = new BrandsService(attachSqlFake(prisma as never), undefined, enabled());
    await expect(
      inTenant(() => unwired.create({ name: 'A', slug: 'a' })),
    ).rejects.toThrow('brands.writes');
    const boom = makeDatabase(() => {
      throw new Error('boom');
    });
    const svc = new BrandsService(
      attachSqlFake(prisma) as never,
      undefined,
      enabled(),
    );
    await expect(
      inTenant(() => svc.create({ name: 'A', slug: 'a' })),
    ).rejects.toThrow('boom');
    expect(prisma.brand.create).not.toHaveBeenCalled();
  });
});
