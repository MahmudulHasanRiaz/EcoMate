import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { JobApplicationsService } from '../job-applications.service';

/**
 * Dual-path write tests (packet18c, 'job-applications.writes').
 * Storage upload/delete pinned outside the tx, Prisma order.
 * PII synthetic. Golden: packet18c (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'job-applications.reads': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'job-applications.writes': { owner: 'drizzle-migration', description: 't', expiry: 't' },
};
const appRow = {
  tenantId: TENANT_ID, id: 'app-1', jobPostingId: 'job-1',
  fullName: 'Test Person', email: 't@example.com', phone: '01700000000',
  coverLetter: null, cvUrl: 'private-local/cv/app-1.pdf',
  cvOriginalName: 'cv.pdf', cvDeletedAt: null, cvDeletedById: null,
  portfolioUrl: null, status: 'NEW', internalNote: null,
  reviewedById: null, reviewedAt: null,
  createdAt: new Date('2026-12-01T10:00:00Z'),
  updatedAt: new Date('2026-12-01T10:00:00Z'),
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv, registry: REGISTRY as never,
    auditLog: () => {}, warnLog: () => {},
  });
}
const enabled = () => makeFlags({
  DRIZZLE_DATABASE_ENABLED: 'true',
  DRIZZLE_CLOSURES: 'job-applications.writes',
});
type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params }); return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
    options.push(opts);
    return (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}
function makeDeps() {
  const prisma = {
    jobPosting: {
      findFirst: jest.fn().mockResolvedValue(
        { id: 'job-1', status: 'PUBLISHED', deadline: null }),
    },
    jobApplication: {
      findFirst: jest.fn().mockResolvedValue(appRow),
      create: jest.fn().mockResolvedValue({ id: 'app-1' }),
      update: jest.fn().mockResolvedValue(appRow),
    },
  };
  const storage = {
    storeBackupStream: jest.fn().mockResolvedValue(undefined),
    deleteBackup: jest.fn().mockResolvedValue(undefined),
    readBackupStream: jest.fn(),
  };
  return { prisma, storage };
}
const featureFlags = { canUse: () => true };
function makeService(
  deps: ReturnType<typeof makeDeps>, database: unknown,
  flags: ClosureFlagsService,
) {
  return new JobApplicationsService(
    deps.prisma as never, deps.storage as never, featureFlags as never,
    database as never, flags,
  );
}
const inTenant = <T,>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
const dto = {
  fullName: ' Test Person ', email: ' T@Example.com ',
  phone: ' 01700000000 ',
} as never;
// Minimal PDF magic so validateCvBuffer passes.
const cv = {
  buffer: Buffer.from('%PDF-1.4 test'),
  originalname: 'cv.pdf',
};
const happy: Handler = (text) =>
  text.includes('SELECT p.id, p.title')
    ? [{ id: 'job-1', title: 'Packer', slug: 'packer' }]
    : text.includes('FROM "JobPosting" AS p')
      ? [{ id: 'job-1', status: 'PUBLISHED', deadline: null }]
      : text.startsWith('SELECT a.status')
        ? [{ status: 'NEW', reviewedById: null }]
        : text.startsWith('SELECT a."cvUrl"')
          ? [{ cvUrl: 'private-local/cv/app-1.pdf' }]
          : [appRow];

describe('job-applications.writes closure', () => {
  it('default off: apply/update/deleteCv stay Prisma, db untouched', async () => {
    const deps = makeDeps();
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(deps, database, makeFlags({}));
    await inTenant(async () => {
      await svc.apply('packer', dto, cv);
      await svc.update('app-1', { status: 'SHORTLISTED' }, 'hr-1');
      await svc.deleteCv('app-1', 'hr-1');
    });
    expect(deps.prisma.jobApplication.create).toHaveBeenCalledTimes(1);
    expect(deps.prisma.jobApplication.update).toHaveBeenCalledTimes(2);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled apply: posting leg -> upload outside tx -> INSERT AS a', async () => {
    const deps = makeDeps();
    const order: string[] = [];
    deps.storage.storeBackupStream.mockImplementation(async () => {
      order.push('upload');
    });
    const { database, calls, options } = makeDatabase((text, params) => {
      if (text.startsWith('INSERT')) order.push('insert');
      return text.startsWith('INSERT') ? [{ id: 'app-9' }] : happy(text, params);
    });
    const svc = makeService(deps, database, enabled());
    await expect(inTenant(() => svc.apply('packer', dto, cv)))
      .resolves.toMatchObject({ id: 'app-9' });
    expect(order).toEqual(['upload', 'insert']);
    const insert = calls.find((c) => c.text.startsWith('INSERT'));
    expect(insert?.text).toContain('INSERT INTO "JobApplication" AS a');
    expect(insert?.params?.[0]).toBe(TENANT_ID);
    expect(insert?.params).toContain('t@example.com');
    expect(options).toContainEqual({ accessMode: 'read-only', operationClass: 'read' });
    expect(options).toContainEqual({ accessMode: 'read-write', operationClass: 'write' });
    expect(deps.prisma.jobApplication.create).not.toHaveBeenCalled();
  });

  it('enabled apply insert failure deletes stored CV (Prisma cleanup parity)', async () => {
    const deps = makeDeps();
    const { database } = makeDatabase((text, params) => {
      if (text.startsWith('INSERT'))
        throw Object.assign(new Error('x'), { code: '23503' });
      return happy(text, params);
    });
    const svc = makeService(deps, database, enabled());
    await expect(inTenant(() => svc.apply('packer', dto, cv)))
      .rejects.toMatchObject({ code: 'P2003' });
    expect(deps.storage.deleteBackup).toHaveBeenCalledTimes(1);
  });

  it('enabled update: transition guard + UPDATE + posting include', async () => {
    const deps = makeDeps();
    const { database, calls } = makeDatabase(happy);
    const svc = makeService(deps, database, enabled());
    const out = await inTenant(() =>
      svc.update('app-1', { status: 'SHORTLISTED' }, 'hr-1'));
    expect(out.jobPosting).toEqual(
      { id: 'job-1', title: 'Packer', slug: 'packer' });
    const upd = calls.find((c) => c.text.startsWith('UPDATE'));
    expect(upd?.params).toEqual([TENANT_ID, 'app-1', 'hr-1', 'SHORTLISTED']);
    await expect(inTenant(() => svc.update('app-1', { status: 'HIRED' })))
      .rejects.toBeInstanceOf(BadRequestException);
    const missing = makeDatabase(() => []);
    const svc2 = makeService(deps, missing.database, enabled());
    await expect(inTenant(() => svc2.update('nope', {})))
      .rejects.toBeInstanceOf(NotFoundException);
  });

  it('enabled deleteCv: state leg -> storage delete -> clear UPDATE', async () => {
    const deps = makeDeps();
    const order: string[] = [];
    deps.storage.deleteBackup.mockImplementation(async () => {
      order.push('delete-file');
    });
    const { database, calls } = makeDatabase((text, params) => {
      if (text.startsWith('UPDATE')) order.push('clear');
      return happy(text, params);
    });
    const svc = makeService(deps, database, enabled());
    await inTenant(() => svc.deleteCv('app-1', 'hr-1'));
    expect(order).toEqual(['delete-file', 'clear']);
    const upd = calls.find((c) => c.text.startsWith('UPDATE'));
    expect(upd?.text).toContain('"cvUrl" = NULL');
    expect(upd?.params).toEqual([TENANT_ID, 'app-1', 'hr-1']);
    const noCv = makeDatabase(() => [{ cvUrl: null }]);
    const svc2 = makeService(deps, noCv.database, enabled());
    await expect(inTenant(() => svc2.deleteCv('app-1')))
      .rejects.toThrow('This application has no CV to delete');
  });
});
