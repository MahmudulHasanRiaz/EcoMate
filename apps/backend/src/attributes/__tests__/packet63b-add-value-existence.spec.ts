import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { AttributesService } from '../attributes.service';
import {
  AttributesAddValueExistenceDrizzleRepository,
  selectAttributesAddValueExistence,
} from '../attributes-add-value-existence-drizzle.repository';

/**
 * Packet63-B unit: 'attributes.add-value-existence'
 * selection + SQL shape + addValue gate parity.
 * Flag OFF / context-less = Prisma; enabled-but-unwired
 * throws; id-only selects (existence is the only
 * consumed outcome; duplicate probe narrows the Prisma
 * full row to id — pinned read-width), tenant_id = $1,
 * read-only tx, 404-before-409 gate order identical,
 * value create stays Prisma on both paths and
 * 'attributes.writes' keeps precedence. Real-DB
 * equivalence + isolation is the packet63b golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const KEY = 'attributes.add-value-existence';
// addValue checks 'attributes.writes' first; the test
// registry mirrors the real one for both keys.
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

function makeDatabase(state: { attr: boolean; duplicate: boolean }) {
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
          if (sql.includes('FROM "Attribute" WHERE')) {
            return state.attr ? [{ id: params?.[1] }] : [];
          }
          if (sql.includes('FROM "AttributeValue" WHERE')) {
            return state.duplicate ? [{ id: 'v-existing' }] : [];
          }
          // 'attributes.writes' repository legs (precedence test).
          if (sql.includes('FROM "Attribute" a')) return [{ id: 'a1' }];
          if (sql.includes('FROM "AttributeValue" av')) return [];
          if (sql.includes('INSERT INTO "AttributeValue"')) {
            return [
              {
                tenantId: TENANT,
                id: 'v-new',
                value: 'Green',
                hexCode: '#008000',
                image: null,
                attributeId: 'a1',
                sortOrder: 0,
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

function prismaFake(state: { attr: boolean; duplicate: boolean }) {
  const attrFindFirst = jest.fn(async () => (state.attr ? { id: 'a1' } : null));
  const valueFindFirst = jest.fn(async () =>
    state.duplicate
      ? {
          id: 'v-existing',
          value: 'Black',
          hexCode: '#000000',
          image: null,
          attributeId: 'a1',
          sortOrder: 0,
        }
      : null,
  );
  const valueCreate = jest.fn(async (args: { data: unknown }) => ({
    id: 'v-new',
    ...(args.data as object),
  }));
  return {
    prisma: {
      attribute: { findFirst: attrFindFirst },
      attributeValue: { findFirst: valueFindFirst, create: valueCreate },
    },
    attrFindFirst,
    valueFindFirst,
    valueCreate,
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

describe('packet63-B add-value-existence selector', () => {
  it('flag OFF / unwired flags = Prisma (null), even in context', () => {
    const { database } = makeDatabase({ attr: true, duplicate: false });
    const repo = new AttributesAddValueExistenceDrizzleRepository(
      database as never,
    );
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectAttributesAddValueExistence(flags(false), repo)).toBeNull();
      expect(selectAttributesAddValueExistence(undefined, repo)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { database } = makeDatabase({ attr: true, duplicate: false });
    const repo = new AttributesAddValueExistenceDrizzleRepository(
      database as never,
    );
    expect(selectAttributesAddValueExistence(flags(true), repo)).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { database } = makeDatabase({ attr: true, duplicate: false });
    const repo = new AttributesAddValueExistenceDrizzleRepository(
      database as never,
    );
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectAttributesAddValueExistence(flags(true), repo)).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() =>
        selectAttributesAddValueExistence(flags(true), undefined),
      ).toThrow(/attributes\.add-value-existence.*not wired/);
    });
  });
});

describe('packet63-B add-value-existence SQL shape', () => {
  it('attribute probe: id only, tenant_id=$1, id=$2, read-only', async () => {
    const { database, calls, options } = makeDatabase({
      attr: true,
      duplicate: false,
    });
    const repo = new AttributesAddValueExistenceDrizzleRepository(
      database as never,
    );
    await expect(repo.findAttributeId(TENANT, 'a1')).resolves.toEqual({
      id: 'a1',
    });
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('SELECT id FROM "Attribute"');
    expect(calls[0].sql).toContain('WHERE tenant_id = $1 AND id = $2');
    for (const col of ['name', 'swatchFit', 'createdAt'])
      expect(calls[0].sql).not.toContain(col);
    expect(calls[0].params).toEqual([TENANT, 'a1']);
  });

  it('duplicate probe: id only, tenant-bound, no payload columns', async () => {
    const { database, calls, options } = makeDatabase({
      attr: true,
      duplicate: true,
    });
    const repo = new AttributesAddValueExistenceDrizzleRepository(
      database as never,
    );
    await expect(repo.findValueId(TENANT, 'a1', 'Black')).resolves.toEqual({
      id: 'v-existing',
    });
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls[0].sql).toContain('SELECT id FROM "AttributeValue"');
    expect(calls[0].sql).toContain(
      'WHERE tenant_id = $1 AND "attributeId" = $2',
    );
    expect(calls[0].sql).toContain('AND value = $3');
    for (const col of ['hexCode', 'image', 'sortOrder'])
      expect(calls[0].sql).not.toContain(col);
    expect(calls[0].params).toEqual([TENANT, 'a1', 'Black']);
  });

  it('missing rows map null on both probes', async () => {
    const { database } = makeDatabase({ attr: false, duplicate: false });
    const repo = new AttributesAddValueExistenceDrizzleRepository(
      database as never,
    );
    await expect(repo.findAttributeId(TENANT, 'nope')).resolves.toBeNull();
    await expect(repo.findValueId(TENANT, 'a1', 'Free')).resolves.toBeNull();
  });
});

describe('packet63-B addValue gate parity', () => {
  it.each([
    [{ attr: false, duplicate: false }, 'Attribute not found'],
    [{ attr: false, duplicate: true }, 'Attribute not found'],
    [
      { attr: true, duplicate: true },
      'Value already exists for this attribute',
    ],
  ] as const)('state=%j -> %s on both paths', async (state, message) => {
    const off = prismaFake(state);
    await expect(
      inTenant(() =>
        service(off.prisma, undefined, false).addValue('a1', {
          value: 'Black',
        } as never),
      ),
    ).rejects.toThrow(message);
    // 404 gate runs first: duplicate probe only after attr hit.
    expect(off.valueFindFirst).toHaveBeenCalledTimes(state.attr ? 1 : 0);
    expect(off.valueCreate).not.toHaveBeenCalled();

    const { database, calls } = makeDatabase(state);
    const on = prismaFake(state);
    await expect(
      inTenant(() =>
        service(on.prisma, database, true).addValue('a1', {
          value: 'Black',
        } as never),
      ),
    ).rejects.toThrow(message);
    // Prisma probes untouched on the Drizzle path.
    expect(on.attrFindFirst).not.toHaveBeenCalled();
    expect(on.valueFindFirst).not.toHaveBeenCalled();
    expect(on.valueCreate).not.toHaveBeenCalled();
    expect(calls).toHaveLength(state.attr ? 2 : 1);
    for (const call of calls) expect(call.params?.[0]).toBe(TENANT);
  });

  it('free value: gates pass, create stays Prisma on both paths', async () => {
    const state = { attr: true, duplicate: false };
    const off = prismaFake(state);
    const a = await inTenant(() =>
      service(off.prisma, undefined, false).addValue('a1', {
        value: 'Green',
      } as never),
    );
    expect(off.attrFindFirst.mock.calls[0][0]).toEqual({
      where: { id: 'a1' },
      select: { id: true },
    });
    expect(off.valueFindFirst.mock.calls[0][0]).toEqual({
      where: { attributeId: 'a1', value: 'Green' },
    });

    const { database, calls } = makeDatabase(state);
    const on = prismaFake(state);
    const b = await inTenant(() =>
      service(on.prisma, database, true).addValue('a1', {
        value: 'Green',
      } as never),
    );
    expect(b).toEqual(a);
    expect(on.attrFindFirst).not.toHaveBeenCalled();
    expect(on.valueFindFirst).not.toHaveBeenCalled();
    expect(on.valueCreate.mock.calls).toEqual(off.valueCreate.mock.calls);
    expect(calls.map((c) => c.params)).toEqual([
      [TENANT, 'a1'],
      [TENANT, 'a1', 'Green'],
    ]);
  });

  it('context-less flag ON stays Prisma', async () => {
    const state = { attr: true, duplicate: true };
    const fake = prismaFake(state);
    await expect(
      service(fake.prisma, undefined, true).addValue('a1', {
        value: 'Black',
      } as never),
    ).rejects.toThrow('Value already exists for this attribute');
    expect(fake.attrFindFirst).toHaveBeenCalledTimes(1);
    expect(fake.valueFindFirst).toHaveBeenCalledTimes(1);
  });

  it('flag ON in context but unwired throws, Prisma probes untouched', async () => {
    const fake = prismaFake({ attr: true, duplicate: false });
    await expect(
      inTenant(() =>
        service(fake.prisma, undefined, true).addValue('a1', {
          value: 'Green',
        } as never),
      ),
    ).rejects.toThrow(/attributes\.add-value-existence.*not wired/);
    expect(fake.attrFindFirst).not.toHaveBeenCalled();
    expect(fake.valueFindFirst).not.toHaveBeenCalled();
    expect(fake.valueCreate).not.toHaveBeenCalled();
  });

  it('attributes.writes ON keeps precedence over existence flag', async () => {
    const { database, calls } = makeDatabase({
      attr: false,
      duplicate: true,
    });
    const fake = prismaFake({ attr: false, duplicate: true });
    const result = await inTenant(() =>
      service(fake.prisma, database, true, true).addValue('a1', {
        value: 'Green',
      } as never),
    );
    expect(result).toMatchObject({ id: 'v-new', value: 'Green' });
    // Writes-repository SQL only; existence probes never ran.
    expect(calls.some((c) => c.sql.includes('FROM "Attribute" WHERE'))).toBe(
      false,
    );
    expect(
      calls.some((c) => c.sql.includes('FROM "AttributeValue" WHERE')),
    ).toBe(false);
    expect(fake.attrFindFirst).not.toHaveBeenCalled();
    expect(fake.valueCreate).not.toHaveBeenCalled();
  });
});
