import { installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import {
  StoresSyncIngestDrizzleRepository,
  storesCategorySync,
  storesSyncMaintenance,
  storesWebhookIngest,
} from '../stores-sync-ingest-drizzle.repository';
import { CategorySyncService } from '../sync/category-sync.service';

/**
 * Packet30-C dual-path unit tests (proposed keys
 * 'stores.category-sync' / 'stores.webhook-ingest' /
 * 'stores.sync-maintenance', flag OFF default). Golden
 * embedded-PG proof:
 * packet30c-stores-sync-ingest.golden.spec.ts (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = Object.fromEntries(
  [
    'stores.category-sync',
    'stores.webhook-ingest',
    'stores.sync-maintenance',
  ].map((k) => [
    k,
    { owner: 'drizzle-migration', description: 't', expiry: 't' },
  ]),
);
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES:
            'stores.category-sync,stores.webhook-ingest,stores.sync-maintenance',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

function makeDatabase(
  handler: (text: string) => Record<string, unknown>[],
) {
  const calls: string[] = [];
  const query = jest.fn(async (text: string) => {
    calls.push(text);
    return handler(text);
  });
  const withTenant = jest.fn(async (_t: string, fn: never) =>
    (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
  );
  return { database: { withTenant }, calls };
}

describe('packet30c selectors', () => {


  it('enabled but unwired throws, never silent fallback', async () => {
    await inTenant(async () => {
      expect(() => storesWebhookIngest(flags(true), undefined)).toThrow(
        /not wired/,
      );
    });
  });
});

describe('packet30c repository SQL safety', () => {
  it('never selects credentials/secrets; settings subkeys only', () => {
    const src = readFileSync(
      join(__dirname, '..', 'stores-sync-ingest-drizzle.repository.ts'),
      'utf8',
    );
    // Header prose names the pinned tables; assert on SQL only.
    const sql = src
      .split('\n')
      .filter((l) => /SELECT|INSERT|UPDATE|DELETE|FROM|JOIN/.test(l))
      .join('\n');
    expect(sql).not.toMatch(
      /credentialsEnc|StoreCredential|accessToken|refreshToken|webhookSecret|identityFingerprint|capabilities/,
    );
    expect(src).toContain("settings -> 'syncScope'");
    expect(src).toContain("settings -> 'syncDirection'");
    expect(sql).not.toMatch(/\bsettings\b(?! ->)/);
  });

  it('delivery claim is one atomic tenant-guarded upsert', async () => {
    const { database, calls } = makeDatabase(() => [
      { occurrences: 1, inserted: true },
    ]);
    const repo = new StoresSyncIngestDrizzleRepository(database as never);
    const claim = await repo.claimWebhookDelivery(TENANT_ID, {
      storeId: 's1',
      deliveryKey: 'dk',
      topic: 'orders/create',
    });
    expect(claim).toEqual({ inserted: true, occurrences: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('ON CONFLICT ("deliveryKey") DO UPDATE');
    expect(calls[0]).toContain('tenant_id = $1');
  });

  it('webhookStore reconstructs settings from subkeys only', async () => {
    const { database } = makeDatabase(() => [
      {
        tenantId: TENANT_ID,
        id: 's1',
        kind: 'CUSTOM',
        status: 'CONNECTED',
        autoSyncEnabled: true,
        syncScope: { orders: false },
        syncDirection: null,
      },
    ]);
    const repo = new StoresSyncIngestDrizzleRepository(database as never);
    const store = await repo.webhookStore(TENANT_ID, 's1');
    expect(store?.settings).toEqual({ syncScope: { orders: false } });
  });
});

describe('packet30c category service dual-path', () => {

});
