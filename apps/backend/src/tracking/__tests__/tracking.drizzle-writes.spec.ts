import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { RetentionCleanupService } from '../retention-cleanup.service';
import { DeletionService } from '../tracking-deletion.service';
import { TrackingContextService } from '../tracking-context.service';
import { PageViewBufferService } from '../page-view-buffer.service';

/** Packet18-E 'tracking.writes' (exactly-once/provider/secret paths pinned). */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'tracking.reads': { owner: 't', description: 't', expiry: 't' },
  'tracking.writes': { owner: 't', description: 't', expiry: 't' },
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'tracking.writes' });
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
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
const config = { get: () => undefined };

describe('Tracking writes closure', () => {
  it('default off: retention anonymize stays Prisma, db untouched', async () => {
    const prisma = {
      trackingContext: {
        findMany: jest.fn().mockResolvedValueOnce([{ id: 'c1' }]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const { database, withTenant } = makeDatabase(() => []);
    const svc = new RetentionCleanupService(
      prisma as never, config as never, undefined, database as never, makeFlags({}),
    );
    await expect(inTenant(() => svc.anonymizeContexts(new Date()))).resolves.toBe(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled retention batches: anonymize/null/purge counts + predicates', async () => {
    const handler: Handler = (text) =>
      text.startsWith('SELECT') ? [{ id: 'x1', snapshotId: 's1' }] : [{ id: 'x1' }];
    const { database, calls } = makeDatabase(handler);
    const svc = new RetentionCleanupService(
      {} as never, config as never, undefined, database as never, enabled(),
    );
    const now = new Date('2026-12-17T00:00:00.000Z');
    await expect(inTenant(() => svc.anonymizeContexts(now))).resolves.toBe(1);
    await expect(inTenant(() => svc.nullSnapshotPayloads(now))).resolves.toBe(1);
    await expect(inTenant(() => svc.purgeTerminalOutboxes(now))).resolves.toBe(1);
    await expect(inTenant(() => svc.purgeOldDispatches(now))).resolves.toEqual({
      dispatchesPurged: 1, dispatchEventsPurged: 1,
    });
    expect(calls.some((c) => c.text.includes("payload = 'null'::jsonb"))).toBe(true);
    expect(calls.every((c) => c.params?.[0] === TENANT_ID)).toBe(true);
  });

  it('enabled deletion by externalId: contexts deleted + payload PII nulled', async () => {
    const handler: Handler = (text) =>
      text.includes('FROM "TrackingContext" tc WHERE tc.tenant_id = $1 AND tc."externalId"')
        ? [{ id: 'c1', ctxId: 'ctx1' }]
        : text.includes('FROM "TrackingSnapshot"')
          ? [{ id: 's1', payload: { customer: { email: 'a@b.c' }, eventType: 'Purchase' } }]
          : [{ id: 'x1' }];
    const { database, calls } = makeDatabase(handler);
    const svc = new DeletionService({} as never, database as never, enabled());
    await expect(inTenant(() => svc.deleteByExternalId('ext1'))).resolves.toEqual({
      contextsDeleted: 1, snapshotsAnonymized: 1,
    });
    const upd = calls.find((c) => c.text.startsWith('UPDATE "TrackingSnapshot"'));
    expect(JSON.parse(upd?.params?.[2] as string).customer.email).toBeNull();
  });

  it('enabled context upsert: FOR UPDATE + ON CONFLICT tenant-guarded', async () => {
    const handler: Handler = (text) =>
      text.includes('FOR UPDATE')
        ? [{ identifiers: {}, url: null, referrer: null }]
        : [{ id: 'c1' }];
    const { database, calls } = makeDatabase(handler);
    const svc = new TrackingContextService({} as never, database as never, enabled());
    await inTenant(() =>
      svc.upsertContext('ctx1', { url: 'https://x.test/?token=secret' }, '1.2.3.4', 'ua'),
    );
    const upsert = calls.find((c) => c.text.startsWith('INSERT INTO "TrackingContext"'));
    expect(upsert?.text).toContain('ON CONFLICT ("ctxId") DO UPDATE');
    expect(upsert?.text).toContain('WHERE tc.tenant_id = $1');
    expect(JSON.stringify(upsert?.params)).not.toContain('token=secret');
  });

  it('enabled page-view flush: multi-row insert per tenant group', async () => {
    const { database, calls } = makeDatabase(() => [{ id: 'p1' }]);
    const prisma = { isRestoreWriteBlocked: jest.fn().mockResolvedValue(false) };
    const svc = new PageViewBufferService(prisma as never, database as never, enabled());
    try {
      await inTenant(async () => {
        svc.push({
          url: 'https://x.test/', referrer: null, source: null,
          userAgent: 'ua', ip: '1.2.3.4', sessionId: null, timestamp: new Date(),
        });
      });
      await svc.flush();
      const insert = calls.find((c) => c.text.startsWith('INSERT INTO "PageView"'));
      expect(insert?.params?.[0]).toBe(TENANT_ID);
    } finally {
      await svc.onModuleDestroy();
    }
  });
});
