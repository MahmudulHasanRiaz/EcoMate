import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { AttributesService } from '../attributes.service';
import {
  AttributesCreateNameExistenceDrizzleRepository,
  selectAttributesCreateNameExistence,
} from '../attributes-create-name-existence-drizzle.repository';

/**
 * Packet64-B unit: 'attributes.create-name-existence'
 * selection + SQL shape + create gate parity.
 * Flag OFF / context-less = Prisma; enabled-but-unwired
 * throws; id-only select (existence is the only
 * consumed outcome; probe narrows the Prisma full row
 * to id — pinned read-width), tenant_id = $1, exact
 * name = $2, read-only tx, 409 identical, attribute +
 * values create stays Prisma on both paths and
 * 'attributes.writes' keeps precedence. Real-DB
 * equivalence + isolation is the packet64b golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const KEY = 'attributes.create-name-existence';
// create checks 'attributes.writes' first; the test
// registry mirrors the real one for both keys (the
// new key registers in packet64 integration).
const REGISTRY = {
  [KEY]: { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'attributes.writes': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
const flags = (on: boolean, writesOn = false) =>
  new ClosureFlagsService({
    env: (on || writesOn
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: [
            ...(on ? [KEY] : []),
            ...(writesOn ? ['attributes.writes'] : []),
          ].join(','),
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

function makeDatabase(state: { existing: boolean }) {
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
          // New existence probe (unaliased).
          if (sql.includes('FROM "Attribute" WHERE')) {
            return state.existing ? [{ id: 'a-existing' }] : [];
          }
          // 'attributes.writes' repository legs (precedence test).
          if (sql.includes('FROM "Attribute" a')) return [];
          if (sql.includes('INSERT INTO "Attribute" AS a')) {
            return [
              {
                tenantId: TENANT,
                id: 'a-new',
                name: params?.[2],
                swatchFit: null,
                createdAt: new Date('2026-12-18T00:00:00.000Z'),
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

function prismaFake(state: { existing: boolean }) {
  const findFirst = jest.fn(async () =>
    state.existing
      ? {
          id: 'a-existing',
          name: 'Color',
          swatchFit: 'cover',
          createdAt: new Date(),
        }
      : null,
  );
  const create = jest.fn(async (args: { data: { name: string } }) => ({
    id: 'a-new',
    name: args.data.name,
    swatchFit: null,
    values: [],
  }));
  return {
    prisma: { attribute: { findFirst, create } },
    findFirst,
    create,
  };
}

function service(
  prisma: unknown,
  database: unknown,
  on: boolean,
  writesOn = false,
): AttributesService {
  return new AttributesService(
    prisma as never,
    database as never,
    flags(on, writesOn),
  );
}

describe('packet64-B create-name-existence selector', () => {
  it('flag OFF / unwired flags = Prisma (null), even in context', () => {
    const { database } = makeDatabase({ existing: false });
    const repo = new AttributesCreateNameExistenceDrizzleRepository(
      database as never,
    );
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectAttributesCreateNameExistence(flags(false), repo)).toBeNull();
      expect(selectAttributesCreateNameExistence(undefined, repo)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { database } = makeDatabase({ existing: false });
    const repo = new AttributesCreateNameExistenceDrizzleRepository(
      database as never,
    );
    expect(selectAttributesCreateNameExistence(flags(true), repo)).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { database } = makeDatabase({ existing: false });
    const repo = new AttributesCreateNameExistenceDrizzleRepository(
      database as never,
    );
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectAttributesCreateNameExistence(flags(true), repo)).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() =>
        selectAttributesCreateNameExistence(flags(true), undefined),
      ).toThrow(/attributes\.create-name-existence.*not wired/);
    });
  });
});

describe('packet64-B create-name-existence SQL shape', () => {
  it('probe: id only, tenant_id=$1, exact name=$2, read-only', async () => {
    const { database, calls, options } = makeDatabase({ existing: true });
    const repo = new AttributesCreateNameExistenceDrizzleRepository(
      database as never,
    );
    await expect(repo.findAttributeIdByName(TENANT, 'Color')).resolves.toEqual(
      { id: 'a-existing' },
    );
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('SELECT id FROM "Attribute"');
    expect(calls[0].sql).toContain('WHERE tenant_id = $1 AND name = $2');
    for (const col of ['swatchFit', 'createdAt'])
      expect(calls[0].sql).not.toContain(col);
    // name is a bound predicate only, never selected/interpolated.
    expect(calls[0].sql).not.toContain('Color');
    expect(calls[0].params).toEqual([TENANT, 'Color']);
  });

  it('missing row maps null; name passes verbatim (no trim/case fold)', async () => {
    const { database, calls } = makeDatabase({ existing: false });
    const repo = new AttributesCreateNameExistenceDrizzleRepository(
      database as never,
    );
    await expect(
      repo.findAttributeIdByName(TENANT, ' color '),
    ).resolves.toBeNull();
    expect(calls[0].params).toEqual([TENANT, ' color ']);
  });
});

describe('packet64-B create gate parity', () => {
  it('existing name -> 409 on both paths, create untouched', async () => {
    const off = prismaFake({ existing: true });
    await expect(
      inTenant(() =>
        service(off.prisma, undefined, false).create({ name: 'Color' }),
      ),
    ).rejects.toThrow('Attribute already exists');
    // Packet65-G shadow compare shape: probe narrowed
    // to the consumed id (existence only).
    expect(off.findFirst.mock.calls[0][0]).toEqual({
      where: { name: 'Color' },
      select: { id: true },
    });
    expect(off.create).not.toHaveBeenCalled();

    const { database, calls } = makeDatabase({ existing: true });
    const on = prismaFake({ existing: true });
    await expect(
      inTenant(() => service(on.prisma, database, true).create({ name: 'Color' })),
    ).rejects.toThrow('Attribute already exists');
    expect(on.findFirst).not.toHaveBeenCalled();
    expect(on.create).not.toHaveBeenCalled();
    expect(calls.map((c) => c.params)).toEqual([[TENANT, 'Color']]);
  });

  it('free name: gate passes, create stays Prisma on both paths', async () => {
    const dto = {
      name: 'Material',
      values: [{ value: 'Cotton' }, { value: 'Cotton' }, { value: 'Silk' }],
    };
    const off = prismaFake({ existing: false });
    const a = await inTenant(() =>
      service(off.prisma, undefined, false).create(dto as never),
    );

    const { database, calls } = makeDatabase({ existing: false });
    const on = prismaFake({ existing: false });
    const b = await inTenant(() =>
      service(on.prisma, database, true).create(dto as never),
    );
    expect(b).toEqual(a);
    expect(on.findFirst).not.toHaveBeenCalled();
    // Identical Prisma create args (dedupe + hex resolution unchanged).
    expect(on.create.mock.calls).toEqual(off.create.mock.calls);
    expect(calls.map((c) => c.params)).toEqual([[TENANT, 'Material']]);
  });

  it('context-less flag ON stays Prisma', async () => {
    const fake = prismaFake({ existing: true });
    await expect(
      service(fake.prisma, undefined, true).create({ name: 'Color' }),
    ).rejects.toThrow('Attribute already exists');
    expect(fake.findFirst).toHaveBeenCalledTimes(1);
    expect(fake.create).not.toHaveBeenCalled();
  });

  it('flag ON in context but unwired throws, Prisma untouched', async () => {
    const fake = prismaFake({ existing: false });
    await expect(
      inTenant(() =>
        service(fake.prisma, undefined, true).create({ name: 'Material' }),
      ),
    ).rejects.toThrow(/attributes\.create-name-existence.*not wired/);
    expect(fake.findFirst).not.toHaveBeenCalled();
    expect(fake.create).not.toHaveBeenCalled();
  });

  it('attributes.writes ON keeps precedence over existence flag', async () => {
    const { database, calls } = makeDatabase({ existing: true });
    const fake = prismaFake({ existing: true });
    const result = await inTenant(() =>
      service(fake.prisma, database, true, true).create({ name: 'Material' }),
    );
    expect(result).toMatchObject({ id: 'a-new', name: 'Material' });
    // Writes-repository SQL only; existence probe never ran.
    expect(calls.some((c) => c.sql.includes('FROM "Attribute" WHERE'))).toBe(
      false,
    );
    expect(fake.findFirst).not.toHaveBeenCalled();
    expect(fake.create).not.toHaveBeenCalled();
  });
});
