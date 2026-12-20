import { ClosureFlagsService } from '../database/flags';
import { runWithTenant } from '../tenancy/tenant-context';
import { TenantBackupService } from '../tenant-backup/tenant-backup.service';

/** Packet20c 'backup.writes' (tenant-backup setLocked only; rest pinned). */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'backup.reads': { owner: 't', description: 't', expiry: 't' },
  'backup.writes': { owner: 't', description: 't', expiry: 't' },
  'tenant-backup.jobs': { owner: 't', description: 't', expiry: 't' },
};
const makeFlags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const enabled = () =>
  makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'backup.writes' });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
const rawRow = {
  tenantId: TENANT_ID, id: 'bk-1', type: 'manual', scope: 'db_only',
  status: 'completed', fileKey: 'k', fileSize: '123', checksum: 'c',
  dbDumpSize: null, filesSize: null, locked: true, errorMessage: null,
  progress: 100, stage: null, manifest: { format: 'x' }, createdBy: 'u1',
  expiresAt: null, startedAt: null, completedAt: null,
  createdAt: new Date(), updatedAt: new Date(),
};
type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never) =>
    (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
  );
  return { database: { withTenant }, withTenant, calls };
}
function makeService(prisma: unknown, database: unknown, flags: ClosureFlagsService) {
  return new TenantBackupService(
    prisma as never, {} as never, {} as never, undefined,
    database as never, flags,
  );
}

describe('TenantBackupService setLocked writes closure', () => {
  it('default off: stays Prisma', async () => {
    const row = { ...rawRow, fileSize: BigInt(123), locked: false };
    const prisma = {
      backupJob: {
        findFirst: jest.fn().mockResolvedValue(row),
        update: jest.fn().mockResolvedValue({ ...row, locked: true, expiresAt: null }),
      },
    };
    const { database, withTenant } = makeDatabase(() => [rawRow]);
    const svc = makeService(prisma, database, makeFlags({}));
    const out = await inTenant(() => svc.setLocked('bk-1', true, { userId: 'u1' }));
    expect(out.locked).toBe(true);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled lock: visibility predicate, expiresAt NULL, serialize shape', async () => {
    const handler: Handler = (text) =>
      text.startsWith('SELECT type') ? [{ type: 'manual', locked: false }] : [rawRow];
    const { database, calls } = makeDatabase(handler);
    const svc = makeService({}, database, enabled());
    const out = await inTenant(() => svc.setLocked('bk-1', undefined, { userId: 'u1' }));
    expect(out.locked).toBe(true);
    expect(out.fileSize).toBe('123');
    const upd = calls.find((c) => c.text.startsWith('UPDATE'))!;
    expect(upd.text).toContain("manifest <> 'null'::jsonb");
    expect(upd.text).toContain('tenant_id = $1');
    expect(upd.params?.[3]).toBe(true);
    expect(upd.text).toContain('"expiresAt" = NULL');
  });

  it('enabled invisible/missing: NotFound parity, no UPDATE', async () => {
    const { database, calls } = makeDatabase(() => []);
    const svc = makeService({}, database, enabled());
    await expect(
      inTenant(() => svc.setLocked('ghost', true, { userId: 'u1' })),
    ).rejects.toThrow('Backup not found');
    expect(calls.some((c) => c.text.startsWith('UPDATE'))).toBe(false);
  });

  it('enabled but unwired: throws', async () => {
    const svc = makeService({}, undefined, enabled());
    await expect(
      inTenant(() => svc.setLocked('bk-1', true, { userId: 'u1' })),
    ).rejects.toThrow('not wired into TenantBackupModule');
  });
});
