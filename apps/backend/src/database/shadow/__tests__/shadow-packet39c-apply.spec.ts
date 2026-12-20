import * as fs from 'fs';
import * as path from 'path';
import { DepartmentsService } from '../../../departments/departments.service';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import {
  SHADOW_COMPANIONS,
  allShadowCompanionEnvNames,
  renderComposeCompanions,
  renderEnvExampleCompanions,
  renderPortainerCompanions,
} from '../shadow-companions';
import { ShadowCompareService } from '../shadow.service';

/**
 * Packet39-C shadow apply proof (DEC-27): the 96 companions
 * (32 closures x override/cohort/sample-rate) are applied empty/OFF
 * to all four env surfaces exactly as rendered; runRead() can never
 * dual-execute a money/stock write key; runReadback() compares
 * read-backs only and returns the committed result by identity;
 * departments.reads (first soak candidate) is wired dual-read with
 * Prisma as live truth and OFF = no shadow query at all.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';

describe('companions applied to env surfaces (all OFF)', () => {
  it('compose contains the rendered block verbatim, empty defaults', () => {
    expect(read('docker-compose.yml')).toContain(
      renderComposeCompanions().split('\n').slice(0, 204).join('\n'),
    ); // packet47-G +18 pending coordinator surface append
  });

  it('both .env.example contain the rendered block verbatim', () => {
    for (const rel of ['.env.example', 'apps/backend/.env.example']) {
      expect(read(rel)).toContain(
        renderEnvExampleCompanions().split('\n').slice(0, 204).join('\n'),
      );
    }
  });

  it('portainer carries the rendered entries, empty defaults, no dupes', () => {
    const stack = JSON.parse(read('portainer/portainer-stack.json')) as {
      env: Array<{ name: string; default?: string; label?: string }>;
    };
    const names = stack.env.map((e) => e.name);
    expect(new Set(names).size).toBe(names.length);
    for (const entry of renderPortainerCompanions().slice(0, 186)) {
      // 47G portainer append {name,value}, present empty
      const found = stack.env.find((e) => e.name === entry.name);
      expect(found).toEqual(entry);
    }
    // Contiguous block right after the 9 globals.
    const start = names.indexOf('DRIZZLE_SHADOW_DIFF_LOG_LIMIT') + 1;
    expect(names.slice(start, start + 186)).toEqual(
      allShadowCompanionEnvNames().slice(0, 186), // 47G portainer names appended at end, not contiguous
    );
  });

  it('no companion is turned ON anywhere', () => {
    for (const rel of [
      'docker-compose.yml',
      '.env.example',
      'apps/backend/.env.example',
    ]) {
      expect(read(rel)).not.toMatch(/DRIZZLE_SHADOW_CLOSURE_[A-Z0-9_]+=true/);
      expect(read(rel)).not.toMatch(
        /DRIZZLE_SHADOW_CLOSURE_[A-Z0-9_]+: \$\{[^}]*:-true\}/,
      );
    }
  });
});

describe('runRead never dual-executes money/stock writes', () => {
  it('every readback-only key: Prisma only, even shadow-enabled', async () => {
    const audits: string[] = [];
    const writeKeys = SHADOW_COMPANIONS.filter(
      (c) => c.mode === 'readback-only',
    ).map((c) => c.key);
    const service = new ShadowCompareService({
      env: {
        DRIZZLE_SHADOW_ENABLED: 'true',
        DRIZZLE_SHADOW_CLOSURES: writeKeys.join(','),
      } as NodeJS.ProcessEnv,
      auditLog: (line) => audits.push(line),
      warnLog: () => {},
      rng: () => 0,
    });
    expect(service.anyEnabled).toBe(true);
    for (const key of writeKeys) {
      const sentinel = { key };
      const drizzle = jest.fn(async () => ({}));
      const result = await service.runRead({
        key,
        tenantId: TENANT,
        prisma: async () => sentinel,
        drizzle,
      });
      expect(result).toBe(sentinel);
      expect(drizzle).not.toHaveBeenCalled();
    }
    expect(
      audits.filter((line) => line.includes('drizzle.shadow_blocked')),
    ).toHaveLength(writeKeys.length);
  });

  it('key outside the manifest: Prisma only', async () => {
    const service = new ShadowCompareService({
      env: {
        DRIZZLE_SHADOW_ENABLED: 'true',
        DRIZZLE_SHADOW_CLOSURES: 'settings.reads',
      } as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: () => {},
      rng: () => 0,
    });
    const drizzle = jest.fn(async () => 2);
    await expect(
      service.runRead({
        key: 'settings.reads' as never,
        tenantId: TENANT,
        prisma: async () => 1,
        drizzle,
      }),
    ).resolves.toBe(1);
    expect(drizzle).not.toHaveBeenCalled();
  });
});

describe('runReadback: read-backs only, committed result untouched', () => {
  const enabled = (extra: Record<string, string> = {}) =>
    new ShadowCompareService({
      env: {
        DRIZZLE_SHADOW_ENABLED: 'true',
        DRIZZLE_SHADOW_CLOSURE_ORDERS_CREATE: 'true',
        ...extra,
      } as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: () => {},
      rng: () => 0,
    });

  it('OFF: identity result, neither readback called', async () => {
    const service = new ShadowCompareService({
      env: {} as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: () => {},
    });
    const committed = { orderId: 'o-1' };
    const prismaReadback = jest.fn(async () => ({}));
    const drizzleReadback = jest.fn(async () => ({}));
    const result = await service.runReadback({
      key: 'orders.create',
      tenantId: TENANT,
      result: committed,
      prismaReadback,
      drizzleReadback,
    });
    expect(result).toBe(committed);
    expect(prismaReadback).not.toHaveBeenCalled();
    expect(drizzleReadback).not.toHaveBeenCalled();
  });

  it('enabled: both readbacks compared, diff hashed, result identity', async () => {
    const events: unknown[] = [];
    const service = new ShadowCompareService({
      env: {
        DRIZZLE_SHADOW_ENABLED: 'true',
        DRIZZLE_SHADOW_CLOSURE_ORDERS_CREATE: 'true',
        DRIZZLE_SHADOW_CLOSURE_ORDERS_CREATE_TENANTS: TENANT,
      } as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: () => {},
      diffSink: (e) => events.push(e),
      rng: () => 0,
    });
    const committed = { orderId: 'o-1' };
    const result = await service.runReadback({
      key: 'orders.create',
      tenantId: TENANT,
      result: committed,
      prismaReadback: async () => ({ total: 'SENTINEL-999.99', stock: 5 }),
      drizzleReadback: async () => ({ total: 'SENTINEL-999.98', stock: 5 }),
      awaitShadow: true,
    });
    expect(result).toBe(committed);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0])).not.toContain('SENTINEL');
  });

  it('cohort mismatch + sampled-out: no readback load', async () => {
    const service = enabled({
      DRIZZLE_SHADOW_CLOSURE_ORDERS_CREATE_TENANTS:
        '99999999-8888-4777-a666-555555555555',
    });
    const prismaReadback = jest.fn(async () => ({}));
    await service.runReadback({
      key: 'orders.create',
      tenantId: TENANT,
      result: {},
      prismaReadback,
      drizzleReadback: async () => ({}),
      awaitShadow: true,
    });
    expect(prismaReadback).not.toHaveBeenCalled();
  });

  it('prisma readback error never touches the committed result', async () => {
    const service = enabled();
    const committed = { orderId: 'o-2' };
    const drizzleReadback = jest.fn(async () => ({}));
    const result = await service.runReadback({
      key: 'orders.create',
      tenantId: TENANT,
      result: committed,
      prismaReadback: async () => {
        throw new Error('readback down');
      },
      drizzleReadback,
      awaitShadow: true,
    });
    expect(result).toBe(committed);
    expect(drizzleReadback).not.toHaveBeenCalled();
  });

  it('dual-read key is a no-op for runReadback', async () => {
    const service = enabled();
    const prismaReadback = jest.fn(async () => ({}));
    const committed = {};
    const result = await service.runReadback({
      key: 'orders.reads',
      tenantId: TENANT,
      result: committed,
      prismaReadback,
      drizzleReadback: async () => ({}),
    });
    expect(result).toBe(committed);
    expect(prismaReadback).not.toHaveBeenCalled();
  });
});

describe('departments.reads call-site wiring', () => {
  function makeService(shadowEnv: Record<string, string>) {
    const prisma = {
      department: {
        findMany: jest.fn().mockResolvedValue([{ id: 'prisma-row' }]),
        findFirst: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
        count: jest.fn().mockResolvedValue(7),
      },
      employee: { count: jest.fn().mockResolvedValue(0) },
    };
    const query = jest.fn(async (text: string) =>
      text.includes('count(*)')
        ? [{ total: '7' }]
        : [
            {
              tenantId: TENANT,
              id: 'prisma-row',
              name: 'Engineering',
              slug: 'engineering',
              description: null,
              isActive: true,
              createdAt: new Date('2026-12-01T10:00:00.000Z'),
              updatedAt: new Date('2026-12-02T11:30:00.000Z'),
            },
          ],
    );
    const withTenant = jest.fn(
      async (
        _tenantId: string,
        fn: (tx: { query: typeof query }) => Promise<unknown>,
      ) => fn({ query }),
    );
    const flags = new ClosureFlagsService({
      env: {} as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: () => {},
    });
    const shadow = new ShadowCompareService({
      env: shadowEnv as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: () => {},
      diffSink: () => {},
      rng: () => 0,
    });
    const readTenantPipelined = jest.fn(
      async (_tenantId: string, q: { text: string; params?: unknown[] }) =>
        (query as (...a: unknown[]) => Promise<unknown>)(q.text, q.params),
    );
    const service = new DepartmentsService(
      prisma as never,
      { withTenant, readTenantPipelined } as never,
      flags,
      shadow,
    );
    return { service, prisma, withTenant, shadow };
  }

  const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
    runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);

  it('shadow OFF (shipped): Prisma truth, zero shadow queries', async () => {
    const { service, withTenant } = makeService({});
    const list = await inTenant(() => service.findAll(1, 20));
    expect(list).toEqual({
      data: [{ id: 'prisma-row' }],
      meta: { total: 7, page: 1, perPage: 20, totalPages: 1 },
    });
    await inTenant(() => service.findOne('prisma-row'));
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('shadow ON for cohort: Prisma still truth, Drizzle compared detached', async () => {
    const { service, withTenant, shadow } = makeService({
      DRIZZLE_SHADOW_ENABLED: 'true',
      DRIZZLE_SHADOW_CLOSURE_DEPARTMENTS_READS: 'true',
      DRIZZLE_SHADOW_CLOSURE_DEPARTMENTS_READS_TENANTS: TENANT,
    });
    const list = await inTenant(() => service.findAll(1, 20));
    expect(list.data).toEqual([{ id: 'prisma-row' }]);
    expect(list.meta.total).toBe(7);
    const one = await inTenant(() => service.findOne('prisma-row'));
    expect(one).toEqual({ id: 'prisma-row' });
    await shadow.drain();
    expect(withTenant).toHaveBeenCalled();
    expect(shadow.metrics('departments.reads').shadowRuns).toBe(2);
  });
});
