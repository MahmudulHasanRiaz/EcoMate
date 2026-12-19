import {
  ForbiddenException,
  Global,
  Module,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { PrismaService } from '../../prisma/prisma.service';
import { AttributesModule } from '../attributes.module';
import { attribute, attributeValue } from '../../database/schema/attribute';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { AttributesService } from '../attributes.service';
import {
  mapAttributeRow,
  mapAttributeValueRow,
} from '../attributes-drizzle.repository';

/**
 * Dual-path read tests (T2-prep, designations pattern). Selection
 * goes through the closure-flag system only ('attributes.reads');
 * these tests build a real ClosureFlagsService from env objects so
 * the matrix below is the production selection logic, not a stub.
 *
 * 'attributes.reads' is registered in the shipped registry;
 * enabled-path tests pass an injected registry containing the key,
 * while the default-off tests use the real shipped registry and
 * prove fail-to-Prisma. Fakes only for Prisma/DatabaseService: these prove flag selection,
 * SQL/parameter shape, grouping and row mapping — they are NOT
 * golden/equivalence proof against a real DB (DEC-22), which must
 * pass on staging before the flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const colorRow = {
  tenantId: TENANT_ID,
  id: 'attr-color',
  name: 'Color',
  swatchFit: 'cover',
  createdAt: new Date('2026-12-02T11:30:00.000Z'),
};
const sizeRow = {
  tenantId: TENANT_ID,
  id: 'attr-size',
  name: 'Size',
  swatchFit: null,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
};
const redRow = {
  tenantId: TENANT_ID,
  id: 'val-red',
  value: 'Red',
  hexCode: '#EF4444',
  image: null,
  attributeId: 'attr-color',
  sortOrder: 0,
};
const blueRow = {
  tenantId: TENANT_ID,
  id: 'val-blue',
  value: 'Blue',
  hexCode: null,
  image: '/sw/blue.jpg',
  attributeId: 'attr-color',
  sortOrder: 1,
};
const largeRow = {
  tenantId: TENANT_ID,
  id: 'val-large',
  value: 'L',
  hexCode: null,
  image: null,
  attributeId: 'attr-size',
  sortOrder: 0,
};

function makePrisma() {
  return {
    attribute: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-row' }]),
      findFirst: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      create: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      update: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      delete: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
    },
    attributeValue: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'prisma-value' }),
      update: jest.fn().mockResolvedValue({ id: 'prisma-value' }),
      delete: jest.fn().mockResolvedValue({ id: 'prisma-value' }),
    },
  };
}

/**
 * Fake DatabaseService: records withTenant args, serves queued row
 * sets per tx.query call (parent query first, values query second —
 * exactly the repository's parent-first contract).
 */
function makeDatabase(
  queued: Record<string, unknown>[][] = [[colorRow], [redRow, blueRow]],
) {
  const queue = [...queued];
  const query = jest.fn(async (_text: string, _params?: unknown[]) => {
    if (queue.length === 0) throw new Error('unexpected extra query');
    return queue.shift() as Record<string, unknown>[];
  });
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  const readTenantPipelined = jest.fn(async (_t: string, q: {text:string;params?:unknown[]}) => query(q.text,q.params));
  return { database: { withTenant, readTenantPipelined }, withTenant: readTenantPipelined, readTenantPipelined, query };
}

/** Injected registry containing the key (also in the shipped registry). */
const REGISTERED = {
  'attributes.reads': {
    owner: 'drizzle-migration',
    description:
      'Attributes module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the attributes Prisma read path at L3.',
  },
  // packet17-D: known but never enabled here — writes stay Prisma.
  'attributes.writes': {
    owner: 'drizzle-migration',
    description: 'test registry entry (writes closure, off)',
    expiry: 'test',
  },
  // packet63-B: known but never enabled here — the addValue
  // Prisma leg's existence gates stay Prisma.
  'attributes.add-value-existence': {
    owner: 'drizzle-migration',
    description: 'test registry entry (add-value-existence closure, off)',
    expiry: 'test',
  },
  // packet64-B: known but never enabled here — the create
  // Prisma leg's name-existence gate stays Prisma.
  'attributes.create-name-existence': {
    owner: 'drizzle-migration',
    description: 'test registry entry (create-name-existence closure, off)',
    expiry: 'test',
  },
  // packet65-B: known but never enabled here — the update/
  // updateValue Prisma legs' existence gates stay Prisma.
  'attributes.update-existence': {
    owner: 'drizzle-migration',
    description: 'test registry entry (update-existence closure, off)',
    expiry: 'test',
  },
};

function makeFlags(env: Record<string, string>): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}

/** Master on + closure enabled via the DRIZZLE_CLOSURES list. */
function listEnabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'attributes.reads',
  });
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('attribute schemas match the live tables', () => {
  it('Attribute table/columns exact (baseline migration)', () => {
    const config = getTableConfig(attribute);
    expect(config.name).toBe('Attribute');
    expect(config.columns.map((c) => c.name)).toEqual([
      'tenant_id',
      'id',
      'name',
      'swatchFit',
      'createdAt',
    ]);
    expect(config.columns.map((c) => c.notNull)).toEqual([
      true,
      true,
      true,
      false,
      true,
    ]);
  });

  it('AttributeValue table/columns exact (baseline migration)', () => {
    const config = getTableConfig(attributeValue);
    expect(config.name).toBe('AttributeValue');
    expect(config.columns.map((c) => c.name)).toEqual([
      'tenant_id',
      'id',
      'value',
      'hexCode',
      'image',
      'attributeId',
      'sortOrder',
    ]);
    expect(config.columns.map((c) => c.notNull)).toEqual([
      true,
      true,
      true,
      false,
      false,
      true,
      true,
    ]);
  });
});

describe('row mappers', () => {
  it('attribute: Prisma shape, key order, Date, null swatchFit kept', () => {
    const mapped = mapAttributeRow({ ...sizeRow });
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'name',
      'swatchFit',
      'createdAt',
    ]);
    expect(mapped).toEqual(sizeRow);
    expect(mapped.swatchFit).toBeNull();
    expect(mapped.createdAt).toBeInstanceOf(Date);
  });

  it('attribute: string timestamp normalised to Date', () => {
    const mapped = mapAttributeRow({
      ...colorRow,
      createdAt: '2026-12-02T11:30:00.000Z',
    });
    expect(mapped.createdAt).toEqual(new Date('2026-12-02T11:30:00.000Z'));
  });

  it('value: Prisma shape, key order, nulls kept', () => {
    const mapped = mapAttributeValueRow({ ...blueRow });
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'value',
      'hexCode',
      'image',
      'attributeId',
      'sortOrder',
    ]);
    expect(mapped).toEqual(blueRow);
    expect(mapped.hexCode).toBeNull();
  });
});

describe('AttributesService closure-flag read selection', () => {
  it('registered key (real shipped registry), default off: fails to Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    // No registry override and no env enablement: the registered key
    // stays off and the service serves Prisma, never Drizzle.
    const flags = new ClosureFlagsService({
      env: {} as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: () => {},
    });
    const service = new AttributesService(
      prisma as never,
      database as never,
      flags,
    );
    await expect(inTenant(() => service.findAll())).resolves.toEqual([
      { id: 'prisma-row' },
    ]);
    await expect(
      inTenant(() => service.findOne('attr-color')),
    ).resolves.toEqual({ id: 'prisma-row' });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('registered key in production env config: default off = Prisma, no unknown-key warning', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const warnings: string[] = [];
    const flags = new ClosureFlagsService({
      env: {
        NODE_ENV: 'production',
        DRIZZLE_DATABASE_ENABLED: 'true',
      } as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: (line) => warnings.push(line),
    });
    const service = new AttributesService(
      prisma as never,
      database as never,
      flags,
    );
    await expect(
      inTenant(() => service.findOne('attr-color')),
    ).resolves.toEqual({ id: 'prisma-row' });
    expect(warnings.some((w) => w.includes('attributes.reads'))).toBe(false);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('default off: findAll/findOne stay on Prisma, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new AttributesService(
      prisma as never,
      database as never,
      makeFlags({}),
    );

    await expect(service.findAll()).resolves.toEqual([{ id: 'prisma-row' }]);
    expect(prisma.attribute.findMany).toHaveBeenCalledWith({
      include: { values: { orderBy: { sortOrder: 'asc' } } },
      orderBy: { createdAt: 'desc' },
    });
    await expect(service.findOne('attr-color')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(prisma.attribute.findFirst).toHaveBeenCalledWith({
      where: { id: 'attr-color' },
      include: { values: { orderBy: { sortOrder: 'asc' } } },
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags unwired: Prisma path (fail-to-Prisma), database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new AttributesService(prisma as never, database as never);
    await expect(service.findOne('attr-color')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags and DatabaseService unwired: Prisma path still works', async () => {
    const prisma = makePrisma();
    const service = new AttributesService(prisma as never);
    await expect(service.findOne('attr-color')).resolves.toEqual({
      id: 'prisma-row',
    });
  });

  it('master off: list entry alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new AttributesService(
      prisma as never,
      database as never,
      makeFlags({ DRIZZLE_CLOSURES: 'attributes.reads' }),
    );
    await expect(
      inTenant(() => service.findOne('attr-color')),
    ).resolves.toEqual({ id: 'prisma-row' });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('master off: per-closure override alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new AttributesService(
      prisma as never,
      database as never,
      makeFlags({ DRIZZLE_CLOSURE_ATTRIBUTES_READS: 'true' }),
    );
    await expect(
      inTenant(() => service.findOne('attr-color')),
    ).resolves.toEqual({ id: 'prisma-row' });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('list enable: findAll parent-first, tenant predicate on BOTH tables, nested shape/key order', async () => {
    const prisma = makePrisma();
    // Parents already createdAt-desc as SQL returns them; values
    // interleaved across parents in global sortOrder/id order, as
    // the single ANY query returns them — grouping must restore
    // per-parent sortOrder order.
    const { database, withTenant, query } = makeDatabase([
      [colorRow, sizeRow],
      [redRow, largeRow, blueRow],
    ]);
    const service = new AttributesService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    const result = await inTenant(() => service.findAll());

    expect(withTenant).toHaveBeenCalledTimes(2);
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.objectContaining({ preparedName: expect.any(String) }));
    expect(query).toHaveBeenCalledTimes(2);

    const [parentSql, parentParams] = query.mock.calls[0];
    expect(parentSql).toContain('FROM "Attribute"');
    expect(parentSql).toContain('tenant_id AS "tenantId"');
    expect(parentSql).toContain(`("createdAt" AT TIME ZONE 'UTC')`);
    expect(parentSql).toContain('WHERE tenant_id = $1');
    expect(parentSql).toContain('ORDER BY "createdAt" DESC, id ASC');
    expect(parentSql).not.toContain('LIMIT');
    expect(parentParams).toEqual([TENANT_ID]);

    const [valueSql, valueParams] = query.mock.calls[1];
    expect(valueSql).toContain('FROM "AttributeValue"');
    expect(valueSql).toContain('tenant_id AS "tenantId"');
    expect(valueSql).toContain(
      'WHERE tenant_id = $1 AND "attributeId" = ANY($2::text[])',
    );
    expect(valueSql).toContain('ORDER BY "sortOrder" ASC, id ASC');
    expect(valueParams).toEqual([TENANT_ID, ['attr-color', 'attr-size']]);

    // Bare array, no pagination/meta invented; values nested after
    // scalars, grouped per parent in sortOrder order.
    expect(result).toEqual([
      { ...colorRow, values: [redRow, blueRow] },
      { ...sizeRow, values: [largeRow] },
    ]);
    expect(Object.keys(result[0])).toEqual([
      ...Object.keys(colorRow),
      'values',
    ]);
    expect(Object.keys(result[0].values[0])).toEqual(Object.keys(redRow));
    expect(prisma.attribute.findMany).not.toHaveBeenCalled();
  });

  it('list enable: findAll empty parents skips the values query', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[]]);
    const service = new AttributesService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );
    await expect(inTenant(() => service.findAll())).resolves.toEqual([]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('list enable: attribute with no values gets values: [], never a missing key', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([[sizeRow], []]);
    const service = new AttributesService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );
    const result = await inTenant(() => service.findAll());
    expect(result).toEqual([{ ...sizeRow, values: [] }]);
    expect('values' in result[0]).toBe(true);
  });

  it('override true (no list entry): findOne parent + values, Prisma untouched', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[colorRow], [redRow, blueRow]]);
    const service = new AttributesService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURE_ATTRIBUTES_READS: 'true',
      }),
    );

    const result = await inTenant(() => service.findOne('attr-color'));

    expect(query).toHaveBeenCalledTimes(2);
    const [parentSql, parentParams] = query.mock.calls[0];
    expect(parentSql).toContain('WHERE tenant_id = $1 AND id = $2 LIMIT 1');
    expect(parentParams).toEqual([TENANT_ID, 'attr-color']);
    const [valueSql, valueParams] = query.mock.calls[1];
    expect(valueSql).toContain('FROM "AttributeValue"');
    expect(valueSql).toContain('WHERE tenant_id = $1 AND "attributeId" = $2');
    expect(valueSql).toContain('ORDER BY "sortOrder" ASC, id ASC');
    expect(valueParams).toEqual([TENANT_ID, 'attr-color']);

    expect(result).toEqual({ ...colorRow, values: [redRow, blueRow] });
    expect(Object.keys(result)).toEqual([...Object.keys(colorRow), 'values']);
    expect(prisma.attribute.findFirst).not.toHaveBeenCalled();
  });

  it('override false beats list entry: Prisma path (rollback lever)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new AttributesService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'attributes.reads',
        DRIZZLE_CLOSURE_ATTRIBUTES_READS: 'false',
      }),
    );
    await expect(
      inTenant(() => service.findOne('attr-color')),
    ).resolves.toEqual({ id: 'prisma-row' });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort match: listed tenant reads via Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new AttributesService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'attributes.reads',
        DRIZZLE_CLOSURE_ATTRIBUTES_READS_TENANTS: `${OTHER_TENANT_ID},${TENANT_ID}`,
      }),
    );
    await expect(
      inTenant(() => service.findOne('attr-color')),
    ).resolves.toEqual({ ...colorRow, values: [redRow, blueRow] });
    expect(withTenant).toHaveBeenCalledTimes(2);
    expect(prisma.attribute.findFirst).not.toHaveBeenCalled();
  });

  it('cohort mismatch: unlisted tenant stays on Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new AttributesService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'attributes.reads',
        DRIZZLE_CLOSURE_ATTRIBUTES_READS_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await expect(
      inTenant(() => service.findOne('attr-color')),
    ).resolves.toEqual({ id: 'prisma-row' });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort configured but no tenant context: Prisma (membership unproven)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new AttributesService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'attributes.reads',
        DRIZZLE_CLOSURE_ATTRIBUTES_READS_TENANTS: TENANT_ID,
      }),
    );
    await expect(service.findOne('attr-color')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = new AttributesService(
      prisma as never,
      undefined,
      listEnabledFlags(),
    );
    await expect(inTenant(() => service.findAll())).rejects.toThrow(
      /not wired into AttributesModule/,
    );
    await expect(inTenant(() => service.findOne('attr-color'))).rejects.toThrow(
      /not wired into AttributesModule/,
    );
    expect(prisma.attribute.findMany).not.toHaveBeenCalled();
    expect(prisma.attribute.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: findOne missing row throws identical 404, values query skipped', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[], []]);
    const service = new AttributesService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      NotFoundException,
    );
    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      'Attribute not found',
    );
    // One parent query per call; the values query never runs.
    expect(query).toHaveBeenCalledTimes(2);
    expect(prisma.attribute.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom), readTenantPipelined: jest.fn().mockRejectedValue(boom) };
    const service = new AttributesService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await expect(inTenant(() => service.findAll())).rejects.toBe(boom);
    await expect(inTenant(() => service.findOne('attr-color'))).rejects.toBe(
      boom,
    );
    expect(prisma.attribute.findMany).not.toHaveBeenCalled();
    expect(prisma.attribute.findFirst).not.toHaveBeenCalled();
  });

  it('enabled without tenant context: fails before any query', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new AttributesService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    const err = await service.findAll().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: 'TENANT_CONTEXT_REQUIRED',
      message: 'Tenant context is required',
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.attribute.findMany).not.toHaveBeenCalled();
  });

  it('enabled: writes stay on Prisma, no read inheritance', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new AttributesService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    prisma.attribute.findFirst.mockResolvedValue(null);
    await inTenant(() => service.create({ name: 'Color' } as never));
    expect(prisma.attribute.create).toHaveBeenCalledTimes(1);

    prisma.attribute.findFirst.mockResolvedValue({ id: 'attr-color' });
    await inTenant(() =>
      service.update('attr-color', { swatchFit: 'contain' } as never),
    );
    expect(prisma.attribute.update).toHaveBeenCalledTimes(1);

    await inTenant(() => service.remove('attr-color'));
    expect(prisma.attribute.delete).toHaveBeenCalledTimes(1);

    // update/remove/addValue do their own Prisma existence checks and
    // never called findOne, so the flipped read changes nothing here.
    expect(withTenant).not.toHaveBeenCalled();
  });

  describe('module wiring', () => {
    const savedEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...savedEnv };
    });

    function prismaStubModule(prisma: ReturnType<typeof makePrisma>) {
      // PrismaModule is @Global in the real app; mirror that here.
      @Global()
      @Module({
        providers: [{ provide: PrismaService, useValue: prisma }],
        exports: [PrismaService],
      })
      class PrismaStubModule {}
      return PrismaStubModule;
    }

    it('flag-off boot needs no DB URL and reads via Prisma', async () => {
      delete process.env.DATABASE_URL;
      delete process.env.TENANT_DATABASE_URL;
      delete process.env.DRIZZLE_DATABASE_ENABLED;
      delete process.env.DRIZZLE_CLOSURES;
      delete process.env.DRIZZLE_CLOSURE_ATTRIBUTES_READS;
      const prisma = makePrisma();
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), AttributesModule],
      }).compile();
      try {
        const service = moduleRef.get(AttributesService);
        await expect(service.findOne('attr-color')).resolves.toEqual({
          id: 'prisma-row',
        });
        expect(prisma.attribute.findFirst).toHaveBeenCalledTimes(1);
      } finally {
        await moduleRef.close();
      }
    });

    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase();
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), AttributesModule],
      })
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const service = moduleRef.get(AttributesService);
        await expect(
          inTenant(() => service.findOne('attr-color')),
        ).resolves.toEqual({ ...colorRow, values: [redRow, blueRow] });
        expect(withTenant).toHaveBeenCalledTimes(2);
        expect(prisma.attribute.findFirst).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
