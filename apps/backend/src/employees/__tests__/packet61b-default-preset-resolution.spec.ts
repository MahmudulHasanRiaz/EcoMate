import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { DEFAULT_ACCESS_PRESET_ID, EmployeesService } from '../employees.service';
import {
  EmployeesDefaultPresetResolutionDrizzleRepository,
  selectEmployeesDefaultPresetResolution,
} from '../employees-default-preset-resolution-drizzle.repository';

/**
 * Packet61-B unit: 'employees.default-preset-resolution'
 * selection + SQL shape + resolveDefaultPresetId parity.
 * Flag OFF / context-less = Prisma; enabled-but-unwired
 * throws; id-only selects (both Prisma legs already
 * select id only; permissions/name/description never
 * read), tenant_id = $1, legacy-first precedence,
 * read-only tx. Real-DB equivalence + isolation is the
 * packet61b golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const KEY = 'employees.default-preset-resolution';
const REGISTRY = {
  [KEY]: { owner: 'drizzle-migration', description: 't', expiry: 't' },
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
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

type Row = { id: string; name: string; isSystem: boolean };
// Scenarios keyed by which rows exist in the tenant.
const SCENARIOS: Record<string, { rows: Row[]; expected: string | undefined }> =
  {
    'legacy + manager -> legacy wins': {
      rows: [
        { id: DEFAULT_ACCESS_PRESET_ID, name: 'Manager', isSystem: true },
        { id: 'mgr-1', name: 'Manager', isSystem: true },
      ],
      expected: DEFAULT_ACCESS_PRESET_ID,
    },
    'manager only -> manager': {
      rows: [{ id: 'mgr-1', name: 'Manager', isSystem: true }],
      expected: 'mgr-1',
    },
    'legacy only -> legacy': {
      rows: [
        { id: DEFAULT_ACCESS_PRESET_ID, name: 'Manager', isSystem: true },
      ],
      expected: DEFAULT_ACCESS_PRESET_ID,
    },
    'non-system Manager + system Admin -> undefined': {
      rows: [
        { id: 'mgr-custom', name: 'Manager', isSystem: false },
        { id: 'admin-1', name: 'Admin', isSystem: true },
      ],
      expected: undefined,
    },
    'empty -> undefined': { rows: [], expected: undefined },
  };

function makeDatabase(rows: Row[]) {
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
          if (!sql.includes('FROM "AccessPreset"'))
            throw new Error(`unexpected SQL: ${sql}`);
          const hit = sql.includes('p.id = $2')
            ? rows.find((r) => r.id === (params as string[])[1])
            : rows.find(
                (r) => r.isSystem && r.name === (params as string[])[1],
              );
          return hit ? [{ id: hit.id }] : [];
        },
      });
    },
  };
  return { database, calls, options };
}

const boomPrisma = new Proxy(
  {},
  {
    get: () => {
      throw new Error('Prisma must not be touched on the Drizzle path');
    },
  },
) as never;

function prismaFake(rows: Row[]) {
  const findFirst = jest.fn(
    async (args: {
      where: { id?: string; isSystem?: boolean; name?: string };
      select: { id: true };
    }) => {
      const w = args.where;
      const hit =
        w.id !== undefined
          ? rows.find((r) => r.id === w.id)
          : rows.find((r) => r.isSystem === w.isSystem && r.name === w.name);
      return hit ? { id: hit.id } : null;
    },
  );
  return { prisma: { accessPreset: { findFirst } }, findFirst };
}

function service(
  prisma: unknown,
  database: unknown,
  on: boolean,
): EmployeesService {
  return new EmployeesService(
    prisma as never,
    undefined,
    database as never,
    flags(on),
  );
}

// resolveDefaultPresetId is private; exercised directly
// (packet60b precedent) — its create() caller stays
// pinned Prisma on both paths.
const resolve = (svc: EmployeesService) =>
  (
    svc as never as {
      resolveDefaultPresetId: () => Promise<string | undefined>;
    }
  ).resolveDefaultPresetId();

describe('packet61-B default-preset-resolution selector', () => {
  it('flag OFF / unwired flags = Prisma (null), even in context', () => {
    const { database } = makeDatabase([]);
    const repo = new EmployeesDefaultPresetResolutionDrizzleRepository(
      database as never,
    );
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectEmployeesDefaultPresetResolution(flags(false), repo)).toBeNull();
      expect(selectEmployeesDefaultPresetResolution(undefined, repo)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { database } = makeDatabase([]);
    const repo = new EmployeesDefaultPresetResolutionDrizzleRepository(
      database as never,
    );
    expect(selectEmployeesDefaultPresetResolution(flags(true), repo)).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { database } = makeDatabase([]);
    const repo = new EmployeesDefaultPresetResolutionDrizzleRepository(
      database as never,
    );
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectEmployeesDefaultPresetResolution(flags(true), repo)).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() =>
        selectEmployeesDefaultPresetResolution(flags(true), undefined),
      ).toThrow(/employees\.default-preset-resolution.*not wired/);
    });
  });
});

describe('packet61-B default-preset-resolution SQL shape', () => {
  it('legacy hit: one id-only probe, tenant_id=$1, read-only, no sensitive columns', async () => {
    const { database, calls, options } = makeDatabase(
      SCENARIOS['legacy + manager -> legacy wins'].rows,
    );
    const repo = new EmployeesDefaultPresetResolutionDrizzleRepository(
      database as never,
    );
    await expect(
      repo.resolveDefaultPresetId(TENANT, DEFAULT_ACCESS_PRESET_ID),
    ).resolves.toBe(DEFAULT_ACCESS_PRESET_ID);
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('SELECT p.id FROM "AccessPreset" p');
    expect(calls[0].sql).toContain('WHERE p.tenant_id = $1 AND p.id = $2');
    expect(calls[0].params).toEqual([TENANT, DEFAULT_ACCESS_PRESET_ID]);
    for (const col of ['permissions', 'description', 'name', 'isSystem'])
      expect(calls[0].sql).not.toContain(col);
  });

  it('legacy miss: second probe isSystem + bound Manager name, id only', async () => {
    const { database, calls } = makeDatabase(
      SCENARIOS['manager only -> manager'].rows,
    );
    const repo = new EmployeesDefaultPresetResolutionDrizzleRepository(
      database as never,
    );
    await expect(
      repo.resolveDefaultPresetId(TENANT, DEFAULT_ACCESS_PRESET_ID),
    ).resolves.toBe('mgr-1');
    expect(calls).toHaveLength(2);
    expect(calls[1].sql).toContain('SELECT p.id FROM "AccessPreset" p');
    expect(calls[1].sql).toContain(
      'WHERE p.tenant_id = $1 AND p."isSystem" = true AND p.name = $2',
    );
    expect(calls[1].params).toEqual([TENANT, 'Manager']);
    for (const col of ['permissions', 'description'])
      expect(calls[1].sql).not.toContain(col);
  });
});

describe('packet61-B resolveDefaultPresetId parity', () => {
  it.each(Object.entries(SCENARIOS))('%s', async (_label, scenario) => {
    const { prisma, findFirst } = prismaFake(scenario.rows);
    const off = service(prisma, undefined, false);
    const a = await inTenant(() => resolve(off));
    expect(a).toBe(scenario.expected);
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: DEFAULT_ACCESS_PRESET_ID },
      select: { id: true },
    });
    if (a !== DEFAULT_ACCESS_PRESET_ID) {
      expect(findFirst).toHaveBeenCalledWith({
        where: { isSystem: true, name: 'Manager' },
        select: { id: true },
      });
    }

    const { database, calls } = makeDatabase(scenario.rows);
    const on = service(boomPrisma, database, true);
    const b = await inTenant(() => resolve(on));
    expect(b).toBe(a);
    expect(calls[0].params?.[0]).toBe(TENANT);
  });

  it('context-less flag ON stays Prisma', async () => {
    const { prisma, findFirst } = prismaFake(
      SCENARIOS['manager only -> manager'].rows,
    );
    const svc = service(prisma, undefined, true);
    await expect(resolve(svc)).resolves.toBe('mgr-1');
    expect(findFirst).toHaveBeenCalledTimes(2);
  });

  it('flag ON in context but unwired throws, Prisma untouched', async () => {
    const { prisma, findFirst } = prismaFake([]);
    const svc = service(prisma, undefined, true);
    await expect(inTenant(() => resolve(svc))).rejects.toThrow(
      /employees\.default-preset-resolution.*not wired/,
    );
    expect(findFirst).not.toHaveBeenCalled();
  });
});
