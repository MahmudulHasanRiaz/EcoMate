import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { JobPostingsService } from '../job-postings.service';
/** packet17-E 'job-postings.writes': fakes only; golden = real-DB proof. */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
function makeFlags(key: string, on: boolean): ClosureFlagsService {
  return new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: key }
      : {}) as NodeJS.ProcessEnv,
    registry: {
      [key]: {
        owner: 'drizzle-migration',
        description: 'test',
        expiry: 'test',
      },
      // Packet59-B: create/update Prisma legs consult this
      // gate key too; registered here OFF (env lists only
      // `key`) so the writes paths under test are unchanged.
      'job-postings.department-designation-existence': {
        owner: 'drizzle-migration',
        description: 'test',
        expiry: 'test',
      },
      // Packet62-B: create Prisma leg consults this probe
      // key too; registered here OFF (env lists only
      // `key`) so the writes paths under test are unchanged.
      'job-postings.unique-slug-probe': {
        owner: 'drizzle-migration',
        description: 'test',
        expiry: 'test',
      },
    },
    auditLog: () => {},
    warnLog: () => {},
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
      _t: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      opts?: unknown,
    ) => {
      options.push(opts);
      return fn({ query });
    },
  );
  return { database: { withTenant }, withTenant, calls, options };
}
function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}
const WRITE_OPTS = { accessMode: 'read-write', operationClass: 'write' };

const row = {
  tenantId: TENANT_ID,
  id: 'job-1',
  slug: 'developer',
  title: 'Developer',
  departmentId: 'dept-1',
  designationId: null,
  location: 'Dhaka',
  employmentType: 'Full-time',
  salaryMin: 50000,
  salaryMax: 80000,
  salaryDisplay: null,
  description: 'd',
  requirements: null,
  responsibilities: null,
  benefits: ['bonus'],
  deadline: null,
  status: 'DRAFT',
  sortOrder: 0,
  createdById: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  deptId: 'dept-1',
  deptName: 'IT',
  deptSlug: 'it',
  desigId: null,
  desigName: null,
  desigSlug: null,
};
const happy: Handler = (text) => {
  if (text.includes('jp.slug = $2')) return [];
  if (text.startsWith('SELECT d.id') || text.startsWith('SELECT des.id'))
    return [{ id: 'dept-1' }];
  if (text.startsWith('INSERT') || text.startsWith('UPDATE'))
    return [{ id: 'job-1' }];
  return [row];
};
function makePrisma() {
  return {
    jobPosting: {
      create: jest.fn().mockResolvedValue(row),
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue(row),
    },
    department: { findFirst: jest.fn().mockResolvedValue({ id: 'dept-1' }) },
    designation: { findFirst: jest.fn().mockResolvedValue(null) },
  };
}
const featureFlags = { canUse: jest.fn().mockReturnValue(true) };
describe('job-postings.writes', () => {
  it('default off: Prisma, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happy);
    const svc = new JobPostingsService(
      prisma as never,
      featureFlags as never,
      database as never,
      makeFlags('job-postings.writes', false),
    );
    await inTenant(() =>
      svc.create({
        title: 'Developer',
        location: 'Dhaka',
        description: 'd',
        departmentId: 'dept-1',
      }),
    );
    expect(prisma.jobPosting.create).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });
  it('enabled: create folds dept check + slug probe + include; update folds existence', async () => {
    const { database, calls, options } = makeDatabase(happy);
    const svc = new JobPostingsService(
      makePrisma() as never,
      featureFlags as never,
      database as never,
      makeFlags('job-postings.writes', true),
    );
    const created = await inTenant(() =>
      svc.create({
        title: 'Developer',
        location: 'Dhaka',
        description: 'd',
        departmentId: 'dept-1',
        benefits: ['bonus'],
      }),
    );
    expect(created.department).toEqual({
      id: 'dept-1',
      name: 'IT',
      slug: 'it',
    });
    expect(created.designation).toBeNull();
    const insert = calls.find((c) =>
      c.text.includes('INSERT INTO "JobPosting" AS jp'),
    )!;
    expect(insert.params?.[0]).toBe(TENANT_ID);
    expect(insert.params).toContain('developer');
    expect(insert.params).toContain(JSON.stringify(['bonus']));
    const updated = await inTenant(() =>
      svc.update('job-1', { title: 'Senior Developer' }),
    );
    expect(updated.slug).toBe('developer');
    expect(options).toEqual(Array(2).fill(WRITE_OPTS));
  });
  it('unknown department 404; salary order 400; missing update 404; FK race P2003', async () => {
    const noDept = makeDatabase((t) =>
      t.startsWith('SELECT d.id') ? [] : [row],
    );
    const svc = new JobPostingsService(
      makePrisma() as never,
      featureFlags as never,
      noDept.database as never,
      makeFlags('job-postings.writes', true),
    );
    await expect(
      inTenant(() =>
        svc.create({
          title: 'Dev',
          location: 'Dhaka',
          description: 'd',
          departmentId: 'nope',
        }),
      ),
    ).rejects.toThrow('Department not found');
    const { database } = makeDatabase(happy);
    const svc2 = new JobPostingsService(
      makePrisma() as never,
      featureFlags as never,
      database as never,
      makeFlags('job-postings.writes', true),
    );
    await expect(
      inTenant(() =>
        svc2.create({
          title: 'Dev',
          location: 'Dhaka',
          description: 'd',
          salaryMin: 90000,
          salaryMax: 1000,
        }),
      ),
    ).rejects.toThrow('salaryMax must not be less than salaryMin');
    const missing = makeDatabase(() => []);
    const svc3 = new JobPostingsService(
      makePrisma() as never,
      featureFlags as never,
      missing.database as never,
      makeFlags('job-postings.writes', true),
    );
    await expect(
      inTenant(() => svc3.update('nope', { title: 'x' })),
    ).rejects.toThrow('Job posting not found');
    const fkRace = makeDatabase((t) => {
      if (t.startsWith('INSERT'))
        throw Object.assign(new Error('fk'), { code: '23503' });
      return happy(t);
    });
    const svc4 = new JobPostingsService(
      makePrisma() as never,
      featureFlags as never,
      fkRace.database as never,
      makeFlags('job-postings.writes', true),
    );
    await expect(
      inTenant(() =>
        svc4.create({ title: 'Dev', location: 'Dhaka', description: 'd' }),
      ),
    ).rejects.toMatchObject({ code: 'P2003' });
  });
});
