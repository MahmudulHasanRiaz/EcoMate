import { NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { JobApplicationsService } from '../job-applications.service';
import { mapJobApplicationRow } from '../job-applications-drizzle.repository';

/**
 * Dual-path read tests (packet13-D, tags pattern).
 * 'job-applications.reads' is NOT in the shipped registry yet
 * (integration packet); tests inject a registry containing it.
 * Fakes prove flag selection, SQL/params and shape — NOT golden
 * proof (packet13d golden spec covers real-DB equivalence).
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';

const rawRow = {
  tenantId: TENANT_ID,
  id: 'app-1',
  jobPostingId: 'job-1',
  fullName: 'Ayesha Rahman',
  email: 'ayesha@example.com',
  phone: '01700000000',
  coverLetter: null,
  cvUrl: 'private-local/cv/app-1.pdf',
  cvOriginalName: 'cv.pdf',
  cvDeletedAt: null,
  cvDeletedById: null,
  portfolioUrl: null,
  status: 'NEW',
  internalNote: null,
  reviewedById: null,
  reviewedAt: null,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T10:00:00.000Z'),
  posting__id: 'job-1',
  posting__title: 'Packer',
  posting__slug: 'packer',
  posting__location: 'Dhaka',
  posting__employmentType: 'Full-time',
};

const REGISTERED = {
  'job-applications.reads': {
    owner: 'drizzle-migration',
    description: 'Job-applications read closures served by Drizzle.',
    expiry: 'Remove with the Prisma read path at L3.',
  },
  // packet18c: writes closure exists; stays disabled in these
  // reads tests, so write methods remain on Prisma here.
  'job-applications.writes': {
    owner: 'drizzle-migration',
    description: 'job-applications module writes closures served by Drizzle.',
    expiry: 'Remove with the Prisma write path at L3.',
  },
};

function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'job-applications.reads',
  });

function makePrisma() {
  return {
    jobApplication: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-row' }]),
      count: jest.fn().mockResolvedValue(1),
      findFirst: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      create: jest.fn(),
      update: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
    },
    jobPosting: { findFirst: jest.fn() },
  };
}

function makeDatabase(rowSets: Record<string, unknown>[][]) {
  const queue = [...rowSets];
  const query = jest.fn(async () => queue.shift() ?? []);
  const withTenant = jest.fn(
    async (_t: string, fn: (tx: { query: typeof query }) => Promise<unknown>) =>
      fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

const featureFlags = { canUse: () => true };
const storage = {
  storeBackupStream: jest.fn(),
  deleteBackup: jest.fn(),
  readBackupStream: jest.fn(),
};

function makeService(prisma: any, database: any, flags?: any) {
  return new JobApplicationsService(
    prisma,
    storage as never,
    featureFlags as never,
    database,
    flags,
  );
}
const inTenant = <T,>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('mapJobApplicationRow', () => {
  it('exact Prisma scalar shape/key order, no widening', () => {
    const mapped = mapJobApplicationRow({ ...rawRow });
    expect(Object.keys(mapped)).toEqual([
      'tenantId', 'id', 'jobPostingId', 'fullName', 'email', 'phone',
      'coverLetter', 'cvUrl', 'cvOriginalName', 'cvDeletedAt',
      'cvDeletedById', 'portfolioUrl', 'status', 'internalNote',
      'reviewedById', 'reviewedAt', 'createdAt', 'updatedAt',
    ]);
    expect(mapped.createdAt).toBeInstanceOf(Date);
  });
});

describe('JobApplicationsService closure-flag selection', () => {
  it('default off: listAdmin/findAdmin stay Prisma exact, DB untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([]);
    const service = makeService(prisma, database, makeFlags({}));
    await inTenant(async () => {
      await expect(service.listAdmin({ status: 'NEW' })).resolves.toEqual({
        data: [{ id: 'prisma-row' }],
        meta: { total: 1, page: 1, perPage: 20, totalPages: 1 },
      });
      await expect(service.findAdmin('app-1')).resolves.toEqual({
        id: 'prisma-row',
      });
    });
    expect(prisma.jobApplication.findMany).toHaveBeenCalledWith({
      where: { status: 'NEW' },
      include: { jobPosting: { select: { id: true, title: true, slug: true } } },
      skip: 0,
      take: 20,
      orderBy: { createdAt: 'desc' },
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags unwired: fail-to-Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([]);
    const service = makeService(prisma, database, undefined);
    await inTenant(() => service.findAdmin('app-1'));
    expect(prisma.jobApplication.findFirst).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: listAdmin SQL tenant-scoped, exact shape/meta', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [rawRow],
      [{ total: '1' }],
    ]);
    const service = makeService(prisma, database, enabled());
    const got = await inTenant(() =>
      service.listAdmin({ jobId: 'job-1', status: 'NEW', page: '2', perPage: '10' }),
    );
    expect(got.meta).toEqual({ total: 1, page: 2, perPage: 10, totalPages: 1 });
    expect(got.data[0].jobPosting).toEqual({
      id: 'job-1', title: 'Packer', slug: 'packer',
    });
    expect(Object.keys(got.data[0])).not.toContain('posting__location');
    expect(withTenant).toHaveBeenCalledWith(
      TENANT_ID,
      expect.any(Function),
      { accessMode: 'read-only', operationClass: 'read' },
    );
    const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain('a.tenant_id = $1');
    expect(sql).toContain('p.tenant_id = $1');
    expect(params).toEqual([TENANT_ID, 'job-1', 'NEW', 10, 10]);
    expect(prisma.jobApplication.findMany).not.toHaveBeenCalled();
  });

  it('enabled: findAdmin detail shape; missing -> identical 404', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([[rawRow], []]);
    const service = makeService(prisma, database, enabled());
    const got = await inTenant(() => service.findAdmin('app-1'));
    expect(got.jobPosting).toEqual({
      id: 'job-1', title: 'Packer', slug: 'packer',
      location: 'Dhaka', employmentType: 'Full-time',
    });
    await expect(inTenant(() => service.findAdmin('nope'))).rejects.toThrow(
      new NotFoundException('Application not found'),
    );
  });

  it('enabled: downloadCv metadata select pinned, storage still used', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([
      [{ cvUrl: 'private-local/cv/app-1.pdf', cvOriginalName: 'cv.pdf' }],
    ]);
    const { Readable } = await import('stream');
    storage.readBackupStream.mockResolvedValue(Readable.from([Buffer.from('x')]));
    const service = makeService(prisma, database, enabled());
    const got = await inTenant(() => service.downloadCv('app-1'));
    expect(got.buffer.toString()).toBe('x');
    const [sql] = query.mock.calls[0] as unknown as [string];
    expect(sql).toContain('SELECT "cvUrl", "cvOriginalName"');
    expect(sql).not.toContain('fullName');
    expect(prisma.jobApplication.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: update stays Prisma pinned incl. internal load', async () => {
    const prisma = makePrisma();
    prisma.jobApplication.findFirst.mockResolvedValue({
      id: 'app-1', status: 'NEW', reviewedById: null,
    });
    const { database, withTenant } = makeDatabase([]);
    const service = makeService(prisma, database, enabled());
    await inTenant(() => service.update('app-1', { status: 'SHORTLISTED' } as never, 'rev-1'));
    expect(prisma.jobApplication.findFirst).toHaveBeenCalledWith({
      where: { id: 'app-1' },
    });
    expect(prisma.jobApplication.update).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService unwired: throws, no silent fallback', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma, undefined, enabled());
    await expect(inTenant(() => service.listAdmin({}))).rejects.toThrow(
      /not wired into JobApplicationsModule/,
    );
    expect(prisma.jobApplication.findMany).not.toHaveBeenCalled();
  });
});
