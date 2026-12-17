import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { SyncRunService } from '../sync/sync-run.service';
import { SyncRetryService } from '../sync/sync-retry.service';
import { WebhookFailuresService } from '../webhooks/webhook-failures.service';

/**
 * Packet27-D dual-path unit tests ('stores.sync-exactly-once',
 * flag OFF default): run/attempt lifecycle, delivery-keyed
 * failure record/resolve/replay-read, retry attempt ledger.
 * Real flags + injected registry (coordinator registers the
 * key + env companions at integration); fakes for Prisma/db.
 * Golden embedded-PG proof:
 * packet27d-stores-sync-exactly-once.golden.spec.ts (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'stores.reads': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'stores.writes': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'stores.sync-exactly-once': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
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
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'stores.sync-exactly-once',
  });
const disabled = () => makeFlags({});
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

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
  return { database: { withTenant }, calls };
}

function assertSafeSql(calls: Array<{ text: string; params?: unknown[] }>) {
  for (const { text, params } of calls) {
    expect(text).toMatch(/tenant_id = \$1|\(tenant_id,[^)]*\) VALUES \(\$1/);
    expect(params?.[0]).toBe(TENANT_ID);
    expect(text).not.toMatch(
      /credentialsEnc|StoreCredential|accessToken|refreshToken|webhookSecret|sql\.raw/,
    );
    expect(text).not.toMatch(/INSERT INTO "[A-Za-z]+" [a-z] \(/); // bare alias
  }
}

const runRow = {
  tenantId: TENANT_ID, id: 'run-1', scope: 'PRODUCT', status: 'RUNNING',
  triggerType: 'MANUAL', storeId: 'store-1', initiatedById: null,
  windowDays: null, wideningReason: null, createdCount: 0, updatedCount: 0,
  skippedCount: 0, failedCount: 0, totalCount: 0, correlationId: 'corr-1',
  errorCategory: null, parentRunId: null, metadata: null,
  startedAt: new Date(), finishedAt: null, createdAt: new Date(),
};
const failureRow = {
  tenantId: TENANT_ID, id: 'fail-1', storeId: 'store-1',
  deliveryKey: 'dk-1', topic: 'orders/create', reason: 'INGEST_FAILED',
  status: 'OPEN', payload: { externalOrderId: 'ext-1' }, occurrences: 1,
  firstSeenAt: new Date(), lastSeenAt: new Date(), resolvedAt: null,
};
const attemptRow = {
  tenantId: TENANT_ID, id: 'att-1', runId: 'run-1', storeId: 'store-1',
  objectType: 'PRODUCT', objectKey: 'store-1:prod-1', productId: 'prod-1',
  field: null, attemptNo: 1, status: 'FAILED', errorCategory: null,
  errorMessage: 'boom', nextRetryAt: null, createdAt: new Date(),
};

describe('packet27-D stores.sync-exactly-once', () => {
  it('flag OFF: Prisma path byte-identical, db never touched', async () => {
    const prisma = {
      syncRun: { create: jest.fn(async () => runRow) },
      storeWebhookFailure: {
        findUnique: jest.fn(async () => null),
        create: jest.fn(async () => failureRow),
      },
    };
    const { database, calls } = makeDatabase(() => []);
    const runs = new SyncRunService(
      prisma as never, undefined, undefined, database as never, disabled(),
    );
    const failures = new WebhookFailuresService(
      prisma as never, runs, {} as never, database as never, disabled(),
    );
    await inTenant(async () => {
      await runs.begin({ scope: 'PRODUCT', storeId: 'store-1' });
      await failures.recordFailure({
        storeId: 'store-1', deliveryKey: 'dk-1', reason: 'INGEST_FAILED',
      });
    });
    expect(prisma.syncRun.create).toHaveBeenCalledTimes(1);
    expect(prisma.storeWebhookFailure.create).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
  });

  it('flag ON: run lifecycle + items/attempt/finish/cancel/counts via SQL', async () => {
    const prisma = { syncRun: { create: jest.fn() } };
    const { database, calls } = makeDatabase((text) => {
      if (text.includes('INSERT INTO "SyncRun"')) return [runRow];
      if (text.includes('UPDATE "SyncRun"')) return [{ ...runRow, status: 'PARTIAL' }];
      if (text.includes('GROUP BY')) return [{ reason: null, n: 2 }, { reason: 'X', n: 1 }];
      if (text.includes('count(*)')) return [{ n: 3 }];
      if (text.includes('FROM "SyncRun"')) return [runRow];
      return [{ id: 'x' }];
    });
    const runs = new SyncRunService(
      prisma as never, undefined, undefined, database as never, enabled(),
    );
    await inTenant(async () => {
      const run: any = await runs.begin({ scope: 'PRODUCT', storeId: 'store-1' });
      expect(run.id).toBe('run-1');
      await runs.recordItems('run-1', [
        { storeId: 'store-1', objectType: 'PRODUCT', status: 'SUCCESS' },
        { storeId: 'store-1', objectType: 'MEDIA', status: 'FAILED', reason: 'X' },
      ]);
      await runs.recordAttempt({
        runId: 'run-1', storeId: 'store-1', objectType: 'PRODUCT',
        objectKey: 'k', status: 'FAILED',
      });
      const fin: any = await runs.finish('run-1', { created: 1, updated: 0, failed: 1 });
      expect(fin.status).toBe('PARTIAL');
      await runs.cancel('run-1');
      expect(await runs.countAttempts('store-1', 'k')).toBe(3);
      expect(await runs.countItemsByReason(['run-1'])).toEqual([
        { reason: '', count: 2 },
        { reason: 'X', count: 1 },
      ]);
      expect(await runs.childRuns('batch-1')).toHaveLength(1);
    });
    expect(prisma.syncRun.create).not.toHaveBeenCalled();
    const itemInsert = calls.find((c) => c.text.includes('INSERT INTO "SyncRunItem"'));
    expect(itemInsert?.text).toContain('VALUES ($1');
    expect(itemInsert?.params).toHaveLength(26); // 2 rows x 13
    assertSafeSql(calls);
  });

  it('flag ON: delivery-key atomic upsert + resolves + replay read', async () => {
    const prisma = { storeWebhookFailure: { findUnique: jest.fn() } };
    const { database, calls } = makeDatabase((text) => {
      if (text.includes('ON CONFLICT')) return [{ ...failureRow, occurrences: 2 }];
      if (text.includes('StoreOrderMapping')) return [{ id: 'map-1' }];
      if (text.includes('UPDATE "StoreWebhookFailure"')) return [{ id: 'fail-1' }];
      if (text.includes('FROM "StoreWebhookFailure"')) return [failureRow];
      return [];
    });
    const runs = new SyncRunService(
      {} as never, undefined, undefined, database as never, enabled(),
    );
    const failures = new WebhookFailuresService(
      prisma as never, runs, {} as never, database as never, enabled(),
    );
    await inTenant(async () => {
      const row: any = await failures.recordFailure({
        storeId: 'store-1', deliveryKey: 'dk-1', topic: 'orders/create',
        reason: 'INGEST_FAILED', payload: { externalOrderId: 'ext-1' },
      });
      expect(row.occurrences).toBe(2);
      expect(await failures.resolveReplay('fail-1', 'store-1', 'ext-1')).toBe(true);
      expect(await failures.resolveByDeliveryKey('dk-1')).toBe(1);
    });
    const upsert = calls.find((c) => c.text.includes('ON CONFLICT'));
    expect(upsert?.text).toContain('ON CONFLICT ("deliveryKey") DO UPDATE');
    expect(upsert?.text).toContain('WHERE f.tenant_id = $1');
    expect(prisma.storeWebhookFailure.findUnique).not.toHaveBeenCalled();
    assertSafeSql(calls);
  });

  it('flag ON: cross-tenant delivery-key collision -> P2002, no bump', async () => {
    const { database } = makeDatabase(() => []); // DO UPDATE guard: no row
    const failures = new WebhookFailuresService(
      {} as never, {} as never, {} as never, database as never, enabled(),
    );
    await inTenant(async () => {
      await expect(
        failures.recordFailure({ deliveryKey: 'dk-x', reason: 'INGEST_FAILED' }),
      ).rejects.toMatchObject({ code: 'P2002' });
    });
  });

  it('flag ON: retry ledger reads + ignore + executeRetry mark', async () => {
    const prisma = { syncAttempt: { findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn() } };
    const { database, calls } = makeDatabase((text) => {
      if (text.includes('FOR UPDATE')) return [{ id: 'att-1' }];
      if (text.includes('UPDATE "SyncAttempt"')) return [{ ...attemptRow, status: 'SKIPPED' }];
      if (text.includes('INSERT INTO "SyncRun"')) return [runRow];
      if (text.includes('FROM "SyncAttempt"')) return [attemptRow];
      return [{ id: 'x' }];
    });
    const queues = { enqueue: jest.fn(async () => undefined) };
    const runs = new SyncRunService(
      {} as never, undefined, undefined, database as never, enabled(),
    );
    const retry = new SyncRetryService(
      prisma as never, runs, queues as never, {} as never,
      database as never, enabled(),
    );
    await inTenant(async () => {
      const ignored: any = await retry.ignoreAttempt('att-1', 'manual');
      expect(ignored.status).toBe('SKIPPED');
      const res = await retry.retryAllEligible('store-1');
      expect(res.retried).toBe(1);
    });
    expect(prisma.syncAttempt.findMany).not.toHaveBeenCalled();
    expect(prisma.syncAttempt.findUnique).not.toHaveBeenCalled();
    assertSafeSql(calls);
  });

  it('context-less leg stays Prisma even flag ON; unwired throws', async () => {
    const prisma = {
      storeWebhookFailure: {
        findUnique: jest.fn(async () => null),
        create: jest.fn(async () => failureRow),
      },
    };
    const { database, calls } = makeDatabase(() => []);
    const failures = new WebhookFailuresService(
      prisma as never, {} as never, {} as never, database as never, enabled(),
    );
    // No runWithTenant: UNKNOWN_STORE-class intake.
    await failures.recordFailure({ deliveryKey: 'dk-1', reason: 'UNKNOWN_STORE' });
    expect(prisma.storeWebhookFailure.create).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);

    const unwired = new WebhookFailuresService(
      prisma as never, {} as never, {} as never, undefined, enabled(),
    );
    await inTenant(async () => {
      await expect(
        unwired.recordFailure({ deliveryKey: 'dk-1', reason: 'INGEST_FAILED' }),
      ).rejects.toThrow('stores.sync-exactly-once');
    });
  });
});
