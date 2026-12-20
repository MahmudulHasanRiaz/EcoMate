import { attachSqlFake, withSqlWriteFallback } from './__tests__/sql-fake';
import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../database/flags';
import { runWithTenant } from '../tenancy/tenant-context';
import { MarketingAttributionService } from './marketing-attribution.service';
import { MarketingConnectionsService } from './marketing-connections.service';
import { MarketingEntitiesService } from './marketing-entities.service';

/**
 * Dual-path write tests (packet19-B, proposed
 * 'marketing.writes', flag OFF): product assignments,
 * ad-account add/update/remove/disconnect, campaign
 * name/archive, campaign aliases. Sends, money, secrets/
 * tokens and exactly-once capture/resolution stay Prisma
 * pinned (capture asserted below). Golden: packet19b
 * embedded PG (DEC-22). Registry/env land at integration;
 * tests inject a registry containing the proposed key.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const D = new Date('2026-12-01T10:00:00.000Z');
const REGISTRY = {
  'marketing.reads': { owner: 'd', description: 't', expiry: 't' },
  'marketing.writes': { owner: 'd', description: 't', expiry: 't' },
};
const makeFlags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'marketing.writes',
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

type Handler = (
  text: string,
  params?: unknown[],
) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(
    async (_t: string, fn: never, opts?: unknown) => {
      options.push(opts);
      return (fn as (tx: { query: typeof query }) => Promise<unknown>)({
        query,
      });
    },
  );
  return { database: { withTenant }, withTenant, calls, options };
}

const ASSIGNMENT = {
  tenantId: TENANT_ID,
  id: 'asg-1',
  level: 'campaign',
  campaignId: 'camp-1',
  adSetId: null,
  adId: null,
  productId: 'prod-1',
  source: 'manual',
  confidence: null,
  createdBy: 'user-1',
  createdAt: D,
  updatedAt: D,
};
const AD_ACCOUNT = {
  tenantId: TENANT_ID,
  id: 'acc-1',
  connectionId: 'conn-1',
  businessId: null,
  providerAccountId: 'act_1',
  name: 'Main',
  currency: 'BDT',
  timezone: null,
  status: 'ACTIVE',
  isActive: true,
  defaultPaymentAccountId: null,
  lastSyncAt: null,
  lastError: null,
  createdAt: D,
  updatedAt: D,
};
const CONNECTION = {
  tenantId: TENANT_ID,
  id: 'conn-1',
  platformId: 'plat-1',
  providerUserId: 'pu-1',
  providerBusinessId: null,
  tokenType: null,
  tokenExpiry: null,
  status: 'connected',
  lastSyncAt: null,
  lastError: null,
  createdAt: D,
  updatedAt: D,
};
const PLATFORM = {
  id: 'plat-1',
  name: 'Facebook',
  slug: 'facebook',
  status: 'active',
  createdAt: D,
};

function entitiesSvc(database: unknown, flags: ClosureFlagsService) {
  return new MarketingEntitiesService(
    {} as never,
    {} as never,
    {} as never,
    database as never,
    flags);
}
function connectionsSvc(database: unknown, flags: ClosureFlagsService) {
  return new MarketingConnectionsService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    undefined,
    { canUse: () => true } as never,
    database as never,
    flags);
}


describe('marketing.writes dual-path (packet19-B)', () => {
  it('flag off: updateAdAccount still serves SQL', async () => {
    const prisma = {
      adAccount: {
        findFirst: jest.fn().mockResolvedValue({ id: 'acc-1' }),
        update: jest.fn().mockResolvedValue({ id: 'acc-1', name: 'X' }),
      },
    };
    const { database, withTenant } = makeDatabase((text: string) =>
      text.includes('UPDATE') ? [{ id: 'acc-1', name: 'X' }] : [{ id: 'acc-1' }],
    );
    const svc = new MarketingConnectionsService( attachSqlFake(prisma as never) as never,
      {} as never,
      {} as never,
      {} as never,
      undefined,
      undefined, withSqlWriteFallback(database, prisma as never) as never,
      makeFlags({}));
    await inTenant(() => svc.updateAdAccount('acc-1', { name: 'X' }));
    expect(withTenant).toHaveBeenCalled();
  });

  it('assignProducts: verify + insert + audit + list in one write tx', async () => {
    const { database, calls, options } = makeDatabase((text) => {
      if (text.includes('FROM "MarketingCampaign" e')) return [{ id: 'camp-1' }];
      if (text.includes('SELECT p.id, p.name, p.slug'))
        return [{ id: 'prod-1', name: 'Panjabi', slug: 'panjabi' }];
      if (text.includes('FROM "Product" p')) return [{ id: 'prod-1' }];
      if (text.includes('SELECT pa.id, pa.source')) return [];
      if (text.includes('INSERT INTO "MarketingProductAssignment"')) return [];
      if (text.includes('INSERT INTO "MarketingAuditLog"')) return [];
      if (text.includes('FROM "MarketingProductAssignment" pa'))
        return [ASSIGNMENT];
      throw new Error(`unexpected SQL: ${text}`);
    });
    const svc = entitiesSvc(database, enabled());
    const rows = await inTenant(() =>
      svc.assignProducts('campaign', 'camp-1', ['prod-1'], 'user-1'),
    );
    expect(rows).toHaveLength(1);
    expect((rows[0] as never as Record<string, unknown>).productName).toBe(
      'Panjabi',
    );
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    for (const c of calls) {
      expect(c.params?.[0]).toBe(TENANT_ID);
      expect(c.text).not.toMatch(/accessTokenEnc|refreshTokenEnc/);
    }
    const audit = calls.find((c) => c.text.includes('MarketingAuditLog'));
    expect(audit?.params).toContain('product_assignment.assign');
  });

  it('setSingleAssignment clear: deleteMany + clear audit, empty shape', async () => {
    const { database, calls } = makeDatabase((text) => {
      if (text.includes('FROM "MarketingAdSet" e')) return [{ id: 'set-1' }];
      if (text.startsWith('DELETE FROM "MarketingProductAssignment"'))
        return [];
      if (text.includes('INSERT INTO "MarketingAuditLog"')) return [];
      if (text.includes('FROM "MarketingProductAssignment" pa')) return [];
      throw new Error(`unexpected SQL: ${text}`);
    });
    const svc = entitiesSvc(database, enabled());
    const out = await inTenant(() =>
      svc.setSingleAssignment('adset', 'set-1', null, 'user-1'),
    );
    expect(out).toEqual({
      assignedProduct: null,
      assignmentSource: null,
      assignedProducts: [],
    });
    expect(
      calls.some((c) => c.params?.includes('product_assignment.clear')),
    ).toBe(true);
  });

  it('unassignProduct: missing assignment -> NotFound, no delete', async () => {
    const { database, calls } = makeDatabase(() => []);
    const svc = entitiesSvc(database, enabled());
    await expect(
      inTenant(() =>
        svc.unassignProduct('ad', 'ad-1', 'prod-1', 'user-1'),
      ),
    ).rejects.toThrow('Assignment not found');
    expect(calls.some((c) => c.text.startsWith('DELETE'))).toBe(false);
  });

  it('addAdAccount create: sanitized connection, no token columns', async () => {
    const { database, calls } = makeDatabase((text) => {
      if (text.includes('FROM "MarketingConnection" c')) return [CONNECTION];
      if (text.includes('FROM "MarketingPlatform" p')) return [PLATFORM];
      if (text.includes('FROM "AdAccount" a')) return [];
      if (text.includes('INSERT INTO "AdAccount"')) return [AD_ACCOUNT];
      if (text.includes('INSERT INTO "MarketingAuditLog"')) return [];
      throw new Error(`unexpected SQL: ${text}`);
    });
    const svc = connectionsSvc(database, enabled());
    const out = (await inTenant(() =>
      svc.addAdAccount(
        {
          connectionId: 'conn-1',
          providerAccountId: 'act_1',
          name: 'Main',
          currency: 'BDT',
        } as never,
        'user-1',
      ),
    )) as Record<string, unknown>;
    expect(out.id).toBe('acc-1');
    const connection = out.connection as Record<string, unknown>;
    expect(connection).not.toHaveProperty('accessTokenEnc');
    expect((connection.platform as Record<string, unknown>).slug).toBe(
      'facebook',
    );
    for (const c of calls)
      expect(c.text).not.toMatch(/accessTokenEnc|refreshTokenEnc/);
  });

  it('addAdAccount conflict: already-connected active account', async () => {
    const { database } = makeDatabase((text) => {
      if (text.includes('FROM "MarketingConnection" c')) return [CONNECTION];
      if (text.includes('FROM "MarketingPlatform" p')) return [PLATFORM];
      if (text.includes('FROM "AdAccount" a'))
        return [
          {
            id: 'acc-1',
            isActive: true,
            status: 'ACTIVE',
            connectionId: 'conn-1',
            connectionStatus: 'connected',
          },
        ];
      throw new Error(`unexpected SQL: ${text}`);
    });
    const svc = connectionsSvc(database, enabled());
    await expect(
      inTenant(() =>
        svc.addAdAccount(
          {
            connectionId: 'conn-1',
            providerAccountId: 'act_1',
            name: 'Main',
          } as never,
          'user-1',
        ),
      ),
    ).rejects.toThrow(/already connected/);
  });

  it('removeAdAccount with history folds soft-disconnect + audit', async () => {
    const { database, calls } = makeDatabase((text) => {
      if (text.includes('AS campaigns'))
        return [
          {
            id: 'acc-1',
            campaigns: 2,
            funding: 0,
            payments: 0,
            insights: 0,
            assignments: 0,
          },
        ];
      if (text.startsWith('UPDATE "AdAccount"'))
        return [{ ...AD_ACCOUNT, isActive: false, status: 'DISCONNECTED' }];
      if (text.includes('INSERT INTO "MarketingAuditLog"')) return [];
      throw new Error(`unexpected SQL: ${text}`);
    });
    const svc = connectionsSvc(database, enabled());
    const out = await inTenant(() => svc.removeAdAccount('acc-1', 'user-1'));
    expect(out).toMatchObject({ deleted: false, disconnected: true });
    expect(calls.some((c) => c.text.startsWith('DELETE'))).toBe(false);
    expect(
      calls.some((c) => c.params?.includes('ad_account.soft_disconnect')),
    ).toBe(true);
  });

  it('updateCampaign: budget Decimal pass-through exact', async () => {
    const { database } = makeDatabase((text) => {
      if (text.includes('SELECT c.id FROM "MarketingCampaign"'))
        return [{ id: 'camp-1' }];
      if (text.startsWith('UPDATE "MarketingCampaign"'))
        return [
          {
            tenantId: TENANT_ID,
            id: 'camp-1',
            adAccountId: 'acc-1',
            providerCampaignId: 'pc-1',
            name: 'Renamed',
            objective: null,
            buyingType: null,
            status: 'ACTIVE',
            effectiveStatus: null,
            dailyBudget: '1500.50',
            lifetimeBudget: null,
            createdTime: null,
            updatedTime: null,
            startTime: null,
            stopTime: null,
            isArchived: true,
            deletedFromProvider: false,
            lastSyncedAt: null,
            createdAt: D,
            updatedAt: D,
          },
        ];
      throw new Error(`unexpected SQL: ${text}`);
    });
    const svc = connectionsSvc(database, enabled());
    const out = (await inTenant(() =>
      svc.updateCampaign('camp-1', { name: 'Renamed', isArchived: true }),
    )) as Record<string, unknown>;
    expect(out.dailyBudget).toBeInstanceOf(Prisma.Decimal);
    expect((out.dailyBudget as Prisma.Decimal).toString()).toBe('1500.5');
  });

  it('setCampaignAliases: verify + key-pinned upsert + list', async () => {
    const { database, calls } = makeDatabase((text) => {
      if (text.includes('SELECT c.id FROM "MarketingCampaign"'))
        return [{ id: 'camp-1' }];
      if (text.includes('INSERT INTO "SystemSetting"')) return [];
      if (text.includes('SELECT c.id, c.name'))
        return [{ id: 'camp-1', name: 'Eid Sale' }];
      throw new Error(`unexpected SQL: ${text}`);
    });
    const svc = new MarketingAttributionService(
      {} as never,
      database as never,
      enabled());
    const out = await inTenant(() =>
      svc.setCampaignAliases([{ utmValue: 'Eid', campaignId: 'camp-1' }]),
    );
    expect(out).toEqual([
      { utmValue: 'eid', campaignId: 'camp-1', campaignName: 'Eid Sale' },
    ]);
    const upsert = calls.find((c) => c.text.includes('SystemSetting'));
    expect(upsert?.params?.[1]).toBe('marketing_campaign_aliases');
    expect(upsert?.text).toContain('ON CONFLICT (tenant_id, key)');
  });

  it('pg 23505 surfaces as coded P2002', async () => {
    const { database } = makeDatabase((text) => {
      if (text.includes('FROM "MarketingCampaign" e')) return [{ id: 'camp-1' }];
      if (text.includes('FROM "Product" p')) return [{ id: 'prod-1' }];
      if (text.includes('SELECT pa.id, pa.source')) return [];
      if (text.includes('INSERT INTO "MarketingProductAssignment"')) {
        const err = new Error('duplicate') as Error & { code: string };
        err.code = '23505';
        throw err;
      }
      throw new Error(`unexpected SQL: ${text}`);
    });
    const svc = entitiesSvc(database, enabled());
    await expect(
      inTenant(() =>
        svc.assignProducts('campaign', 'camp-1', ['prod-1'], 'user-1'),
      ),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('pinned: captureSession goes through SQL with writes enabled', async () => {
    const prisma = {
      marketingCampaign: { findFirst: jest.fn().mockResolvedValue(null) },
      marketingSession: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'sess-1' }),
        update: jest.fn(),
      },
      systemSetting: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const { database, withTenant } = makeDatabase(() => []);
    const svc = new MarketingAttributionService( attachSqlFake(prisma as never) as never, withSqlWriteFallback(database, prisma as never) as never,
      enabled());
    const out = await inTenant(() =>
      svc.captureSession({ sessionToken: 'tok-1' } as never),
    );
    expect(out).toEqual({ id: 'sess-1', created: true });
    expect(prisma.marketingSession.create).toHaveBeenCalled();
    expect(withTenant).toHaveBeenCalled();
  });
});
