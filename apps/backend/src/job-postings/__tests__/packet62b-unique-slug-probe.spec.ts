import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { JobPostingsService } from '../job-postings.service';
import { JobPostingsDrizzleRepository } from '../job-postings-drizzle.repository';
import {
  JobPostingsUniqueSlugProbeDrizzleRepository,
  selectJobPostingsUniqueSlugProbe,
} from '../job-postings-unique-slug-probe-drizzle.repository';

/**
 * Packet62-B unit: 'job-postings.unique-slug-probe'
 * selection + SQL shape + uniqueSlug loop parity.
 * Flag OFF / context-less = Prisma; enabled-but-unwired
 * throws; id-only select (existence is the only
 * consumed outcome, Prisma already selects id only),
 * tenant_id = $1, read-only tx, candidate loop
 * (base, base-2, … first free wins) identical.
 * Real-DB equivalence + isolation is the packet62b
 * golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const KEY = 'job-postings.unique-slug-probe';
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

function makeDatabase(taken: ReadonlySet<string>) {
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
          if (!sql.includes('FROM "JobPosting"')) {
            throw new Error(`unexpected SQL: ${sql}`);
          }
          const slug = params?.[1] as string;
          return taken.has(slug) ? [{ id: `id-${slug}` }] : [];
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

function prismaFake(taken: ReadonlySet<string>) {
  const findFirst = jest.fn(
    async (args: { where: { slug: string }; select: { id: true } }) =>
      taken.has(args.where.slug) ? { id: `id-${args.where.slug}` } : null,
  );
  return { prisma: { jobPosting: { findFirst } }, findFirst };
}

function service(
  prisma: unknown,
  database: unknown,
  on: boolean,
): JobPostingsService {
  return new JobPostingsService(
    prisma as never,
    { canUse: () => true } as never,
    database as never,
    flags(on),
  );
}

// uniqueSlug is private; exercised directly (packet59b
// precedent) — its create() caller is covered by
// job-postings.service.spec.ts on the Prisma path.
const uniqueSlug = (svc: JobPostingsService, base: string) =>
  (
    svc as never as { uniqueSlug: (b: string) => Promise<string> }
  ).uniqueSlug(base);

describe('packet62-B unique-slug-probe selector', () => {


  it('context-less throws even with flag ON', () => {
    const { database } = makeDatabase(new Set());
    const repo = new JobPostingsUniqueSlugProbeDrizzleRepository(
      database as never,
    );
    expect(() => selectJobPostingsUniqueSlugProbe(flags(true), repo)).toThrow(/Tenant context required/);
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { database } = makeDatabase(new Set());
    const repo = new JobPostingsUniqueSlugProbeDrizzleRepository(
      database as never,
    );
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectJobPostingsUniqueSlugProbe(flags(true), repo)).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() =>
        selectJobPostingsUniqueSlugProbe(flags(true), undefined),
      ).toThrow(/job-postings\.unique-slug-probe.*not wired/);
    });
  });
});

describe('packet62-B unique-slug-probe SQL shape', () => {
  it('id only, tenant_id=$1, slug=$2, read-only, no other columns', async () => {
    const { database, calls, options } = makeDatabase(new Set(['engineer']));
    const repo = new JobPostingsUniqueSlugProbeDrizzleRepository(
      database as never,
    );
    await expect(repo.findPostingIdBySlug(TENANT, 'engineer')).resolves.toEqual(
      { id: 'id-engineer' },
    );
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('SELECT id FROM "JobPosting"');
    expect(calls[0].sql).toContain('WHERE tenant_id = $1 AND slug = $2');
    for (const col of [
      'title',
      'salaryMin',
      'salaryMax',
      'salaryDisplay',
      'description',
      'requirements',
      'benefits',
      'createdById',
      'status',
      'deadline',
    ])
      expect(calls[0].sql).not.toContain(col);
    expect(calls[0].params).toEqual([TENANT, 'engineer']);
  });

  it('free slug maps null', async () => {
    const { database } = makeDatabase(new Set());
    const repo = new JobPostingsUniqueSlugProbeDrizzleRepository(
      database as never,
    );
    await expect(repo.findPostingIdBySlug(TENANT, 'free')).resolves.toBeNull();
  });
});

describe('packet62-B uniqueSlug loop parity', () => {
  // Slug loop now lives in JobPostingsDrizzleRepository.create.
  const createWithTaken = async (taken: ReadonlySet<string>, base: string) => {
    const probes: string[] = [];
    let insertedSlug = '';
    const database = {
      withTenant: async (_t: string, fn: (tx: any) => Promise<unknown>) =>
        fn({
          query: async (sql: string, params?: unknown[]) => {
            if (sql.includes('jp.slug = $2')) {
              probes.push(params?.[1] as string);
              return taken.has(params?.[1] as string) ? [{ id: 'x' }] : [];
            }
            if (sql.startsWith('INSERT INTO "JobPosting"')) {
              insertedSlug = params?.[2] as string;
              return [{ id: 'jp-1' }];
            }
            if (sql.includes('"deptId"')) {
              return [{
                tenantId: TENANT, id: 'jp-1', slug: insertedSlug, title: 'Engineer',
                departmentId: null, designationId: null, location: 'Dhaka',
                employmentType: 'Full-time', salaryMin: null, salaryMax: null,
                salaryDisplay: null, description: 'd', requirements: null,
                responsibilities: null, benefits: null, deadline: null,
                status: 'DRAFT', sortOrder: 0, createdById: null,
                createdAt: new Date(), updatedAt: new Date(),
                deptId: null, deptName: null, deptSlug: null,
                desigId: null, desigName: null, desigSlug: null,
              }];
            }
            throw new Error(`unexpected SQL: ${sql}`);
          },
        }),
    };
    const repo = new JobPostingsDrizzleRepository(database as never);
    const row = await repo.create(TENANT, { title: 'Engineer', location: 'Dhaka', description: 'd' }, base, () => {});
    return { slug: row.slug, probes };
  };
  it.each([
    [[], 'engineer', 'engineer', 1],
    [['engineer'], 'engineer', 'engineer-2', 2],
    [['engineer', 'engineer-2'], 'engineer', 'engineer-3', 3],
    [['engineer', 'engineer-2', 'engineer-3', 'engineer-4'], 'engineer', 'engineer-5', 5],
    [['engineer-2'], 'engineer', 'engineer', 1],
    [['engineer-2', 'engineer-2-2'], 'engineer-2', 'engineer-2-3', 3],
  ] as const)(
    'taken=%j base=%s -> %s (probes=%s)',
    async (takenList, base, expected, probeCount) => {
      const { slug, probes } = await createWithTaken(new Set(takenList), base);
      expect(slug).toBe(expected);
      expect(probes).toHaveLength(probeCount);
      expect(probes[0]).toBe(base);
      expect(probes[probes.length - 1]).toBe(expected);
    },
  );

  it('flag ON in context but unwired throws, Prisma untouched', async () => {
    const { prisma, findFirst } = prismaFake(new Set());
    const svc = service(prisma, undefined, true);
    await expect(
      inTenant(() => svc.create({ title: 'Engineer' } as never)),
    ).rejects.toThrow(/not wired/);
    expect(findFirst).not.toHaveBeenCalled();
  });
});
