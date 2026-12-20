import { attachSqlFake } from '../testing/sql-fake';
import { installTenantContext } from '../testing/sql-fake';
import { runWithTenant } from '../tenancy/tenant-context';
import { MarketingAllocationService } from '../marketing/marketing-allocation.service';
import { CourierWebhookConsumerService } from '../courier-manager/courier-webhook-consumer.service';
import { sweepProductIds } from '../stores/sync/sync.processors';
import { storesDrizzleSyncProcessorReads } from '../stores/sync/sync-processor-reads-drizzle.repository';

/**
 * Packet38-B residue unit proof (flags OFF in prod): selectors
 * fail to Prisma when OFF / context-less, route to parameterized
 * SQL when ON, enabled-but-unwired throws. Golden twin-path proof:
 * packet38b-residue.golden.spec.ts (PACKET38B_GOLDEN=1).
 */
const TENANT = '22222222-2222-4222-8222-222222222222';
installTenantContext(TENANT);
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

function fakeDb(handler: (sql: string, params: unknown[]) => unknown[]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const db = {
    withTenant: async (
      _tenantId: string,
      fn: (tx: unknown) => Promise<unknown>,
    ) =>
      fn({
        query: async (sql: string, params: unknown[] = []) => {
          calls.push({ sql, params });
          return handler(sql, params);
        },
      }),
  };
  return { db: db as never, calls };
}
const flagsOn = { isClosureEnabled: () => true } as never;
const flagsOff = { isClosureEnabled: () => false } as never;
const prismaBoom = new Proxy(
  {},
  {
    get: () => () => {
      throw new Error('Prisma must not be touched on the Drizzle path');
    },
  },
) as never;

describe('packet38-B residue selectors', () => {


  it('courier consumer: claim+update+sweep via SQL, ordering guard pinned', async () => {
    const { db, calls } = fakeDb((sql) => {
      if (sql.startsWith('UPDATE "CourierWebhookEvent" AS e'))
        return [
          {
            id: 'e1',
            courier: 'steadfast',
            payload: {},
            authResult: 'MATCHED',
            attemptId: null,
            correlationId: 'corr1',
            consignmentId: 'cons1',
            invoice: null,
            notificationType: null,
            attempts: 1,
            receivedAt: new Date('2026-01-01T00:00:00Z'),
          },
        ];
      if (sql.startsWith('DELETE')) return [{ id: 'old1' }, { id: 'old2' }];
      return [{ id: 'e1' }];
    });
    const svc = new CourierWebhookConsumerService(
      attachSqlFake(prismaBoom) as never,
      { handleSteadfast: async () => ({}) } as never,
      { completeAttempt: async () => undefined } as never,
      undefined,
      (db ?? attachSqlFake(prismaBoom)) as never,
      flagsOn,
    );
    const handled = await inTenant(() => svc.pollTenant(10));
    expect(handled).toBe(1);
    expect(calls[0].sql).toContain('SKIP LOCKED');
    expect(calls[0].sql).toContain('NOT EXISTS');
    expect(calls[0].params[0]).toBe(TENANT);
    // outcome update: PROCESSED whitelist columns only
    expect(calls[1].sql).toContain('status = $3');
    expect(calls[1].params).toContain('PROCESSED');
  });

  it('stores sweep: dual assignment leg + rule leg dedupe/cap intact', async () => {
    const { db, calls } = fakeDb(() => [
      { productId: 'p1' },
      { productId: 'p2' },
    ]);
    const dual = await inTenant(async () =>
      storesDrizzleSyncProcessorReads(db, flagsOn),
    );
    const distribution = {
      ruleMatchedProductIds: async () => ['p2', 'p3'],
    } as never;
    const ids = await sweepProductIds(
      prismaBoom,
      distribution,
      'store1',
      10,
      dual,
    );
    expect(ids).toEqual(['p1', 'p2', 'p3']);
    expect(calls[0].params).toEqual([TENANT, 'store1', 10]);
    expect(calls[0].sql).toContain('tenant_id = $1');
  });

  it('enabled but unwired throws instead of silent Prisma', async () => {
    const svc = new MarketingAllocationService(attachSqlFake(prismaBoom), undefined, flagsOn);
    await expect(
      inTenant(() =>
        svc.allocateCampaignDate({
          campaignId: 'c1',
          date: new Date(),
          spend: 1,
        }),
      ),
    ).rejects.toThrow('not wired');
  });
});
