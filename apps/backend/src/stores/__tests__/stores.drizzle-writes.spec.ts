import * as fs from 'node:fs';
import * as path from 'node:path';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { StoresService } from '../stores.service';
import { DistributionService } from '../distribution/distribution.service';
import { StoreAvailabilityService } from '../distribution/store-availability.service';
import { WebhookFailuresService } from '../webhooks/webhook-failures.service';
import { SyncRunService } from '../sync/sync-run.service';
import { SyncOpsController } from '../sync/sync-ops.controller';

/**
 * Dual-path write tests (packet19a, 'stores.writes'). Real
 * flags + injected registry; fakes for Prisma/db. Golden
 * embedded-PG proof: test/golden/
 * packet19a-stores-writes.golden.spec.ts (DEC-22).
 *
 * PINNED Prisma under 'stores.writes' (asserted below):
 * StoreCredential create (token/credential), product/stock/
 * category sync, order ingest/push. Delivery-keyed failure
 * record/resolve + SyncRun lifecycle converted separately
 * under packet27-D 'stores.sync-exactly-once' (flag OFF
 * here). No stock/money write is converted.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'stores.reads': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'stores.writes': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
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
    DRIZZLE_CLOSURES: 'stores.writes',
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
    options.push(opts);
    return (fn as (tx: { query: typeof query }) => Promise<unknown>)({
      query,
    });
  });
  return { database: { withTenant }, withTenant, calls, options };
}

/** Every converted statement: tenant_id = $1 first param, no
 * credential/token column ever touched. */
function assertSafeSql(calls: Array<{ text: string; params?: unknown[] }>) {
  for (const { text, params } of calls) {
    expect(text).toMatch(/tenant_id = \$1|\(tenant_id,[^)]*\) VALUES \(\$1/);
    expect(params?.[0]).toBe(TENANT_ID);
    expect(text).not.toMatch(
      /credentialsEnc|StoreCredential|accessToken|refreshToken|webhookSecret/,
    );
  }
}

const storeRow = {
  tenantId: TENANT_ID,
  id: 'store-1',
  kind: 'WOOCOMMERCE',
  name: 'Shop',
  logoUrl: null,
  domainNormalised: 'shop.example',
  identityFingerprint: 'fp-1',
  providerStoreId: null,
  status: 'CONNECTED',
  healthState: 'HEALTHY',
  autoSyncEnabled: true,
  settings: {},
  pluginVersion: null,
  capabilities: null,
  lastSyncAt: null,
  lastHealthCheckAt: null,
  lastError: null,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};

function makeStores(
  prisma: unknown,
  database: unknown,
  flags: ClosureFlagsService,
) {
  return new StoresService(
    prisma as never,
    {} as never,
    {} as never,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    database as never,
    flags,
  );
}

describe('StoresService writes closure', () => {
  it('default off: update/disconnect/release/native stay Prisma', async () => {
    const prisma = {
      store: {
        findUnique: jest.fn().mockResolvedValue(storeRow),
        findFirst: jest.fn().mockResolvedValue(storeRow),
        update: jest.fn().mockResolvedValue(storeRow),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue(storeRow),
      },
      storeHealthCheck: { create: jest.fn().mockResolvedValue({}) },
    };
    const { database, withTenant } = makeDatabase(() => [storeRow]);
    const svc = makeStores(prisma, database, makeFlags({}));
    await inTenant(() => svc.update('store-1', { name: 'New' } as never));
    await inTenant(() => svc.disconnect('store-1'));
    await expect(
      inTenant(() => svc.releaseIdentity('store-1')),
    ).resolves.toEqual({ released: true, storeId: 'store-1' });
    await inTenant(() => svc.ensureNativeStore());
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.store.update).toHaveBeenCalled();
    expect(prisma.storeHealthCheck.create).toHaveBeenCalled();
  });

  it('enabled: update/disconnect(+health)/release/native via SQL', async () => {
    const prisma = {
      store: {
        findUnique: jest.fn().mockResolvedValue(storeRow),
        update: jest.fn(),
        updateMany: jest.fn(),
        create: jest.fn(),
      },
      storeHealthCheck: { create: jest.fn() },
    };
    const { database, calls, options } = makeDatabase((text) =>
      text.includes("kind = 'NATIVE'") && text.startsWith('SELECT')
        ? []
        : [storeRow],
    );
    const svc = makeStores(prisma, database, enabled());
    const updated = await inTenant(() =>
      svc.update('store-1', { name: 'New', logoUrl: '' } as never),
    );
    expect(updated.name).toBe('Shop');
    await inTenant(() => svc.disconnect('store-1'));
    await expect(
      inTenant(() => svc.releaseIdentity('store-1')),
    ).resolves.toEqual({ released: true, storeId: 'store-1' });
    await inTenant(() => svc.ensureNativeStore());
    expect(prisma.store.update).not.toHaveBeenCalled();
    expect(prisma.storeHealthCheck.create).not.toHaveBeenCalled();
    assertSafeSql(calls);
    expect(options).toContainEqual({
      accessMode: 'read-write',
      operationClass: 'write',
    });
    const sql = calls.map((c) => c.text).join('\n');
    expect(sql).toContain('INSERT INTO "StoreHealthCheck"');
    expect(sql).toContain("kind <> 'NATIVE'");
  });

  it('enabled: missing store update surfaces P2025', async () => {
    const prisma = {
      store: { findUnique: jest.fn().mockResolvedValue(storeRow) },
    };
    const { database } = makeDatabase(() => []);
    const svc = makeStores(prisma, database, enabled());
    await expect(
      inTenant(() => svc.update('store-1', { name: 'X' } as never)),
    ).rejects.toMatchObject({ code: 'P2025' });
  });
});

describe('DistributionService writes closure', () => {
  const assignmentRow = {
    tenantId: TENANT_ID,
    id: 'asg-1',
    storeId: 'store-1',
    productId: 'prod-1',
    source: 'MANUAL',
    available: true,
    createdAt: storeRow.createdAt,
    updatedAt: storeRow.updatedAt,
  };
  const handler: Handler = (text) =>
    text.includes('s.kind::text')
      ? [{ kind: 'WOOCOMMERCE' }]
      : text.includes('FROM "Product"')
        ? [{ id: 'prod-1' }]
        : text.includes('FROM "Category"')
          ? [{ id: 'cat-1' }]
          : text.includes('"inheritFromParent" FROM')
            ? []
            : text.includes('SELECT a.id')
              ? []
              : [assignmentRow];

  it('enabled: ensure/setOverride/clear/rule via SQL, Prisma untouched', async () => {
    const prisma = {
      productStoreAssignment: {
        create: jest.fn(),
        upsert: jest.fn(),
        deleteMany: jest.fn(),
        findUnique: jest.fn(),
      },
      storeAvailabilityRule: { upsert: jest.fn(), findUnique: jest.fn() },
      store: { findUnique: jest.fn(), findMany: jest.fn() },
      product: { findUnique: jest.fn() },
      category: { findUnique: jest.fn() },
    };
    const { database, calls } = makeDatabase(handler);
    const svc = new DistributionService(
      prisma as never,
      new StoreAvailabilityService(),
      database as never,
      enabled(),
    );
    await expect(
      inTenant(() => svc.ensureAssignment('prod-1', 'store-1')),
    ).resolves.toEqual({ created: true });
    await inTenant(() => svc.setOverride('prod-1', 'store-1', false));
    await expect(
      inTenant(() => svc.setOverride('prod-1', 'store-1', null)),
    ).resolves.toEqual({
      cleared: true,
      productId: 'prod-1',
      storeId: 'store-1',
    });
    await inTenant(() =>
      svc.upsertRule('store-1', 'cat-1', { available: true }),
    );
    expect(prisma.productStoreAssignment.upsert).not.toHaveBeenCalled();
    expect(prisma.storeAvailabilityRule.upsert).not.toHaveBeenCalled();
    assertSafeSql(calls);
    const sql = calls.map((c) => c.text).join('\n');
    expect(sql).toContain('ON CONFLICT ("storeId", "productId")');
    expect(sql).toContain('ON CONFLICT ("storeId", "categoryId")');
  });

  it('enabled: NATIVE store write rejected 400 (BR-20)', async () => {
    const { database } = makeDatabase((text) =>
      text.includes('s.kind::text') ? [{ kind: 'NATIVE' }] : [],
    );
    const svc = new DistributionService(
      {} as never,
      new StoreAvailabilityService(),
      database as never,
      enabled(),
    );
    await expect(
      inTenant(() => svc.setOverride('prod-1', 'store-1', true)),
    ).rejects.toThrow('never a distribution target');
  });
});

describe('WebhookFailuresService writes closure', () => {
  const failureRow = {
    tenantId: TENANT_ID,
    id: 'fail-1',
    storeId: 'store-1',
    deliveryKey: null,
    topic: 'orders',
    reason: 'SIGNATURE_MISMATCH',
    status: 'IGNORED',
    payload: null,
    occurrences: 1,
    firstSeenAt: storeRow.createdAt,
    lastSeenAt: storeRow.updatedAt,
    resolvedAt: storeRow.updatedAt,
  };

  it('enabled: ignore + day-bucket via SQL; delivery-key stays Prisma', async () => {
    const prisma = {
      storeWebhookFailure: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue(failureRow),
        update: jest.fn(),
        updateMany: jest.fn(),
        findFirst: jest.fn(),
      },
    };
    const { database, calls } = makeDatabase((text) =>
      text.includes('f."storeId", f.status::text')
        ? [{ storeId: 'store-1', status: 'OPEN' }]
        : text.includes('IS NOT DISTINCT FROM')
          ? []
          : [failureRow],
    );
    const svc = new WebhookFailuresService(
      prisma as never,
      {} as never,
      {} as never,
      database as never,
      enabled(),
    );
    await inTenant(() => svc.ignore('fail-1', 'store-1'));
    await inTenant(() =>
      svc.recordFailure({
        storeId: 'store-1',
        topic: 'orders',
        reason: 'SIGNATURE_MISMATCH',
      }),
    );
    expect(prisma.storeWebhookFailure.update).not.toHaveBeenCalled();
    // PINNED: delivery-keyed record still Prisma exactly-once.
    await inTenant(() =>
      svc.recordFailure({
        storeId: 'store-1',
        deliveryKey: 'dk-1',
        reason: 'INGEST_FAILED',
      }),
    );
    expect(prisma.storeWebhookFailure.create).toHaveBeenCalled();
    assertSafeSql(calls);
  });

  it('context-less day-bucket stays Prisma even when enabled', async () => {
    const prisma = {
      storeWebhookFailure: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue(failureRow),
      },
    };
    const { database, withTenant } = makeDatabase(() => [failureRow]);
    const svc = new WebhookFailuresService(
      prisma as never,
      {} as never,
      {} as never,
      database as never,
      enabled(),
    );
    await svc.recordFailure({ storeId: null, reason: 'UNKNOWN_STORE' });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.storeWebhookFailure.create).toHaveBeenCalled();
  });
});

describe('Sync issue writes closure', () => {
  const issueRow = {
    tenantId: TENANT_ID,
    id: 'iss-1',
    storeId: 'store-1',
    code: 'MISSING_SKU',
    objectType: 'PRODUCT',
    objectKey: 'p1',
    productId: null,
    field: null,
    message: 'Missing SKU',
    status: 'OPEN',
    occurrences: 1,
    firstSeenAt: storeRow.createdAt,
    lastSeenAt: storeRow.updatedAt,
    resolvedAt: null,
    resolveNote: null,
  };

  it('enabled: resolveIssue + upsertIssue via SQL', async () => {
    const prisma = {
      storeSyncIssue: {
        updateMany: jest.fn(),
        update: jest.fn(),
        create: jest.fn(),
        findUnique: jest.fn(),
      },
    };
    const { database, calls } = makeDatabase((text) =>
      text.includes('i.id, i.status::text') ? [] : [issueRow],
    );
    const svc = new SyncRunService(
      prisma as never,
      undefined,
      undefined,
      database as never,
      enabled(),
    );
    await inTenant(() =>
      svc.resolveIssue('store-1', 'MISSING_SKU', 'p1', 'fixed'),
    );
    const row = await inTenant(() =>
      svc.upsertIssue({
        storeId: 'store-1',
        code: 'MISSING_SKU',
        objectType: 'PRODUCT',
        objectKey: 'p1',
        message: 'Missing SKU',
      }),
    );
    expect(row.id).toBe('iss-1');
    expect(prisma.storeSyncIssue.create).not.toHaveBeenCalled();
    assertSafeSql(calls);
  });

  it('enabled: closeIssueGroup resolves whole deduped group', async () => {
    const prisma = {
      storeSyncIssue: {
        findUnique: jest.fn(),
        findMany: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
    };
    const twin = { ...issueRow, id: 'iss-2', objectKey: 'p2' };
    const { database, calls } = makeDatabase((text) =>
      text.includes('i."storeId" = $2') ? [issueRow, twin] : [issueRow],
    );
    const controller = new SyncOpsController(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      database as never,
      enabled(),
    );
    const out = await inTenant(() =>
      controller.resolveIssue('iss-1', { note: 'done' } as never),
    );
    expect(out.closedCount).toBe(2);
    expect(out.status).toBe('RESOLVED');
    expect(prisma.storeSyncIssue.updateMany).not.toHaveBeenCalled();
    assertSafeSql(calls);
    const update = calls.find((c) => c.text.startsWith('UPDATE'));
    expect(update?.params?.[1]).toEqual(['iss-1', 'iss-2']);
  });
});

describe('packet19a pinned residue (source pins)', () => {
  const read = (rel: string) =>
    fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

  it('credential create stays Prisma; writes repo never touches it', () => {
    expect(read('stores.service.ts')).toContain(
      'this.prisma.storeCredential.create',
    );
    expect(read('stores-writes-drizzle.repository.ts')).not.toMatch(
      /INSERT INTO "StoreCredential"|UPDATE "StoreCredential"|credentialsEnc/,
    );
  });

  it('sync exactly-once + stock/money files keep Prisma writes', () => {
    // Delivery dedupe, attempt retry claim, product/stock sync,
    // order ingest: none converted in this packet.
    expect(read('webhooks/store-webhook.service.ts')).toContain(
      'prisma.storeWebhookDelivery.create',
    );
    expect(read('sync/sync-retry.service.ts')).toContain(
      'prisma.syncAttempt.update',
    );
    expect(read('sync/product-sync.service.ts')).toMatch(
      /prisma\.[a-zA-Z]+\.(create|update|upsert)/,
    );
    expect(read('sync/stock-status-sync.service.ts')).toMatch(
      /prisma\.[a-zA-Z]+\.(create|update|upsert)/,
    );
    expect(read('orders/store-order-ingest.service.ts')).toMatch(
      /prisma\.[a-zA-Z]+\.(create|update|upsert)/,
    );
  });
});
