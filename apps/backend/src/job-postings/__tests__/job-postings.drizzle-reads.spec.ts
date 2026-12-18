import {
  ForbiddenException,
  Global,
  Module,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { FeatureFlagsService } from '@ecomate/feature-flags';
import { PrismaService } from '../../prisma/prisma.service';
import { JobPostingsModule } from '../job-postings.module';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { JobPostingsService } from '../job-postings.service';
import {
  escapeLikeContains,
  mapJobPostingRow,
} from '../job-postings-drizzle.repository';

/**
 * Dual-path read tests (packet5, coupons pattern). Selection goes
 * through the closure-flag system only ('job-postings.reads'); these
 * tests build a real ClosureFlagsService from env objects so the
 * matrix below is the production selection logic, not a stub of it.
 *
 * Scope under test: ONLY the pure reads (listPublic/
 * findPublicBySlug/listAdmin/findAdmin) flip. create/update writes
 * stay on Prisma even with the closure enabled — asserted below.
 * The careers feature gate (assertCareersFeature) still runs before
 * read selection on the admin reads, on both paths.
 *
 * PUBLIC-ROUTE CAVEAT (brands precedent): listPublic/
 * findPublicBySlug serve the @Public() /jobs routes. Enabled +
 * no tenant context throws TENANT_CONTEXT_REQUIRED (fail-closed)
 * instead of serving rows; with a cohort configured, no-context
 * stays on Prisma. Both asserted below.
 *
 * 'job-postings.reads' is NOT in the shipped registry yet — its
 * registry entry and env pass-throughs land in the integration
 * packet, which this batch must not touch. Every test therefore
 * passes an injected registry containing the key (enabled and
 * default-off alike); there is deliberately no
 * real-shipped-registry test, because until registration the flag
 * service treats the key as unknown (fail-to-Prisma in production,
 * throw in dev/test) and such a test would have to be deleted at
 * integration. Fakes only for Prisma/DatabaseService: these prove
 * flag selection, SQL/parameter shape and row shape logic — they
 * are NOT golden/equivalence proof against a real DB (DEC-22),
 * which must pass on staging before the flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

/** Raw tx.query row: joined dept/desig aliased, count(*)::text. */
const rawRow = {
  tenantId: TENANT_ID,
  id: 'post-1',
  slug: 'senior-qa',
  title: 'Senior QA',
  departmentId: 'dept-1',
  designationId: 'desig-1',
  location: 'Dhaka',
  employmentType: 'Full-time',
  salaryMin: 50000,
  salaryMax: 80000,
  salaryDisplay: '৳50k–80k',
  description: 'Test things.',
  requirements: '5y QA',
  responsibilities: null,
  benefits: ['Festival bonus', 'Lunch'],
  deadline: new Date('2027-01-31T00:00:00.000Z'),
  status: 'PUBLISHED',
  sortOrder: 2,
  createdById: 'user-1',
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
  deptId: 'dept-1',
  deptName: 'Engineering',
  deptSlug: 'engineering',
  desigId: 'desig-1',
  desigName: 'Senior Engineer',
  desigSlug: 'senior-engineer',
  applicationsCount: '3',
};

/** Exact Prisma public shape: scalars in model order, then includes. */
const expectedRow = {
  tenantId: TENANT_ID,
  id: 'post-1',
  slug: 'senior-qa',
  title: 'Senior QA',
  departmentId: 'dept-1',
  designationId: 'desig-1',
  location: 'Dhaka',
  employmentType: 'Full-time',
  salaryMin: 50000,
  salaryMax: 80000,
  salaryDisplay: '৳50k–80k',
  description: 'Test things.',
  requirements: '5y QA',
  responsibilities: null,
  benefits: ['Festival bonus', 'Lunch'],
  deadline: new Date('2027-01-31T00:00:00.000Z'),
  status: 'PUBLISHED',
  sortOrder: 2,
  createdById: 'user-1',
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
  department: { id: 'dept-1', name: 'Engineering', slug: 'engineering' },
  designation: {
    id: 'desig-1',
    name: 'Senior Engineer',
    slug: 'senior-engineer',
  },
};

const expectedAdminRow = {
  ...expectedRow,
  _count: { applications: 3 },
};

function makePrisma() {
  return {
    department: {
      findFirst: jest.fn().mockResolvedValue(null),
    },
    designation: {
      findFirst: jest.fn().mockResolvedValue({ id: 'desig-1' }),
    },
    jobPosting: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-row' }]),
      count: jest.fn().mockResolvedValue(41),
      findFirst: jest.fn().mockResolvedValue({
        id: 'prisma-row',
        slug: 'senior-qa',
        status: 'PUBLISHED',
        deadline: null,
      }),
      create: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      update: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
    },
  };
}

function makeFeatureFlags(canUse = true) {
  return { canUse: jest.fn().mockReturnValue(canUse) };
}

/**
 * Fake DatabaseService: records withTenant args, serves canned rows
 * per query call (shifted in order; last response repeats).
 */
function makeDatabase(responses: Record<string, unknown>[][] = [[rawRow]]) {
  const queue = [...responses];
  const query = jest.fn(async (_text: string, _params?: unknown[]) =>
    queue.length > 1 ? queue.shift()! : queue[0],
  );
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

/** Injected registry containing the key (not yet in the shipped one). */
const REGISTERED = {
  'job-postings.reads': {
    owner: 'drizzle-migration',
    description:
      'Job postings module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the job-postings Prisma read path at L3.',
  },
  // packet17-E: known but never enabled here — writes stay Prisma.
  'job-postings.writes': {
    owner: 'drizzle-migration',
    description: 'test registry entry (writes closure, off)',
    expiry: 'test',
  },
  // packet62-B: known but never enabled here — the create
  // Prisma leg's slug probe stays Prisma.
  'job-postings.unique-slug-probe': {
    owner: 'drizzle-migration',
    description: 'test registry entry (unique-slug-probe closure, off)',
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
    DRIZZLE_CLOSURES: 'job-postings.reads',
  });
}

function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
  featureFlags = makeFeatureFlags(),
): JobPostingsService {
  return new JobPostingsService(
    prisma as never,
    featureFlags as never,
    database as never,
    flags,
  );
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('row mapping (exact Prisma shape)', () => {
  it('mapJobPostingRow: shape, key order, relation includes, nulls preserved', () => {
    const mapped = mapJobPostingRow({ ...rawRow });
    expect(mapped).toEqual(expectedRow);
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'slug',
      'title',
      'departmentId',
      'designationId',
      'location',
      'employmentType',
      'salaryMin',
      'salaryMax',
      'salaryDisplay',
      'description',
      'requirements',
      'responsibilities',
      'benefits',
      'deadline',
      'status',
      'sortOrder',
      'createdById',
      'createdAt',
      'updatedAt',
      'department',
      'designation',
    ]);
    expect(Object.keys(mapped.department!)).toEqual(['id', 'name', 'slug']);
    expect(Object.keys(mapped.designation!)).toEqual(['id', 'name', 'slug']);
    expect(mapped.deadline).toBeInstanceOf(Date);
    expect(mapped.createdAt).toBeInstanceOf(Date);
  });

  it('mapJobPostingRow: NULL FK / RLS-invisible relation maps to null include, never leaks', () => {
    const mapped = mapJobPostingRow({
      ...rawRow,
      departmentId: null,
      designationId: null,
      deptId: null,
      deptName: null,
      deptSlug: null,
      desigId: null,
      desigName: null,
      desigSlug: null,
      benefits: null,
      deadline: null,
      salaryMin: null,
      salaryMax: null,
    });
    expect(mapped.department).toBeNull();
    expect(mapped.designation).toBeNull();
    expect(mapped.benefits).toBeNull();
    expect(mapped.deadline).toBeNull();
    expect(mapped.salaryMin).toBeNull();
  });

  it('escapeLikeContains: %, _ and backslash match literally', () => {
    expect(escapeLikeContains('dhaka')).toBe('%dhaka%');
    expect(escapeLikeContains('100%_x\\y')).toBe('%100\\%\\_x\\\\y%');
  });
});

describe('JobPostingsService closure-flag read selection', () => {
  it('default off: all four reads stay on Prisma with exact args, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, makeFlags({}));

    await expect(service.listPublic({ page: '2', perPage: '20' })).resolves.toEqual({
      data: [{ id: 'prisma-row' }],
      meta: { total: 41, page: 2, perPage: 20, totalPages: 3 },
    });
    expect(prisma.jobPosting.findMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ status: 'PUBLISHED' }),
      include: {
        department: { select: { id: true, name: true, slug: true } },
        designation: { select: { id: true, name: true, slug: true } },
      },
      skip: 20,
      take: 20,
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
    });

    await expect(service.findPublicBySlug('senior-qa')).resolves.toMatchObject({
      id: 'prisma-row',
    });
    expect(prisma.jobPosting.findFirst).toHaveBeenCalledWith({
      where: { slug: 'senior-qa' },
      include: {
        department: { select: { id: true, name: true, slug: true } },
        designation: { select: { id: true, name: true, slug: true } },
      },
    });

    await expect(service.listAdmin({ status: 'DRAFT' })).resolves.toEqual({
      data: [{ id: 'prisma-row' }],
      meta: { total: 41, page: 1, perPage: 20, totalPages: 3 },
    });
    expect(prisma.jobPosting.findMany).toHaveBeenLastCalledWith({
      where: { status: 'DRAFT' },
      include: {
        department: { select: { id: true, name: true, slug: true } },
        designation: { select: { id: true, name: true, slug: true } },
        _count: { select: { applications: true } },
      },
      skip: 0,
      take: 20,
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
    });

    await expect(service.findAdmin('post-1')).resolves.toMatchObject({
      id: 'prisma-row',
    });
    expect(prisma.jobPosting.findFirst).toHaveBeenLastCalledWith({
      where: { id: 'post-1' },
      include: {
        department: { select: { id: true, name: true, slug: true } },
        designation: { select: { id: true, name: true, slug: true } },
        _count: { select: { applications: true } },
      },
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags unwired / flags+database unwired: Prisma path (fail-to-Prisma)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    await expect(
      makeService(prisma, database).findPublicBySlug('senior-qa'),
    ).resolves.toMatchObject({ id: 'prisma-row' });
    await expect(
      makeService(prisma).findAdmin('post-1'),
    ).resolves.toMatchObject({ id: 'prisma-row' });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('master off: list entry and override alone never enable Drizzle', async () => {
    for (const env of [
      { DRIZZLE_CLOSURES: 'job-postings.reads' },
      { DRIZZLE_CLOSURE_JOB_POSTINGS_READS: 'true' },
    ]) {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase();
      const service = makeService(prisma, database, makeFlags(env));
      await expect(
        inTenant(() => service.findAdmin('post-1')),
      ).resolves.toMatchObject({ id: 'prisma-row' });
      expect(withTenant).not.toHaveBeenCalled();
    }
  });

  it('list enable: listPublic runs tenant-scoped pure SQL, exact data/meta, Prisma untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [rawRow],
      [{ total: '41' }],
    ]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() =>
      service.listPublic({ type: 'Contract', location: 'dha%ka', page: '2', perPage: '20' }),
    );

    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(2);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "JobPosting" jp');
    expect(sql).toContain('jp.tenant_id AS "tenantId"');
    expect(sql).toContain(`(jp.deadline AT TIME ZONE 'UTC') AS deadline`);
    expect(sql).toContain(`(jp."createdAt" AT TIME ZONE 'UTC')`);
    // Tenant predicate inside both relation join conditions.
    expect(sql).toContain('LEFT JOIN "Department" d');
    expect(sql).toContain('ON d.tenant_id = $1 AND d.id = jp."departmentId"');
    expect(sql).toContain('LEFT JOIN "Designation" des');
    expect(sql).toContain('ON des.tenant_id = $1 AND des.id = jp."designationId"');
    expect(sql).toContain('jp.tenant_id = $1');
    expect(sql).toContain(`jp.status = 'PUBLISHED'`);
    // Deadline visibility: NULL or future, instant as UTC wall time.
    expect(sql).toContain(
      `(jp.deadline IS NULL OR jp.deadline > ($2::timestamptz AT TIME ZONE 'UTC'))`,
    );
    expect(sql).toContain('jp."employmentType" = $3');
    expect(sql).toContain(`jp.location ILIKE $4 ESCAPE '\\'`);
    expect(sql).toContain(
      'ORDER BY jp."sortOrder" ASC, jp."createdAt" DESC, jp.id DESC',
    );
    expect(sql).toContain('LIMIT $5 OFFSET $6');
    expect(params).toEqual([
      TENANT_ID,
      expect.any(String),
      'Contract',
      '%dha\\%ka%',
      20,
      20,
    ]);
    // The deadline instant is an ISO timestamptz string, never a
    // session-TZ-dependent bare timestamp.
    expect(params[1]).toMatch(/Z$/);

    const [countSql, countParams] = query.mock.calls[1];
    expect(countSql).toContain('SELECT count(*)::text AS total FROM "JobPosting" jp');
    expect(countSql).toContain('jp.tenant_id = $1');
    expect(countParams).toEqual(params.slice(0, 4));

    expect(result).toEqual({
      data: [expectedRow],
      meta: { total: 41, page: 2, perPage: 20, totalPages: 3 },
    });
    expect(prisma.jobPosting.findMany).not.toHaveBeenCalled();
    expect(prisma.jobPosting.count).not.toHaveBeenCalled();
  });

  it('list enable: listPublic department slug resolves tenant-scoped, then filters by id', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([
      [{ id: 'dept-1' }],
      [rawRow],
      [{ total: '1' }],
    ]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() =>
      service.listPublic({ department: 'engineering' }),
    );

    expect(query).toHaveBeenCalledTimes(3);
    const [deptSql, deptParams] = query.mock.calls[0];
    expect(deptSql).toContain('FROM "Department" d');
    expect(deptSql).toContain(
      'WHERE d.tenant_id = $1 AND (d.id = $2 OR d.slug = $2)',
    );
    expect(deptParams).toEqual([TENANT_ID, 'engineering']);
    const [sql, params] = query.mock.calls[1];
    expect(sql).toContain('jp."departmentId" = $3');
    expect(params).toEqual([TENANT_ID, expect.any(String), 'dept-1', 20, 0]);
    expect(result).toEqual({
      data: [expectedRow],
      meta: { total: 1, page: 1, perPage: 20, totalPages: 1 },
    });
    expect(prisma.department.findFirst).not.toHaveBeenCalled();
  });

  it('list enable: listPublic unknown department is an empty page (totalPages 0), never unfiltered', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[]]);
    const service = makeService(prisma, database, listEnabledFlags());

    await expect(
      inTenant(() => service.listPublic({ department: 'nope', page: '3' })),
    ).resolves.toEqual({
      data: [],
      meta: { total: 0, page: 3, perPage: 20, totalPages: 0 },
    });
    // Only the department resolution ran — no posting query.
    expect(query).toHaveBeenCalledTimes(1);
    expect(prisma.jobPosting.findMany).not.toHaveBeenCalled();
  });

  it('override true (no list entry): findPublicBySlug returns the mapped row, Prisma untouched', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[rawRow]]);
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURE_JOB_POSTINGS_READS: 'true',
      }),
    );

    const result = await inTenant(() => service.findPublicBySlug('senior-qa'));

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE jp.tenant_id = $1 AND jp.slug = $2 LIMIT 1');
    expect(sql).toContain('ON d.tenant_id = $1 AND d.id = jp."departmentId"');
    expect(sql).toContain('ON des.tenant_id = $1 AND des.id = jp."designationId"');
    expect(params).toEqual([TENANT_ID, 'senior-qa']);
    expect(result).toEqual(expectedRow);
    expect(prisma.jobPosting.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: findPublicBySlug DRAFT / expired / missing all throw the identical 404', async () => {
    const prisma = makePrisma();
    for (const rows of [
      [{ ...rawRow, status: 'DRAFT' }],
      [{ ...rawRow, deadline: new Date(Date.now() - 1000) }],
      [],
    ]) {
      const { database } = makeDatabase([rows]);
      const service = makeService(prisma, database, listEnabledFlags());
      await expect(
        inTenant(() => service.findPublicBySlug('senior-qa')),
      ).rejects.toThrow(NotFoundException);
      await expect(
        inTenant(() => service.findPublicBySlug('senior-qa')),
      ).rejects.toThrow('Job posting not found');
    }
    expect(prisma.jobPosting.findFirst).not.toHaveBeenCalled();
  });

  it('list enable: listAdmin paginates in one tx with _count.applications, exact data/meta', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [rawRow],
      [{ total: '41' }],
    ]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() =>
      service.listAdmin({ status: 'PUBLISHED', page: '2', perPage: '20' }),
    );

    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(2);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('SELECT count(*)::text FROM "JobApplication" ja');
    expect(sql).toContain('ja.tenant_id = $1 AND ja."jobPostingId" = jp.id');
    expect(sql).toContain('ON d.tenant_id = $1 AND d.id = jp."departmentId"');
    expect(sql).toContain('ON des.tenant_id = $1 AND des.id = jp."designationId"');
    expect(sql).toContain('WHERE jp.tenant_id = $1 AND jp.status = $2');
    expect(sql).toContain(
      'ORDER BY jp."sortOrder" ASC, jp."createdAt" DESC, jp.id DESC',
    );
    expect(sql).toContain('LIMIT $3 OFFSET $4');
    expect(params).toEqual([TENANT_ID, 'PUBLISHED', 20, 20]);

    const [countSql, countParams] = query.mock.calls[1];
    expect(countSql).toContain('WHERE jp.tenant_id = $1 AND jp.status = $2');
    expect(countParams).toEqual([TENANT_ID, 'PUBLISHED']);

    expect(result).toEqual({
      data: [expectedAdminRow],
      meta: { total: 41, page: 2, perPage: 20, totalPages: 3 },
    });
    expect(typeof result.data[0]._count.applications).toBe('number');
    expect(Object.keys(result.data[0])).toEqual([
      ...Object.keys(expectedRow),
      '_count',
    ]);
    expect(prisma.jobPosting.findMany).not.toHaveBeenCalled();
  });

  it('list enable: listAdmin without status has no status predicate; perPage clamp identical (500 -> 100)', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[], [{ total: '0' }]]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() => service.listAdmin({ perPage: '500' }));

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE jp.tenant_id = $1');
    expect(sql).not.toContain('jp.status =');
    expect(params).toEqual([TENANT_ID, 100, 0]);
    expect(result.meta).toEqual({
      total: 0,
      page: 1,
      perPage: 100,
      totalPages: 0,
    });
  });

  it('list enable: findAdmin returns admin row; missing row throws the identical 404', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[rawRow]]);
    const service = makeService(prisma, database, listEnabledFlags());

    await expect(inTenant(() => service.findAdmin('post-1'))).resolves.toEqual(
      expectedAdminRow,
    );
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE jp.tenant_id = $1 AND jp.id = $2 LIMIT 1');
    expect(sql).toContain('ja.tenant_id = $1 AND ja."jobPostingId" = jp.id');
    expect(params).toEqual([TENANT_ID, 'post-1']);

    const missing = makeDatabase([[]]);
    const missingService = makeService(
      prisma,
      missing.database,
      listEnabledFlags(),
    );
    await expect(
      inTenant(() => missingService.findAdmin('nope')),
    ).rejects.toThrow('Job posting not found');
    expect(prisma.jobPosting.findFirst).not.toHaveBeenCalled();
  });

  it('override false beats list entry: Prisma path (rollback lever)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'job-postings.reads',
        DRIZZLE_CLOSURE_JOB_POSTINGS_READS: 'false',
      }),
    );
    await expect(inTenant(() => service.findAdmin('post-1'))).resolves.toMatchObject({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort match: listed tenant reads via Drizzle; mismatch/no-context stays Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([[rawRow]]);
    const matched = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'job-postings.reads',
        DRIZZLE_CLOSURE_JOB_POSTINGS_READS_TENANTS: `${OTHER_TENANT_ID},${TENANT_ID}`,
      }),
    );
    await expect(inTenant(() => matched.findAdmin('post-1'))).resolves.toEqual(
      expectedAdminRow,
    );
    expect(withTenant).toHaveBeenCalledTimes(1);

    const mismatched = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'job-postings.reads',
        DRIZZLE_CLOSURE_JOB_POSTINGS_READS_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await expect(
      inTenant(() => mismatched.findAdmin('post-1')),
    ).resolves.toMatchObject({ id: 'prisma-row' });

    // Cohort configured + public route without tenant context:
    // membership unproven, stays on Prisma (no throw).
    const noContext = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'job-postings.reads',
        DRIZZLE_CLOSURE_JOB_POSTINGS_READS_TENANTS: TENANT_ID,
      }),
    );
    await expect(noContext.findPublicBySlug('senior-qa')).resolves.toMatchObject({
      id: 'prisma-row',
    });
    expect(withTenant).toHaveBeenCalledTimes(1);
  });

  it('enabled but DatabaseService not wired: throws on every read, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma, undefined, listEnabledFlags());
    await expect(inTenant(() => service.listPublic({}))).rejects.toThrow(
      /not wired into JobPostingsModule/,
    );
    await expect(
      inTenant(() => service.findPublicBySlug('senior-qa')),
    ).rejects.toThrow(/not wired into JobPostingsModule/);
    await expect(inTenant(() => service.listAdmin({}))).rejects.toThrow(
      /not wired into JobPostingsModule/,
    );
    await expect(inTenant(() => service.findAdmin('post-1'))).rejects.toThrow(
      /not wired into JobPostingsModule/,
    );
    expect(prisma.jobPosting.findMany).not.toHaveBeenCalled();
    expect(prisma.jobPosting.findFirst).not.toHaveBeenCalled();
  });

  it('enabled without tenant context: PUBLIC routes fail closed before any query (brands caveat)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, listEnabledFlags());

    for (const call of [
      () => service.listPublic({}),
      () => service.findPublicBySlug('senior-qa'),
      () => service.listAdmin({}),
      () => service.findAdmin('post-1'),
    ]) {
      const err = await call().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as ForbiddenException).getResponse()).toMatchObject({
        code: 'TENANT_CONTEXT_REQUIRED',
        message: 'Tenant context is required',
      });
    }
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.jobPosting.findMany).not.toHaveBeenCalled();
    expect(prisma.jobPosting.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom) };
    const service = makeService(prisma, database, listEnabledFlags());

    await expect(inTenant(() => service.listPublic({}))).rejects.toBe(boom);
    await expect(
      inTenant(() => service.findPublicBySlug('senior-qa')),
    ).rejects.toBe(boom);
    await expect(inTenant(() => service.listAdmin({}))).rejects.toBe(boom);
    await expect(inTenant(() => service.findAdmin('post-1'))).rejects.toBe(boom);
    expect(prisma.jobPosting.findMany).not.toHaveBeenCalled();
    expect(prisma.jobPosting.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: careers feature gate still refuses admin reads before any Drizzle query', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      listEnabledFlags(),
      makeFeatureFlags(false),
    );
    await expect(inTenant(() => service.listAdmin({}))).rejects.toThrow(
      'not included in your plan',
    );
    await expect(inTenant(() => service.findAdmin('post-1'))).rejects.toThrow(
      'not included in your plan',
    );
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.jobPosting.findMany).not.toHaveBeenCalled();
  });

  it('enabled: create/update writes stay on Prisma (never flip)', async () => {
    const prisma = makePrisma();
    prisma.jobPosting.findFirst.mockResolvedValue(null);
    const { database, withTenant } = makeDatabase([[rawRow]]);
    const service = makeService(prisma, database, listEnabledFlags());

    await inTenant(() =>
      service.create(
        {
          title: 'Senior QA Engineer',
          location: 'Dhaka',
          description: 'Test things.',
        } as never,
        'user-1',
      ),
    );
    expect(prisma.jobPosting.create).toHaveBeenCalledTimes(1);
    expect(prisma.jobPosting.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          slug: 'senior-qa-engineer',
          status: 'DRAFT',
          createdById: 'user-1',
        }),
      }),
    );

    prisma.jobPosting.findFirst.mockResolvedValue({
      id: 'post-1',
      salaryMin: null,
      salaryMax: null,
    });
    await inTenant(() =>
      service.update('post-1', { status: 'PUBLISHED' } as never),
    );
    expect(prisma.jobPosting.update).toHaveBeenCalledTimes(1);

    expect(withTenant).not.toHaveBeenCalled();
  });

  describe('module wiring', () => {
    const savedEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...savedEnv };
    });

    function globalStubsModule(
      prisma: ReturnType<typeof makePrisma>,
      featureFlags: ReturnType<typeof makeFeatureFlags>,
    ) {
      // PrismaModule + FeatureFlagsModule are @Global in the real
      // app; mirror that here.
      @Global()
      @Module({
        providers: [
          { provide: PrismaService, useValue: prisma },
          { provide: FeatureFlagsService, useValue: featureFlags },
        ],
        exports: [PrismaService, FeatureFlagsService],
      })
      class GlobalStubsModule {}
      return GlobalStubsModule;
    }

    it('flag-off boot needs no DB URL and reads via Prisma', async () => {
      delete process.env.DATABASE_URL;
      delete process.env.TENANT_DATABASE_URL;
      delete process.env.DRIZZLE_DATABASE_ENABLED;
      delete process.env.DRIZZLE_CLOSURES;
      delete process.env.DRIZZLE_CLOSURE_JOB_POSTINGS_READS;
      const prisma = makePrisma();
      // Flags overridden with the injected registry:
      // 'job-postings.reads' is not in the shipped registry until
      // the integration packet, so the real provider would
      // (correctly) throw on the unknown key in test env.
      // Everything else is the real module wiring.
      const moduleRef = await Test.createTestingModule({
        imports: [
          globalStubsModule(prisma, makeFeatureFlags()),
          JobPostingsModule,
        ],
      })
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(makeFlags({}))
        .compile();
      try {
        const service = moduleRef.get(JobPostingsService);
        await expect(service.findPublicBySlug('senior-qa')).resolves.toMatchObject({
          id: 'prisma-row',
        });
        expect(prisma.jobPosting.findFirst).toHaveBeenCalledTimes(1);
      } finally {
        await moduleRef.close();
      }
    });

    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase([[rawRow]]);
      const moduleRef = await Test.createTestingModule({
        imports: [
          globalStubsModule(prisma, makeFeatureFlags()),
          JobPostingsModule,
        ],
      })
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const service = moduleRef.get(JobPostingsService);
        await expect(
          inTenant(() => service.findAdmin('post-1')),
        ).resolves.toEqual(expectedAdminRow);
        expect(withTenant).toHaveBeenCalledTimes(1);
        expect(prisma.jobPosting.findFirst).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
