import { NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { SizeChartsService } from '../size-charts.service';

/**
 * Dual-path write tests (packet16-J, 'size-charts.writes'). Real
 * ClosureFlagsService with injected registry (shipped entry lands
 * in the packet16 integration packet); fakes only for
 * Prisma/DatabaseService. NOT golden proof (DEC-22; packet16j
 * golden spec covers real-DB equivalence incl. JSONB tableData).
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const rawRow = {
  tenantId: TENANT_ID,
  id: 'chart-1',
  name: 'Panjabi',
  description: null,
  image: null,
  tableData: [{ size: 'M', chest: 40 }],
  isActive: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};

const REGISTRY = {
  'size-charts.reads': {
    owner: 'drizzle-migration',
    description: 'test registry entry',
    expiry: 'test',
  },
  'size-charts.writes': {
    owner: 'drizzle-migration',
    description: 'test registry entry',
    expiry: 'test',
  },
};

function makeFlags(env: Record<string, string>): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY,
    auditLog: () => {},
    warnLog: () => {},
  });
}

function writesEnabled(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'size-charts.writes',
  });
}

type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];

function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      opts?: unknown,
    ) => {
      options.push(opts);
      return fn({ query });
    },
  );
  return { database: { withTenant }, withTenant, calls, options };
}

function makePrisma() {
  return {
    sizeChart: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(rawRow),
      create: jest.fn().mockResolvedValue(rawRow),
      update: jest.fn().mockResolvedValue(rawRow),
      delete: jest.fn().mockResolvedValue(rawRow),
    },
    product: { findFirst: jest.fn().mockResolvedValue(null) },
  };
}

function inTenant<T>(fn: () => Promise<T>, tenantId = TENANT_ID): Promise<T> {
  return runWithTenant({ tenantId, slug: 'test' }, fn);
}

describe('SizeChartsService writes closure selection', () => {
  it('default off: create/update/remove stay on Prisma, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => [rawRow]);
    const service = new SizeChartsService(
      prisma as never,
      database as never,
      makeFlags({}),
    );
    await inTenant(() => service.create({ name: 'Panjabi' }));
    await inTenant(() => service.update('chart-1', { name: 'Kurta' }));
    await expect(inTenant(() => service.remove('chart-1'))).resolves.toEqual({
      message: 'Size chart deleted',
    });
    expect(prisma.sizeChart.create).toHaveBeenCalledTimes(1);
    expect(prisma.sizeChart.update).toHaveBeenCalledTimes(1);
    expect(prisma.sizeChart.delete).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('master off / cohort mismatch: Prisma; cohort match: Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => [rawRow]);
    const service = new SizeChartsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'size-charts.writes',
        DRIZZLE_CLOSURE_SIZE_CHARTS_WRITES_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await inTenant(() => service.create({ name: 'Panjabi' }));
    expect(prisma.sizeChart.create).toHaveBeenCalledTimes(1);
    await inTenant(() => service.create({ name: 'Panjabi' }), OTHER_TENANT_ID);
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant.mock.calls[0][0]).toBe(OTHER_TENANT_ID);
  });

  it('enabled: create binds tableData as JSON text ::jsonb, tenant_id=$1', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(() => [rawRow]);
    const service = new SizeChartsService(
      prisma as never,
      database as never,
      writesEnabled(),
    );
    const result = await inTenant(() =>
      service.create({
        name: 'Panjabi',
        tableData: [{ size: 'M', chest: 40 }],
      }),
    );
    expect(result).toEqual(rawRow);
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toContain('INSERT INTO "SizeChart" AS s');
    expect(calls[0].text).toContain('$6::jsonb');
    expect(calls[0].text).toContain('RETURNING s.tenant_id AS "tenantId"');
    expect(calls[0].params?.[0]).toBe(TENANT_ID);
    expect(calls[0].params?.[5]).toBe('[{"size":"M","chest":40}]');
    expect(prisma.sizeChart.create).not.toHaveBeenCalled();
  });

  it('enabled: create without tableData omits the column (DB default [])', async () => {
    const { database, calls } = makeDatabase(() => [
      { ...rawRow, tableData: [] },
    ]);
    const service = new SizeChartsService(
      makePrisma() as never,
      database as never,
      writesEnabled(),
    );
    await inTenant(() => service.create({ name: 'Panjabi' }));
    expect(calls[0].text.split('VALUES')[0]).not.toContain('tableData');
    expect(calls[0].params).toHaveLength(6);
    expect(calls[0].params?.slice(2)).toEqual(['Panjabi', null, null, true]);
  });

  it('enabled: update sets only provided fields; tableData null binds NULL ::jsonb', async () => {
    const { database, calls } = makeDatabase(() => [rawRow]);
    const service = new SizeChartsService(
      makePrisma() as never,
      database as never,
      writesEnabled(),
    );
    await inTenant(() =>
      service.update('chart-1', { tableData: null } as never),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toContain('"tableData" = $3::jsonb');
    expect(calls[0].text).toContain('WHERE s.tenant_id = $1 AND s.id = $2');
    expect(calls[0].params).toEqual([TENANT_ID, 'chart-1', null]);
  });

  it('enabled: update/remove missing or other-tenant id -> NotFound (P2025 mapped)', async () => {
    const { database } = makeDatabase(() => []);
    const service = new SizeChartsService(
      makePrisma() as never,
      database as never,
      writesEnabled(),
    );
    await expect(
      inTenant(() => service.update('nope', { name: 'X' })),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(inTenant(() => service.remove('nope'))).rejects.toThrow(
      'Size chart not found',
    );
  });

  it('enabled: remove deletes tenant-scoped and returns the message', async () => {
    const { database, calls } = makeDatabase(() => [{ id: 'chart-1' }]);
    const service = new SizeChartsService(
      makePrisma() as never,
      database as never,
      writesEnabled(),
    );
    await expect(inTenant(() => service.remove('chart-1'))).resolves.toEqual({
      message: 'Size chart deleted',
    });
    expect(calls[0].text).toContain('DELETE FROM "SizeChart" AS s');
    expect(calls[0].params).toEqual([TENANT_ID, 'chart-1']);
  });

  it('enabled but DatabaseService unwired: throws, no Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = new SizeChartsService(
      prisma as never,
      undefined,
      writesEnabled(),
    );
    await expect(
      inTenant(() => service.create({ name: 'Panjabi' })),
    ).rejects.toThrow('size-charts.writes');
    expect(prisma.sizeChart.create).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase(() => {
      throw new Error('boom');
    });
    const service = new SizeChartsService(
      prisma as never,
      database as never,
      writesEnabled(),
    );
    await expect(
      inTenant(() => service.create({ name: 'Panjabi' })),
    ).rejects.toThrow('boom');
    expect(prisma.sizeChart.create).not.toHaveBeenCalled();
  });
});
