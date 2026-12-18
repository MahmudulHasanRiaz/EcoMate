import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { AttributesService } from '../attributes.service';
import {
  AttributesUpdateExistenceDrizzleRepository,
  selectAttributesUpdateExistence,
} from '../attributes-update-existence-drizzle.repository';

/**
 * Packet65-B unit: 'attributes.update-existence'
 * selection + SQL shape + update/updateValue gate
 * parity. Flag OFF / context-less = Prisma;
 * enabled-but-unwired throws; id-only selects
 * (existence is the only consumed outcome; probes
 * narrow the Prisma full rows to id — pinned
 * read-width), tenant_id = $1, id = $2, read-only
 * tx, 404s identical, swatchFit validation still
 * after the gate, update legs stay Prisma on both
 * paths and 'attributes.writes' keeps precedence.
 * Real-DB equivalence + isolation is the packet65b
 * golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const KEY = 'attributes.update-existence';
// update/updateValue check 'attributes.writes'
// first; the test registry mirrors the real one.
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

function makeDatabase(state: { attr: boolean; value: boolean }) {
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
          // New existence probes (unaliased, id-only).
          if (sql.includes('SELECT id FROM "Attribute" WHERE')) {
            return state.attr ? [{ id: params?.[1] }] : [];
          }
          if (sql.includes('SELECT id FROM "AttributeValue" WHERE')) {
            return state.value ? [{ id: params?.[1] }] : [];
          }
          // 'attributes.writes' repository legs (precedence test):
          // current-row selects are aliased + wider.
          if (sql.includes('FROM "Attribute" a')) {
            return [
              {
                tenantId: TENANT,
                id: params?.[1],
                name: 'Color',
                swatchFit: null,
                createdAt: new Date('2026-12-18T00:00:00.000Z'),
              },
            ];
          }
          if (sql.includes('UPDATE "Attribute" AS a')) {
            return [
              {
                tenantId: TENANT,
                id: params?.[1],
                name: 'Colour',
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

function prismaFake(state: { attr: boolean; value: boolean }) {
  const attrFindFirst = jest.fn(async () =>
    state.attr
      ? { id: 'a-1', name: 'Color', swatchFit: 'cover', createdAt: new Date() }
      : null,
  );
  const attrUpdate = jest.fn(
    async (args: { where: { id: string }; data: object }) => ({
      id: args.where.id,
      name: 'Color',
      swatchFit: null,
      ...args.data,
    }),
  );
  const valueFindFirst = jest.fn(async () =>
    state.value
      ? {
          id: 'v-1',
          value: 'Red',
          hexCode: '#EF4444',
          image: null,
          attributeId: 'a-1',
          sortOrder: 0,
        }
      : null,
  );
  const valueUpdate = jest.fn(
    async (args: { where: { id: string }; data: object }) => ({
      id: args.where.id,
      value: 'Red',
      ...args.data,
    }),
  );
  return {
    prisma: {
      attribute: { findFirst: attrFindFirst, update: attrUpdate },
      attributeValue: { findFirst: valueFindFirst, update: valueUpdate },
    },
    attrFindFirst,
    attrUpdate,
    valueFindFirst,
    valueUpdate,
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

describe('packet65-B update-existence selector', () => {
  it('flag OFF / unwired flags = Prisma (null), even in context', () => {
    const { database } = makeDatabase({ attr: true, value: true });
    const repo = new AttributesUpdateExistenceDrizzleRepository(
      database as never,
    );
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectAttributesUpdateExistence(flags(false), repo)).toBeNull();
      expect(selectAttributesUpdateExistence(undefined, repo)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { database } = makeDatabase({ attr: true, value: true });
    const repo = new AttributesUpdateExistenceDrizzleRepository(
      database as never,
    );
    expect(selectAttributesUpdateExistence(flags(true), repo)).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { database } = makeDatabase({ attr: true, value: true });
    const repo = new AttributesUpdateExistenceDrizzleRepository(
      database as never,
    );
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectAttributesUpdateExistence(flags(true), repo)).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() =>
        selectAttributesUpdateExistence(flags(true), undefined),
      ).toThrow(/attributes\.update-existence.*not wired/);
    });
  });
});

describe('packet65-B update-existence SQL shape', () => {
  it('attribute probe: id only, tenant_id=$1, id=$2, read-only', async () => {
    const { database, calls, options } = makeDatabase({
      attr: true,
      value: true,
    });
    const repo = new AttributesUpdateExistenceDrizzleRepository(
      database as never,
    );
    await expect(repo.findAttributeId(TENANT, 'a-1')).resolves.toEqual({
      id: 'a-1',
    });
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('SELECT id FROM "Attribute"');
    expect(calls[0].sql).toContain('WHERE tenant_id = $1 AND id = $2');
    for (const col of ['name', 'swatchFit', 'createdAt'])
      expect(calls[0].sql).not.toContain(col);
    expect(calls[0].params).toEqual([TENANT, 'a-1']);
  });

  it('value probe: id only, tenant_id=$1, id=$2, read-only; missing maps null', async () => {
    const { database, calls, options } = makeDatabase({
      attr: false,
      value: false,
    });
    const repo = new AttributesUpdateExistenceDrizzleRepository(
      database as never,
    );
    await expect(repo.findValueId(TENANT, 'v-1')).resolves.toBeNull();
    await expect(repo.findAttributeId(TENANT, 'a-x')).resolves.toBeNull();
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls[0].sql).toContain('SELECT id FROM "AttributeValue"');
    expect(calls[0].sql).toContain('WHERE tenant_id = $1 AND id = $2');
    for (const col of ['value', 'hexCode', 'image', 'attributeId', 'sortOrder'])
      expect(calls[0].sql).not.toContain(col);
    expect(calls.map((c) => c.params)).toEqual([
      [TENANT, 'v-1'],
      [TENANT, 'a-x'],
    ]);
  });
});

describe('packet65-B update gate parity', () => {
  it('missing attribute -> 404 on both paths, update untouched', async () => {
    const off = prismaFake({ attr: false, value: true });
    await expect(
      inTenant(() =>
        service(off.prisma, undefined, false).update('a-x', { name: 'N' }),
      ),
    ).rejects.toThrow('Attribute not found');
    expect(off.attrFindFirst.mock.calls[0][0]).toEqual({
      // packet66-G: probe narrowed to consumed id (shadow compare shape)
      where: { id: 'a-x' },
      select: { id: true },
    });
    expect(off.attrUpdate).not.toHaveBeenCalled();

    const { database, calls } = makeDatabase({ attr: false, value: true });
    const on = prismaFake({ attr: false, value: true });
    await expect(
      inTenant(() =>
        service(on.prisma, database, true).update('a-x', { name: 'N' }),
      ),
    ).rejects.toThrow('Attribute not found');
    expect(on.attrFindFirst).not.toHaveBeenCalled();
    expect(on.attrUpdate).not.toHaveBeenCalled();
    expect(calls.map((c) => c.params)).toEqual([[TENANT, 'a-x']]);
  });

  it('existing attribute: gate passes, update stays Prisma, identical args', async () => {
    const dto = { name: 'Colour', swatchFit: 'contain' };
    const off = prismaFake({ attr: true, value: true });
    const a = await inTenant(() =>
      service(off.prisma, undefined, false).update('a-1', dto),
    );
    const { database, calls } = makeDatabase({ attr: true, value: true });
    const on = prismaFake({ attr: true, value: true });
    const b = await inTenant(() =>
      service(on.prisma, database, true).update('a-1', dto),
    );
    expect(b).toEqual(a);
    expect(on.attrFindFirst).not.toHaveBeenCalled();
    expect(on.attrUpdate.mock.calls).toEqual(off.attrUpdate.mock.calls);
    expect(calls.map((c) => c.params)).toEqual([[TENANT, 'a-1']]);
  });

  it('gate before swatchFit validation on both paths (404 beats 400)', async () => {
    const off = prismaFake({ attr: false, value: true });
    await expect(
      inTenant(() =>
        service(off.prisma, undefined, false).update('a-x', {
          swatchFit: 'bogus',
        }),
      ),
    ).rejects.toThrow('Attribute not found');

    const { database } = makeDatabase({ attr: false, value: true });
    const on = prismaFake({ attr: false, value: true });
    await expect(
      inTenant(() =>
        service(on.prisma, database, true).update('a-x', {
          swatchFit: 'bogus',
        }),
      ),
    ).rejects.toThrow('Attribute not found');

    // Existing + invalid swatchFit -> 400 both paths, no update.
    const off2 = prismaFake({ attr: true, value: true });
    await expect(
      inTenant(() =>
        service(off2.prisma, undefined, false).update('a-1', {
          swatchFit: 'bogus',
        }),
      ),
    ).rejects.toThrow('swatchFit must be cover or contain');
    const db2 = makeDatabase({ attr: true, value: true });
    const on2 = prismaFake({ attr: true, value: true });
    await expect(
      inTenant(() =>
        service(on2.prisma, db2.database, true).update('a-1', {
          swatchFit: 'bogus',
        }),
      ),
    ).rejects.toThrow('swatchFit must be cover or contain');
    expect(off2.attrUpdate).not.toHaveBeenCalled();
    expect(on2.attrUpdate).not.toHaveBeenCalled();
  });
});

describe('packet65-B updateValue gate parity', () => {
  it('missing value -> 404 on both paths, update untouched', async () => {
    const off = prismaFake({ attr: true, value: false });
    await expect(
      inTenant(() =>
        service(off.prisma, undefined, false).updateValue('v-x', {
          hexCode: '#000000',
        }),
      ),
    ).rejects.toThrow('Attribute value not found');
    expect(off.valueFindFirst.mock.calls[0][0]).toEqual({
      where: { id: 'v-x' },
      select: { id: true },
    });
    expect(off.valueUpdate).not.toHaveBeenCalled();

    const { database, calls } = makeDatabase({ attr: true, value: false });
    const on = prismaFake({ attr: true, value: false });
    await expect(
      inTenant(() =>
        service(on.prisma, database, true).updateValue('v-x', {
          hexCode: '#000000',
        }),
      ),
    ).rejects.toThrow('Attribute value not found');
    expect(on.valueFindFirst).not.toHaveBeenCalled();
    expect(on.valueUpdate).not.toHaveBeenCalled();
    expect(calls.map((c) => c.params)).toEqual([[TENANT, 'v-x']]);
  });

  it('existing value: gate passes, update stays Prisma, identical args', async () => {
    const dto = { hexCode: '#111111', image: '' };
    const off = prismaFake({ attr: true, value: true });
    const a = await inTenant(() =>
      service(off.prisma, undefined, false).updateValue('v-1', dto),
    );
    const { database, calls } = makeDatabase({ attr: true, value: true });
    const on = prismaFake({ attr: true, value: true });
    const b = await inTenant(() =>
      service(on.prisma, database, true).updateValue('v-1', dto),
    );
    expect(b).toEqual(a);
    expect(on.valueFindFirst).not.toHaveBeenCalled();
    expect(on.valueUpdate.mock.calls).toEqual(off.valueUpdate.mock.calls);
    expect(calls.map((c) => c.params)).toEqual([[TENANT, 'v-1']]);
  });

  it('context-less flag ON stays Prisma (both gates)', async () => {
    const fake = prismaFake({ attr: false, value: false });
    await expect(
      service(fake.prisma, undefined, true).update('a-x', { name: 'N' }),
    ).rejects.toThrow('Attribute not found');
    await expect(
      service(fake.prisma, undefined, true).updateValue('v-x', {}),
    ).rejects.toThrow('Attribute value not found');
    expect(fake.attrFindFirst).toHaveBeenCalledTimes(1);
    expect(fake.valueFindFirst).toHaveBeenCalledTimes(1);
  });

  it('flag ON in context but unwired throws, Prisma untouched', async () => {
    const fake = prismaFake({ attr: true, value: true });
    await expect(
      inTenant(() =>
        service(fake.prisma, undefined, true).update('a-1', { name: 'N' }),
      ),
    ).rejects.toThrow(/attributes\.update-existence.*not wired/);
    await expect(
      inTenant(() =>
        service(fake.prisma, undefined, true).updateValue('v-1', {}),
      ),
    ).rejects.toThrow(/attributes\.update-existence.*not wired/);
    expect(fake.attrFindFirst).not.toHaveBeenCalled();
    expect(fake.valueFindFirst).not.toHaveBeenCalled();
    expect(fake.attrUpdate).not.toHaveBeenCalled();
    expect(fake.valueUpdate).not.toHaveBeenCalled();
  });

  it('attributes.writes ON keeps precedence over existence flag', async () => {
    const { database, calls } = makeDatabase({ attr: true, value: true });
    const fake = prismaFake({ attr: true, value: true });
    const result = await inTenant(() =>
      service(fake.prisma, database, true, true).update('a-1', {
        name: 'Colour',
      }),
    );
    expect(result).toMatchObject({ id: 'a-1', name: 'Colour' });
    // Writes-repository SQL only; existence probe never ran.
    expect(
      calls.some((c) => c.sql.includes('SELECT id FROM "Attribute" WHERE')),
    ).toBe(false);
    expect(fake.attrFindFirst).not.toHaveBeenCalled();
    expect(fake.attrUpdate).not.toHaveBeenCalled();
  });
});
