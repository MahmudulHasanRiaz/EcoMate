import { installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant, tenantStorage } from '../../tenancy/tenant-context';
import { BrandsService } from '../brands.service';
import {
  BrandsSlugExistenceDrizzleRepository,
  selectBrandsSlugExistence,
} from '../brands-slug-existence-drizzle.repository';

/**
 * Packet66-B unit: 'brands.slug-existence'
 * selection + SQL shape + create/update slug-gate
 * parity. Flag OFF / context-less = Prisma;
 * enabled-but-unwired throws; id-only select
 * (existence / self-id only consumed; probe narrows
 * the Prisma full row to id — pinned read-width),
 * tenant_id = $1, slug = $2, read-only tx, 409s
 * identical, update findOne 404 gate still first,
 * self-slug passes, create/update legs stay Prisma
 * on both paths and 'brands.writes' keeps
 * precedence. Real-DB equivalence + isolation is
 * the packet66b golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const KEY = 'brands.slug-existence';
// create/update check 'brands.writes' first, update
// also reaches findOne ('brands.reads'); the test
// registry mirrors the real one.
const REGISTRY = {
  [KEY]: { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'brands.writes': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'brands.reads': { owner: 'drizzle-migration', description: 't', expiry: 't' },
};
const flags = (on: boolean, writesOn = false) =>
  new ClosureFlagsService({
    env: (on || writesOn
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: [
            ...(on ? [KEY] : []),
            ...(writesOn ? ['brands.writes'] : []),
          ].join(','),
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

// Slug 'acme' belongs to brand-1, 'globex' to brand-2.
const SLUGS: Record<string, string> = { acme: 'brand-1', globex: 'brand-2' };

function makeDatabase() {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const options: unknown[] = [];
  const database = {
    withTenant: async (
      _tenantId: string,
      fn: (tx: {
        query: (sql: string, params?: unknown[]) => Promise<unknown[]>;
      }) => Promise<unknown>,
      opts?: unknown,
    ) => {
      options.push(opts);
      return fn({
        query: async (sql: string, params?: unknown[]) => {
          calls.push({ sql, params });
          // New existence probe (unaliased, id-only).
          if (sql.includes('SELECT id FROM "Brand" WHERE')) {
            const id = SLUGS[params?.[1] as string];
            return id ? [{ id }] : [];
          }
          // 'brands.writes' legs (one-tx create/update).
          if (sql.includes('SELECT b.id FROM "Brand" b')) {
            if (sql.includes('b.slug = $2')) {
              const id = SLUGS[params?.[1] as string];
              return id ? [{ id }] : [];
            }
            const id = params?.[1] as string;
            return id === 'brand-1' || id === 'brand-2' ? [{ id }] : [];
          }
          if (sql.includes('count(*)::int AS count')) return [{ count: 0 }];
          if (sql.includes('UPDATE "Brand" AS b')) {
            return [{
              tenantId: TENANT, id: params?.[1], name: 'Existing',
              slug: params?.[2] ?? 'acme', logo: null, isActive: true,
              createdAt: new Date('2026-12-18T00:00:00.000Z'),
              updatedAt: new Date('2026-12-18T00:00:00.000Z'),
            }];
          }
          if (sql.includes('INSERT INTO "Brand" AS b')) {
            return [
              {
                tenantId: TENANT,
                id: 'brand-new',
                name: params?.[2],
                slug: params?.[3],
                logo: null,
                isActive: true,
                createdAt: new Date('2026-12-18T00:00:00.000Z'),
                updatedAt: new Date('2026-12-18T00:00:00.000Z'),
              },
            ];
          }
          throw new Error(`unexpected SQL: ${sql}`);
        },
      });
    },
  };
  return { database, calls, options };
}

function prismaFake() {
  const findFirst = jest.fn(
    async (args: { where: { id?: string; slug?: string } }) => {
      if (args.where.slug !== undefined) {
        const id = SLUGS[args.where.slug];
        return id
          ? {
              id,
              name: 'Existing',
              slug: args.where.slug,
              logo: null,
              isActive: true,
              createdAt: new Date(),
              updatedAt: new Date(),
            }
          : null;
      }
      // findOne leg (update 404 gate).
      return args.where.id === 'brand-1' || args.where.id === 'brand-2'
        ? {
            id: args.where.id,
            name: 'Existing',
            slug: args.where.id === 'brand-1' ? 'acme' : 'globex',
            logo: null,
            isActive: true,
            createdAt: new Date(),
            updatedAt: new Date(),
            _count: { products: 0 },
          }
        : null;
    },
  );
  const create = jest.fn(async (args: { data: object }) => ({
    id: 'brand-new',
    logo: null,
    isActive: true,
    ...args.data,
  }));
  const update = jest.fn(
    async (args: { where: { id: string }; data: object }) => ({
      id: args.where.id,
      name: 'Existing',
      slug: 'acme',
      ...args.data,
      _count: { products: 0 },
    }),
  );
  return {
    prisma: { brand: { findFirst, create, update } },
    findFirst,
    create,
    update,
  };
}
const slugProbes = (fake: ReturnType<typeof prismaFake>) =>
  fake.findFirst.mock.calls.filter(
    (c) => (c[0] as { where: { slug?: string } }).where.slug !== undefined,
  );

function service(
  prisma: unknown,
  database: unknown,
  on: boolean,
  writesOn = false,
): BrandsService {
  return new BrandsService(
    prisma as never,
    database as never,
    flags(on, writesOn),
  );
}

describe('packet66-B slug-existence selector', () => {


  it('context-less throws (no Prisma fallback) even with flag ON', () => {
    const { database } = makeDatabase();
    const repo = new BrandsSlugExistenceDrizzleRepository(database as never);
    tenantStorage.exit(() =>
      expect(() => selectBrandsSlugExistence(flags(true), repo)).toThrow(
        /Tenant context/,
      ),
    );
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { database } = makeDatabase();
    const repo = new BrandsSlugExistenceDrizzleRepository(database as never);
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectBrandsSlugExistence(flags(true), repo)).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() => selectBrandsSlugExistence(flags(true), undefined)).toThrow(
        /brands\.slug-existence.*not wired/,
      );
    });
  });
});

describe('packet66-B slug-existence SQL shape', () => {
  it('probe: id only, tenant_id=$1, slug=$2, read-only; missing maps null', async () => {
    const { database, calls, options } = makeDatabase();
    const repo = new BrandsSlugExistenceDrizzleRepository(database as never);
    await expect(repo.findBrandIdBySlug(TENANT, 'acme')).resolves.toEqual({
      id: 'brand-1',
    });
    await expect(repo.findBrandIdBySlug(TENANT, 'initech')).resolves.toBeNull();
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls[0].sql).toContain('SELECT id FROM "Brand"');
    expect(calls[0].sql).toContain('WHERE tenant_id = $1 AND slug = $2');
    for (const col of ['name', 'logo', 'isActive', 'createdAt', 'updatedAt'])
      expect(calls[0].sql).not.toContain(col);
    expect(calls.map((c) => c.params)).toEqual([
      [TENANT, 'acme'],
      [TENANT, 'initech'],
    ]);
  });
});

describe('packet66-B create slug-gate (SQL one-tx)', () => {
  it('taken slug -> 409, create untouched, Prisma untouched', async () => {
    const { database, calls } = makeDatabase();
    const on = prismaFake();
    await expect(
      inTenant(() =>
        service(on.prisma, database, true).create({
          name: 'Acme 2',
          slug: 'acme',
        }),
      ),
    ).rejects.toThrow('Brand with this slug already exists');
    expect(slugProbes(on)).toHaveLength(0);
    expect(on.create).not.toHaveBeenCalled();
    expect(calls.map((c) => c.params)).toEqual([[TENANT, 'acme']]);
  });

  it('free slug: gate passes, INSERT via SQL', async () => {
    const dto = { name: 'Initech', slug: 'initech' };
    const { database, calls } = makeDatabase();
    const on = prismaFake();
    const b: any = await inTenant(() =>
      service(on.prisma, database, true).create(dto),
    );
    expect(b).toMatchObject({ name: 'Initech', slug: 'initech' });
    expect(slugProbes(on)).toHaveLength(0);
    expect(on.create).not.toHaveBeenCalled();
    expect(calls[0].params).toEqual([TENANT, 'initech']);
    expect(calls.some((c) => c.sql.includes('INSERT INTO "Brand" AS b'))).toBe(true);
  });
});

describe('packet66-B update slug-gate (SQL one-tx)', () => {
  it('other brand slug -> 409, update untouched', async () => {
    const { database, calls } = makeDatabase();
    const on = prismaFake();
    await expect(
      inTenant(() =>
        service(on.prisma, database, true).update('brand-2', { slug: 'acme' }),
      ),
    ).rejects.toThrow('Brand with this slug already exists');
    expect(slugProbes(on)).toHaveLength(0);
    expect(on.update).not.toHaveBeenCalled();
    expect(calls.map((c) => c.params)).toEqual([
      [TENANT, 'brand-2'],
      [TENANT, 'acme'],
    ]);
  });

  it('self slug passes; free slug passes; UPDATE via SQL', async () => {
    for (const slug of ['acme', 'acme-2']) {
      const { database } = makeDatabase();
      const on = prismaFake();
      const b: any = await inTenant(() =>
        service(on.prisma, database, true).update('brand-1', { slug }),
      );
      expect(b).toMatchObject({ id: 'brand-1', slug });
      expect(slugProbes(on)).toHaveLength(0);
      expect(on.update).not.toHaveBeenCalled();
    }
  });

  it('missing brand -> 404 first, slug probe never runs', async () => {
    const { database, calls } = makeDatabase();
    const on = prismaFake();
    await expect(
      inTenant(() =>
        service(on.prisma, database, true).update('brand-x', {
          slug: 'acme',
        }),
      ),
    ).rejects.toThrow('Brand with ID brand-x not found');
    expect(calls).toHaveLength(1);
    expect(on.update).not.toHaveBeenCalled();
  });

  it('no slug in dto -> no slug probe, UPDATE via SQL', async () => {
    const { database, calls } = makeDatabase();
    const on = prismaFake();
    await inTenant(() =>
      service(on.prisma, database, true).update('brand-1', { name: 'Acme 2' }),
    );
    expect(calls.some((c) => c.sql.includes('b.slug = $2'))).toBe(false);
    expect(slugProbes(on)).toHaveLength(0);
    expect(on.update).not.toHaveBeenCalled();
  });

  it('context-less throws tenant-required (both gates)', async () => {
    const fake = prismaFake();
    const { database } = makeDatabase();
    await tenantStorage.exit(async () => {
      await expect(
        service(fake.prisma, database, true).create({
          name: 'Acme 2',
          slug: 'acme',
        }),
      ).rejects.toThrow(/Tenant context/);
      await expect(
        service(fake.prisma, database, true).update('brand-2', { slug: 'acme' }),
      ).rejects.toThrow(/Tenant context/);
    });
    expect(slugProbes(fake)).toHaveLength(0);
  });

  it('unwired throws writes-not-wired, Prisma untouched', async () => {
    const fake = prismaFake();
    await expect(
      inTenant(() =>
        service(fake.prisma, undefined, true).create({
          name: 'Initech',
          slug: 'initech',
        }),
      ),
    ).rejects.toThrow(/brands\.writes.*not wired/);
    await expect(
      inTenant(() =>
        service(fake.prisma, undefined, true).update('brand-1', {
          slug: 'acme-2',
        }),
      ),
    ).rejects.toThrow(/brands\.writes.*not wired/);
    expect(slugProbes(fake)).toHaveLength(0);
    expect(fake.create).not.toHaveBeenCalled();
    expect(fake.update).not.toHaveBeenCalled();
  });
});
