import { NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { SizeChartsService } from '../size-charts.service';

/**
 * Packet43-B unit: 'size-charts.product-resolution' selector +
 * service dual-path (flag OFF = Prisma, context-less = Prisma,
 * enabled-but-unwired throws, priority/inactive-skip/null/404
 * shaping on the SQL path, explicit tenant_id predicates).
 */
const TENANT = '11111111-1111-4111-8111-111111111111';
const KEY = 'size-charts.product-resolution';
const REGISTRY = {
  [KEY]: { owner: 'drizzle-migration', description: 't', expiry: 't' },
  // Prisma-path findOne probes 'size-charts.reads' (off here).
  'size-charts.reads': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: KEY }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });

const chartRow = (id: string, isActive: boolean) => ({
  tenantId: TENANT,
  id,
  name: `chart-${id}`,
  description: null,
  image: null,
  tableData: [],
  isActive,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
});

// Scripted tx.query answers in call order: product, multi, charts.
function fakeDb(answers: unknown[][]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  let i = 0;
  const db = {
    withTenant: async (
      _tenantId: string,
      fn: (tx: {
        query: (s: string, p: unknown[]) => Promise<unknown[]>;
      }) => Promise<unknown>,
    ) =>
      fn({
        query: async (sql: string, params: unknown[]) => {
          calls.push({ sql, params });
          return answers[i++] ?? [];
        },
      }),
  };
  return { db: db as never, calls };
}

function service(opts: {
  on: boolean;
  answers?: unknown[][];
  wired?: boolean;
}) {
  const productFindFirst = jest.fn().mockResolvedValue({
    sizeChartId: 'prisma-chart',
    category: null,
    productCategories: [],
  });
  const chartFindFirst = jest
    .fn()
    .mockResolvedValue(chartRow('prisma-chart', true));
  const prisma = {
    product: { findFirst: productFindFirst },
    sizeChart: { findFirst: chartFindFirst },
  } as never;
  const { db, calls } = fakeDb(opts.answers ?? []);
  const svc = new SizeChartsService(
    prisma,
    opts.wired === false ? undefined : db,
    flags(opts.on),
  );
  return { svc, productFindFirst, chartFindFirst, calls };
}

const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

describe('packet43-B size-charts.product-resolution', () => {
  it('flag OFF serves Prisma even inside tenant context', async () => {
    const { svc, productFindFirst, calls } = service({ on: false });
    const result = await inTenant(() => svc.findByProductSlug('panjabi'));
    expect(result?.id).toBe('prisma-chart');
    expect(productFindFirst).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
  });

  it('flag ON without tenant context stays Prisma (pinned)', async () => {
    const { svc, productFindFirst, calls } = service({ on: true });
    const result = await svc.findByProductSlug('panjabi');
    expect(result?.id).toBe('prisma-chart');
    expect(productFindFirst).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
  });

  it('enabled but unwired throws, no silent Prisma fallback', async () => {
    const { svc } = service({ on: true, wired: false });
    await expect(
      inTenant(() => svc.findByProductSlug('panjabi')),
    ).rejects.toThrow('size-charts.product-resolution');
  });

  it('flag ON: product chart wins, tenant-predicated SQL, Prisma untouched', async () => {
    const { svc, productFindFirst, calls } = service({
      on: true,
      answers: [
        [{ id: 'p1', productChartId: 'c1', categoryChartId: 'c2' }],
        [{ chartId: 'c3' }],
        [chartRow('c2', true), chartRow('c1', true), chartRow('c3', true)],
      ],
    });
    const result = await inTenant(() => svc.findByProductSlug('panjabi'));
    expect(result?.id).toBe('c1');
    expect(productFindFirst).not.toHaveBeenCalled();
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call.sql).toContain('tenant_id = $1');
      expect(call.params[0]).toBe(TENANT);
    }
    expect(calls[0].params).toEqual([TENANT, 'panjabi']);
    expect(calls[2].params).toEqual([TENANT, ['c1', 'c2', 'c3']]);
  });

  it('flag ON: inactive product chart falls to legacy, then multi', async () => {
    const { svc } = service({
      on: true,
      answers: [
        [{ id: 'p1', productChartId: 'c1', categoryChartId: 'c2' }],
        [{ chartId: 'c3' }],
        [chartRow('c1', false), chartRow('c2', false), chartRow('c3', true)],
      ],
    });
    const result = await inTenant(() => svc.findByProductSlug('panjabi'));
    expect(result?.id).toBe('c3');
  });

  it('flag ON: all candidates inactive/missing -> null', async () => {
    const { svc } = service({
      on: true,
      answers: [
        [{ id: 'p1', productChartId: 'gone', categoryChartId: 'c2' }],
        [],
        [chartRow('c2', false)],
      ],
    });
    await expect(
      inTenant(() => svc.findByProductSlug('panjabi')),
    ).resolves.toBeNull();
  });

  it('flag ON: no candidates -> null without chart query', async () => {
    const { svc, calls } = service({
      on: true,
      answers: [
        [{ id: 'p1', productChartId: null, categoryChartId: null }],
        [{ chartId: null }],
      ],
    });
    await expect(
      inTenant(() => svc.findByProductSlug('panjabi')),
    ).resolves.toBeNull();
    expect(calls).toHaveLength(2);
  });

  it('flag ON: missing product -> identical 404', async () => {
    const { svc } = service({ on: true, answers: [[]] });
    await expect(
      inTenant(() => svc.findByProductSlug('nope')),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      inTenant(() => svc.findByProductSlug('nope')),
    ).rejects.toThrow('Product not found');
  });
});
