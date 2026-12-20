import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { JobPostingsService } from '../job-postings.service';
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
  it('flag OFF / unwired flags = Prisma (null), even in context', () => {
    const { database } = makeDatabase(new Set());
    const repo = new JobPostingsUniqueSlugProbeDrizzleRepository(
      database as never,
    );
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectJobPostingsUniqueSlugProbe(flags(false), repo)).toBeNull();
      expect(selectJobPostingsUniqueSlugProbe(undefined, repo)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { database } = makeDatabase(new Set());
    const repo = new JobPostingsUniqueSlugProbeDrizzleRepository(
      database as never,
    );
    expect(selectJobPostingsUniqueSlugProbe(flags(true), repo)).toBeNull();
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
  it.each([
    [[], 'engineer', 'engineer', 1],
    [['engineer'], 'engineer', 'engineer-2', 2],
    [['engineer', 'engineer-2'], 'engineer', 'engineer-3', 3],
    [
      ['engineer', 'engineer-2', 'engineer-3', 'engineer-4'],
      'engineer',
      'engineer-5',
      5,
    ],
    // Gap: only the suffixed slug exists — base is free,
    // loop stops at the first candidate on both paths.
    [['engineer-2'], 'engineer', 'engineer', 1],
    // Base already suffixed-looking: suffix appends again.
    [['engineer-2', 'engineer-2-2'], 'engineer-2', 'engineer-2-3', 3],
  ] as const)(
    'taken=%j base=%s -> %s (probes=%s)',
    async (takenList, base, expected, probeCount) => {
      const taken = new Set<string>(takenList);
      const { prisma, findFirst } = prismaFake(taken);
      const off = service(prisma, undefined, false);
      const a = await inTenant(() => uniqueSlug(off, base));
      expect(a).toBe(expected);
      expect(findFirst).toHaveBeenCalledTimes(probeCount);
      expect(findFirst.mock.calls[0][0]).toEqual({
        where: { slug: base },
        select: { id: true },
      });

      const { database, calls } = makeDatabase(taken);
      const on = service(boomPrisma, database, true);
      const b = await inTenant(() => uniqueSlug(on, base));
      expect(b).toBe(a);
      expect(calls).toHaveLength(probeCount);
      // Same candidate sequence, tenant-bound every probe.
      expect(calls.map((c) => c.params?.[1])).toEqual(
        findFirst.mock.calls.map((c) => c[0].where.slug),
      );
      for (const call of calls) expect(call.params?.[0]).toBe(TENANT);
    },
  );

  it('context-less flag ON stays Prisma', async () => {
    const { prisma, findFirst } = prismaFake(new Set(['engineer']));
    const svc = service(prisma, undefined, true);
    await expect(uniqueSlug(svc, 'engineer')).resolves.toBe('engineer-2');
    expect(findFirst).toHaveBeenCalledTimes(2);
  });

  it('flag ON in context but unwired throws, Prisma untouched', async () => {
    const { prisma, findFirst } = prismaFake(new Set());
    const svc = service(prisma, undefined, true);
    await expect(inTenant(() => uniqueSlug(svc, 'engineer'))).rejects.toThrow(
      /job-postings\.unique-slug-probe.*not wired/,
    );
    expect(findFirst).not.toHaveBeenCalled();
  });
});
