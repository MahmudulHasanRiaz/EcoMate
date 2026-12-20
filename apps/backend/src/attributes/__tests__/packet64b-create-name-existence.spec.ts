import { installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant, tenantStorage } from '../../tenancy/tenant-context';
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
          // 'attributes.writes' repository legs (one-tx create).
          if (sql.includes('FROM "Attribute" a'))
            return state.existing ? [{ id: 'a-existing' }] : [];
          if (sql.includes('INSERT INTO "AttributeValue" AS av')) {
            const rows = [];
            for (let i = 2; i + 3 < (params?.length ?? 0); i += 4) {
              rows.push({
                tenantId: TENANT, id: params?.[i], value: params?.[i + 1],
                hexCode: params?.[i + 2], image: null,
                attributeId: params?.[1], sortOrder: params?.[i + 3],
              });
            }
            return rows;
          }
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


  it('context-less throws (no Prisma fallback) even with flag ON', () => {
    const { database } = makeDatabase({ existing: false });
    const repo = new AttributesCreateNameExistenceDrizzleRepository(
      database as never,
    );
    tenantStorage.exit(() =>
      expect(() => selectAttributesCreateNameExistence(flags(true), repo)).toThrow(
        /Tenant context/,
      ),
    );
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

describe('packet64-B create gate (SQL one-tx)', () => {
  it('existing name -> 409, create untouched, Prisma untouched', async () => {
    const { database, calls } = makeDatabase({ existing: true });
    const on = prismaFake({ existing: true });
    await expect(
      inTenant(() => service(on.prisma, database, true).create({ name: 'Color' })),
    ).rejects.toThrow('Attribute already exists');
    expect(on.findFirst).not.toHaveBeenCalled();
    expect(on.create).not.toHaveBeenCalled();
    expect(calls.map((c) => c.params)).toEqual([[TENANT, 'Color']]);
  });

  it('free name: gate passes, INSERT via SQL with deduped values', async () => {
    const dto = {
      name: 'Material',
      values: [{ value: 'Cotton' }, { value: 'Cotton' }, { value: 'Silk' }],
    };
    const { database, calls } = makeDatabase({ existing: false });
    const on = prismaFake({ existing: false });
    const b: any = await inTenant(() =>
      service(on.prisma, database, true).create(dto as never),
    );
    expect(b).toMatchObject({ id: 'a-new', name: 'Material' });
    expect(b.values.map((v: any) => v.value)).toEqual(['Cotton', 'Silk']);
    expect(on.findFirst).not.toHaveBeenCalled();
    expect(on.create).not.toHaveBeenCalled();
    expect(calls[0].params).toEqual([TENANT, 'Material']);
    expect(calls.some((c) => c.sql.includes('INSERT INTO "Attribute" AS a'))).toBe(true);
  });

  it('context-less throws tenant-required, Prisma untouched', async () => {
    const fake = prismaFake({ existing: true });
    const { database } = makeDatabase({ existing: true });
    await tenantStorage.exit(async () => {
      await expect(
        service(fake.prisma, database, true).create({ name: 'Color' }),
      ).rejects.toThrow(/Tenant context/);
    });
    expect(fake.findFirst).not.toHaveBeenCalled();
  });

  it('unwired throws writes-not-wired, Prisma untouched', async () => {
    const fake = prismaFake({ existing: false });
    await expect(
      inTenant(() =>
        service(fake.prisma, undefined, true).create({ name: 'Material' }),
      ),
    ).rejects.toThrow(/attributes\.writes.*not wired/);
    expect(fake.findFirst).not.toHaveBeenCalled();
    expect(fake.create).not.toHaveBeenCalled();
  });
});
