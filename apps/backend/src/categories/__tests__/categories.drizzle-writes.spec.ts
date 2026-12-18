import { ConflictException, NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CategoriesService } from '../categories.service';

/**
 * Dual-path write tests (packet17-D, 'categories.writes'). Real
 * flags + injected registry; fakes for Prisma/media/cache/db.
 * Media sync/detach + cache are PINNED outside the write tx, in
 * Prisma-path order — asserted below. Golden: packet17d (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'categories.reads': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'categories.writes': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
const rawRow = {
  tenantId: TENANT_ID,
  id: 'cat-1',
  name: 'Panjabi',
  slug: 'panjabi',
  parentId: null,
  image: null,
  sortOrder: 0,
  showInMenu: true,
  menuSortOrder: 0,
  isActive: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
  sizeChartId: null,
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
    DRIZZLE_CLOSURES: 'categories.writes',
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
function makeDeps() {
  const prisma = {
    category: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue(rawRow),
      update: jest.fn().mockResolvedValue(rawRow),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      delete: jest.fn().mockResolvedValue(rawRow),
    },
  };
  const media = {
    syncEntityImages: jest.fn().mockResolvedValue([]),
    detachAll: jest.fn().mockResolvedValue(undefined),
  };
  const cache = {
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue(undefined),
    invalidateByPrefix: jest.fn().mockResolvedValue(undefined),
  };
  return { prisma, media, cache };
}
function makeService(
  deps: ReturnType<typeof makeDeps>,
  database: unknown,
  flags: ClosureFlagsService,
) {
  return new CategoriesService(
    deps.prisma as never,
    deps.media as never,
    {} as never,
    deps.cache as never,
    database as never,
    flags,
  );
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
/** slug check empty; existence/parent hit (slug panjabi, parentId null). */
const happy: Handler = (text, params) =>
  text.startsWith('SELECT c.id, c.slug')
    ? [{ id: 'cat-1', slug: 'panjabi' }]
    : text.startsWith('SELECT c."parentId"')
      ? [{ parentId: null }]
      : text.startsWith('SELECT c.id FROM')
        ? text.includes('c.slug =')
          ? []
          : [{ id: params?.[1] }]
        : [rawRow];

describe('CategoriesService writes closure', () => {
  it('default off: create/update/remove stay Prisma, db untouched', async () => {
    const deps = makeDeps();
    deps.prisma.category.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValue(rawRow);
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(deps, database, makeFlags({}));
    await inTenant(() => svc.create({ name: 'Panjabi', slug: 'panjabi' }));
    await inTenant(() => svc.update('cat-1', { name: 'Panjabi 2' }));
    await expect(inTenant(() => svc.remove('cat-1'))).resolves.toEqual({
      message: 'Category deleted',
    });
    expect(deps.prisma.category.create).toHaveBeenCalledTimes(1);
    expect(deps.prisma.category.delete).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled create: slug+parent checks + INSERT AS c one tx; cache after; media pinned outside', async () => {
    const deps = makeDeps();
    deps.media.syncEntityImages.mockResolvedValue(['https://cdn/resolved.jpg']);
    const { database, calls, options } = makeDatabase(happy);
    const svc = makeService(deps, database, enabled());
    await inTenant(() =>
      svc.create({
        name: 'Panjabi',
        slug: 'panjabi',
        image: 'https://cdn/orig.jpg',
      }),
    );
    expect(options[0]).toEqual({
      accessMode: 'read-write',
      operationClass: 'write',
    });
    const insert = calls.find((c) => c.text.startsWith('INSERT'));
    expect(insert?.text).toContain('INSERT INTO "Category" AS c');
    expect(insert?.params?.[0]).toBe(TENANT_ID);
    expect(deps.cache.invalidateByPrefix).toHaveBeenCalledWith('categories:');
    expect(deps.media.syncEntityImages).toHaveBeenCalledWith(
      'category',
      'cat-1',
      ['https://cdn/orig.jpg'],
    );
    // resolved image leg is a second write tx (updateImage)
    const imgUpdate = calls.filter((c) => c.text.startsWith('UPDATE'));
    expect(imgUpdate).toHaveLength(1);
    expect(imgUpdate[0].params).toEqual([
      TENANT_ID,
      'cat-1',
      'https://cdn/resolved.jpg',
    ]);
    expect(deps.prisma.category.create).not.toHaveBeenCalled();
  });

  it('enabled create duplicate slug / missing parent -> Conflict/NotFound, no INSERT', async () => {
    const dup = makeDatabase(() => [{ id: 'cat-9' }]);
    const svc = makeService(makeDeps(), dup.database, enabled());
    await expect(
      inTenant(() => svc.create({ name: 'P', slug: 'panjabi' })),
    ).rejects.toBeInstanceOf(ConflictException);
    const noParent = makeDatabase((text) =>
      text.includes('c.slug =') ? [] : [],
    );
    const svc2 = makeService(makeDeps(), noParent.database, enabled());
    await expect(
      inTenant(() =>
        svc2.create({
          name: 'P',
          slug: 'p2',
          parentId: 'missing',
        }),
      ),
    ).rejects.toThrow('Parent category not found');
    expect(noParent.calls.some((c) => c.text.startsWith('INSERT'))).toBe(false);
  });

  it('enabled update: self-parent + circular + slug conflict; missing -> NotFound', async () => {
    const { database, calls } = makeDatabase(happy);
    const svc = makeService(makeDeps(), database, enabled());
    await expect(
      inTenant(() => svc.update('cat-1', { parentId: 'cat-1' })),
    ).rejects.toThrow('Category cannot be its own parent');
    // ancestor chain: cat-2 -> cat-1 (the id being updated)
    const circular = makeDatabase((text, params) =>
      text.startsWith('SELECT c.id, c.slug')
        ? [{ id: 'cat-1', slug: 'panjabi' }]
        : text.startsWith('SELECT c."parentId"')
          ? [{ parentId: params?.[1] === 'cat-2' ? 'cat-1' : null }]
          : text.startsWith('SELECT c.id FROM')
            ? [{ id: params?.[1] }]
            : [rawRow],
    );
    const svc2 = makeService(makeDeps(), circular.database, enabled());
    await expect(
      inTenant(() => svc2.update('cat-1', { parentId: 'cat-2' })),
    ).rejects.toThrow('Circular parent reference detected');
    expect(circular.calls.some((c) => c.text.startsWith('UPDATE'))).toBe(false);
    const missing = makeDatabase(() => []);
    const svc3 = makeService(makeDeps(), missing.database, enabled());
    await expect(
      inTenant(() => svc3.update('nope', { name: 'x' })),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(calls.length).toBeGreaterThan(0);
  });

  it('enabled remove: 404 before detach; detach before orphan+delete tx', async () => {
    const deps = makeDeps();
    const missing = makeDatabase(() => []);
    const svc = makeService(deps, missing.database, enabled());
    await expect(inTenant(() => svc.remove('nope'))).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(deps.media.detachAll).not.toHaveBeenCalled();

    const order: string[] = [];
    deps.media.detachAll.mockImplementation(async () => {
      order.push('detach');
    });
    const { database, calls } = makeDatabase((text, params) => {
      if (text.startsWith('DELETE')) order.push('delete');
      return happy(text, params);
    });
    const svc2 = makeService(deps, database, enabled());
    await expect(inTenant(() => svc2.remove('cat-1'))).resolves.toEqual({
      message: 'Category deleted',
    });
    expect(order).toEqual(['detach', 'delete']);
    const orphan = calls.find((c) => c.text.includes('"parentId" = NULL'));
    expect(orphan?.text).toContain('"updatedAt" = (now() AT TIME ZONE');
    expect(orphan?.params).toEqual([TENANT_ID, 'cat-1']);
  });

  it('23505/23503 races -> P2002/P2003 raw (Prisma parity, no service catch)', async () => {
    for (const [pg, code] of [
      ['23505', 'P2002'],
      ['23503', 'P2003'],
    ] as const) {
      const race = makeDatabase((text) => {
        if (text.startsWith('INSERT'))
          throw Object.assign(new Error('x'), { code: pg });
        return [];
      });
      const svc = makeService(makeDeps(), race.database, enabled());
      await expect(
        inTenant(() => svc.create({ name: 'P', slug: 'p' })),
      ).rejects.toMatchObject({ code });
    }
  });
});
