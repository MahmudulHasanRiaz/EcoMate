import { ClosureFlagsService } from '../database/flags';
import { runWithTenant } from '../tenancy/tenant-context';
import { BackupService } from './backup.service';
import { TenantBackupService } from '../tenant-backup/tenant-backup.service';
import { mapBackupJobRow } from './backup-drizzle.repository';

/**
 * Dual-path read tests (packet15-H, 'backup.reads'). Real
 * ClosureFlagsService + shipped registry; fakes only for
 * Prisma/DatabaseService/queues. NOT golden proof (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';

const rawRow = {
  tenantId: TENANT_ID,
  id: 'backup-1',
  type: 'manual',
  scope: 'db_files',
  status: 'completed',
  fileKey: 'backups/backup-1/archive.zip',
  fileSize: '9007199254740993',
  checksum: 'abc',
  dbDumpSize: '1024',
  filesSize: null,
  locked: false,
  errorMessage: null,
  progress: 100,
  stage: null,
  manifest: { format: 'v1' },
  createdBy: 'user-1',
  expiresAt: null,
  startedAt: new Date('2026-12-01T10:00:00.000Z'),
  completedAt: new Date('2026-12-01T10:05:00.000Z'),
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-01T10:05:00.000Z'),
};

function makeDatabase(rows: unknown[] = [rawRow]) {
  const query = jest.fn(async (text: string) =>
    text.includes('count(*)') ? [{ count: '1' }] : rows,
  );
  const withTenant = jest.fn(async (_t: string, fn: any) => fn({ query }));
  return { database: { withTenant }, withTenant, query };
}

function flags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const ON = flags({
  DRIZZLE_DATABASE_ENABLED: 'true',
  DRIZZLE_CLOSURES: 'backup.reads',
});
const OFF = flags({ DRIZZLE_DATABASE_ENABLED: 'true' });

function makeBackup(flagSvc: ClosureFlagsService, db?: unknown) {
  const prisma = {
    backupJob: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-row' }]),
      findFirst: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      count: jest.fn().mockResolvedValue(1),
    },
  };
  const queue = {} as never;
  const service = new BackupService(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    queue,
    queue,
    queue,
    queue,
    queue,
    queue,
    undefined,
    db as never,
    flagSvc,
  );
  return { service, prisma };
}

const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('backup.reads dual path', () => {
  it('flag off: Prisma serves listBackups/getBackup', async () => {
    const { database, withTenant } = makeDatabase();
    const { service, prisma } = makeBackup(OFF, database);
    await inTenant(() => service.listBackups({}));
    await inTenant(() => service.getBackup('backup-1'));
    expect(prisma.backupJob.findMany).toHaveBeenCalled();
    expect(prisma.backupJob.findFirst).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flag on: Drizzle list+get, BigInt exact, Prisma untouched', async () => {
    const { database, query } = makeDatabase();
    const { service, prisma } = makeBackup(ON, database);
    const list = await inTenant(() =>
      service.listBackups({ status: 'completed', search: 'x_y' }),
    );
    expect(list.total).toBe(1);
    expect(list.items[0].fileSize).toBe(9007199254740993n);
    const job = await inTenant(() => service.getBackup('backup-1'));
    expect(job.id).toBe('backup-1');
    expect(prisma.backupJob.findMany).not.toHaveBeenCalled();
    expect(prisma.backupJob.findFirst).not.toHaveBeenCalled();
    const sql = query.mock.calls.map((c) => c[0]).join('\n');
    expect(sql).toContain('FROM "BackupJob"');
    expect(sql).toContain('tenant_id = $1');
    expect(sql).not.toContain('x_y');
  });

  it('flag on: tenant-backup list leg only tenant rows', async () => {
    const { database, query } = makeDatabase();
    const prisma = {
      backupJob: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = new TenantBackupService(
      prisma as never,
      {} as never,
      {} as never,
      undefined,
      database as never,
      ON,
    );
    const result = await inTenant(() => service.list());
    expect(result.items[0].fileSize).toBe('9007199254740993');
    expect(prisma.backupJob.findMany).not.toHaveBeenCalled();
    const sql = query.mock.calls.map((c) => c[0]).join('\n');
    expect(sql).toContain('manifest IS NOT NULL');
  });

  it('enabled but unwired throws; error surfaces, no fallback', async () => {
    const { service } = makeBackup(ON, undefined);
    await expect(inTenant(() => service.getBackup('x'))).rejects.toThrow(
      /not wired into BackupModule/,
    );
    const failing = {
      withTenant: jest.fn(async () => {
        throw new Error('db down');
      }),
    };
    const { service: svc2, prisma } = makeBackup(ON, failing);
    await expect(inTenant(() => svc2.getBackup('x'))).rejects.toThrow(
      'db down',
    );
    expect(prisma.backupJob.findFirst).not.toHaveBeenCalled();
  });

  it('mapBackupJobRow: BigInt/null/date mapping', () => {
    const mapped = mapBackupJobRow(rawRow);
    expect(mapped.fileSize).toBe(9007199254740993n);
    expect(mapped.filesSize).toBeNull();
    expect(mapped.manifest).toEqual({ format: 'v1' });
  });
});
