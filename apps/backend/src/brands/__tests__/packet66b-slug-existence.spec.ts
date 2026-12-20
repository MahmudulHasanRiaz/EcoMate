import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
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
          // 'brands.writes' create legs (precedence test):
          // slug pre-check is aliased, INSERT ... RETURNING.
          if (sql.includes('SELECT b.id FROM "Brand" b')) return [];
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
  it('flag OFF / unwired flags = Prisma (null), even in context', () => {
    const { database } = makeDatabase();
    const repo = new BrandsSlugExistenceDrizzleRepository(database as never);
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectBrandsSlugExistence(flags(false), repo)).toBeNull();
      expect(selectBrandsSlugExistence(undefined, repo)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { database } = makeDatabase();
    const repo = new BrandsSlugExistenceDrizzleRepository(database as never);
    expect(selectBrandsSlugExistence(flags(true), repo)).toBeNull();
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

describe('packet66-B create slug-gate parity', () => {
  it('taken slug -> 409 on both paths, create untouched', async () => {
    const off = prismaFake();
    await expect(
      inTenant(() =>
        service(off.prisma, undefined, false).create({
          name: 'Acme 2',
          slug: 'acme',
        }),
      ),
    ).rejects.toThrow('Brand with this slug already exists');
    expect(slugProbes(off)[0][0]).toEqual({ where: { slug: 'acme' } });
    expect(off.create).not.toHaveBeenCalled();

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

  it('free slug: gate passes, create stays Prisma, identical args', async () => {
    const dto = { name: 'Initech', slug: 'initech' };
    const off = prismaFake();
    const a = await inTenant(() =>
      service(off.prisma, undefined, false).create(dto),
    );
    const { database, calls } = makeDatabase();
    const on = prismaFake();
    const b = await inTenant(() =>
      service(on.prisma, database, true).create(dto),
    );
    expect(b).toEqual(a);
    expect(slugProbes(on)).toHaveLength(0);
    expect(on.create.mock.calls).toEqual(off.create.mock.calls);
    expect(calls.map((c) => c.params)).toEqual([[TENANT, 'initech']]);
  });
});

describe('packet66-B update slug-gate parity', () => {
  it('other brand slug -> 409 both paths, update untouched', async () => {
    const off = prismaFake();
    await expect(
      inTenant(() =>
        service(off.prisma, undefined, false).update('brand-2', {
          slug: 'acme',
        }),
      ),
    ).rejects.toThrow('Brand with this slug already exists');
    expect(off.update).not.toHaveBeenCalled();

    const { database, calls } = makeDatabase();
    const on = prismaFake();
    await expect(
      inTenant(() =>
        service(on.prisma, database, true).update('brand-2', { slug: 'acme' }),
      ),
    ).rejects.toThrow('Brand with this slug already exists');
    expect(slugProbes(on)).toHaveLength(0);
    expect(on.update).not.toHaveBeenCalled();
    expect(calls.map((c) => c.params)).toEqual([[TENANT, 'acme']]);
  });

  it('self slug passes; free slug passes; update stays Prisma identical', async () => {
    for (const slug of ['acme', 'acme-2']) {
      const off = prismaFake();
      const a = await inTenant(() =>
        service(off.prisma, undefined, false).update('brand-1', { slug }),
      );
      const { database } = makeDatabase();
      const on = prismaFake();
      const b = await inTenant(() =>
        service(on.prisma, database, true).update('brand-1', { slug }),
      );
      expect(b).toEqual(a);
      expect(slugProbes(on)).toHaveLength(0);
      expect(on.update.mock.calls).toEqual(off.update.mock.calls);
    }
  });

  it('missing brand -> findOne 404 first both paths, slug probe never runs', async () => {
    const off = prismaFake();
    await expect(
      inTenant(() =>
        service(off.prisma, undefined, false).update('brand-x', {
          slug: 'acme',
        }),
      ),
    ).rejects.toThrow('Brand with ID brand-x not found');
    expect(slugProbes(off)).toHaveLength(0);

    const { database, calls } = makeDatabase();
    const on = prismaFake();
    await expect(
      inTenant(() =>
        service(on.prisma, database, true).update('brand-x', { slug: 'acme' }),
      ),
    ).rejects.toThrow('Brand with ID brand-x not found');
    expect(calls).toHaveLength(0);
    expect(on.update).not.toHaveBeenCalled();
  });

  it('no slug in dto -> no probe on either path', async () => {
    const { database, calls } = makeDatabase();
    const on = prismaFake();
    await inTenant(() =>
      service(on.prisma, database, true).update('brand-1', { name: 'Acme 2' }),
    );
    expect(calls).toHaveLength(0);
    expect(slugProbes(on)).toHaveLength(0);
    expect(on.update).toHaveBeenCalledTimes(1);
  });

  it('context-less flag ON stays Prisma (both gates)', async () => {
    const fake = prismaFake();
    await expect(
      service(fake.prisma, undefined, true).create({
        name: 'Acme 2',
        slug: 'acme',
      }),
    ).rejects.toThrow('Brand with this slug already exists');
    await expect(
      service(fake.prisma, undefined, true).update('brand-2', { slug: 'acme' }),
    ).rejects.toThrow('Brand with this slug already exists');
    expect(slugProbes(fake)).toHaveLength(2);
  });

  it('flag ON in context but unwired throws, Prisma slug probe untouched', async () => {
    const fake = prismaFake();
    await expect(
      inTenant(() =>
        service(fake.prisma, undefined, true).create({
          name: 'Initech',
          slug: 'initech',
        }),
      ),
    ).rejects.toThrow(/brands\.slug-existence.*not wired/);
    await expect(
      inTenant(() =>
        service(fake.prisma, undefined, true).update('brand-1', {
          slug: 'acme-2',
        }),
      ),
    ).rejects.toThrow(/brands\.slug-existence.*not wired/);
    expect(slugProbes(fake)).toHaveLength(0);
    expect(fake.create).not.toHaveBeenCalled();
    expect(fake.update).not.toHaveBeenCalled();
  });

  it('brands.writes ON keeps precedence over slug-existence flag', async () => {
    const { database, calls } = makeDatabase();
    const fake = prismaFake();
    const result = await inTenant(() =>
      service(fake.prisma, database, true, true).create({
        name: 'Initech',
        slug: 'initech',
      }),
    );
    expect(result).toMatchObject({ slug: 'initech' });
    // Writes-repository SQL only; existence probe never ran.
    expect(
      calls.some((c) => c.sql.includes('SELECT id FROM "Brand" WHERE')),
    ).toBe(false);
    expect(fake.findFirst).not.toHaveBeenCalled();
    expect(fake.create).not.toHaveBeenCalled();
  });
});
