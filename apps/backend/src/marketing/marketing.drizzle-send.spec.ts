import { attachSqlFake, withSqlWriteFallback } from './__tests__/sql-fake';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../database/flags';
import { runWithTenant } from '../tenancy/tenant-context';
import { MarketingConnectionsService } from './marketing-connections.service';
import { MarketingEntitiesService } from './marketing-entities.service';

/**
 * Packet30-D dual-path send tests (proposed
 * 'marketing.send-claim', flag OFF): entity on/off, campaign
 * pause/resume, discover apply. Fakes only — golden embedded
 * PG proves the double-send race (DEC-22). Tokens never
 * selected by Drizzle SQL (asserted); token load stays Prisma.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const D = new Date('2026-12-01T10:00:00.000Z');
const REGISTRY = {
  'marketing.send-claim': { owner: 'd', description: 't', expiry: 't' },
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
    DRIZZLE_CLOSURES: 'marketing.send-claim',
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

type Handler = (t: string, p?: unknown[]) => Record<string, unknown>[];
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
const noSecrets = (calls: Array<{ text: string }>) =>
  expect(
    calls.every(
      (c) =>
        // Internal pinned connection load selects ciphertext for
        // decrypt only; claim/finalize/discover SQL must not.
        c.text.includes('FROM "MarketingConnection" a') ||
        (!c.text.includes('accessTokenEnc') &&
          !c.text.includes('refreshTokenEnc')),
    ),
  ).toBe(true);

const CLAIM_ROW = {
  id: 'camp-1',
  name: 'Winter Sale',
  status: 'PAUSED',
  effectiveStatus: 'PAUSED',
  isArchived: false,
  deletedFromProvider: false,
  providerEntityId: '2384345',
  providerParentId: null,
  providerAccountId: 'act_111',
  connectionId: 'conn-1',
  connectionStatus: 'connected',
  platformSlug: 'facebook',
};

function entitiesSvc(handler: Handler, adapterOver: object = {}) {
  const { database, calls, withTenant } = makeDatabase(handler);
  const prisma: any = {
    marketingConnection: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ id: 'conn-1', accessTokenEnc: 'enc:tok' }),
    },
    marketingCampaign: { findFirst: jest.fn(), update: jest.fn() },
    marketingAuditLog: { create: jest.fn() },
  };
  const adapter: any = {
    setEntityStatus: jest.fn().mockResolvedValue(undefined),
    withTokenRefresh: jest.fn(async (_c: any, _g: any, _r: any, fn: any) =>
      fn('tok'),
    ),
    ...adapterOver,
  };
  const service = new MarketingEntitiesService( attachSqlFake(prisma) as never,
    {
      getDecryptedToken: jest.fn(() => ({ token: 'tok' })),
      refreshLongLivedToken: jest.fn(),
    } as never,
    { getAdapter: jest.fn(() => adapter) } as never, withSqlWriteFallback(database, prisma) as never,
    enabled());
  return { service, prisma, adapter, calls, withTenant };
}


describe('marketing.send-claim: setEntityStatus', () => {
  it('claims, sends outside tx, finalizes with audit; no token SQL', async () => {
    const { service, prisma, adapter, calls } = entitiesSvc((text) => {
      if (text.includes('FOR UPDATE OF e')) return [CLAIM_ROW];
      if (text.includes('UPDATE "MarketingCampaign"')) return [{ id: 'camp-1' }];
      return [];
    });
    const res = await inTenant(() =>
      service.setEntityStatus('campaign', 'camp-1', 'ACTIVE', 'u-1'),
    );
    expect(res).toEqual({
      ok: true,
      level: 'campaign',
      id: 'camp-1',
      status: 'ACTIVE',
    });
    expect(adapter.setEntityStatus).toHaveBeenCalledWith(
      'tok',
      'campaign',
      '2384345',
      'ACTIVE',
      { providerAccountId: 'act_111', providerParentId: undefined },
    );
    // Claim is conditional; audit inserted in finalize tx.
    expect(
      calls.some(
        (c) =>
          c.text.includes('status <> $3') && c.text.includes('FOR UPDATE') === false,
      ),
    ).toBe(true);
    expect(
      calls.some((c) => c.text.includes('INSERT INTO "MarketingAuditLog"')),
    ).toBe(true);
    expect(prisma.marketingCampaign.update).not.toHaveBeenCalled();
    expect(prisma.marketingAuditLog.create).not.toHaveBeenCalled();
    noSecrets(calls);
  });

  it('already-target duplicate: ok without second send or audit', async () => {
    const { service, adapter, calls } = entitiesSvc((text) => {
      if (text.includes('FOR UPDATE OF e'))
        return [{ ...CLAIM_ROW, status: 'ACTIVE', effectiveStatus: 'ACTIVE' }];
      return []; // conditional claim flips 0 rows
    });
    const res = await inTenant(() =>
      service.setEntityStatus('campaign', 'camp-1', 'ACTIVE'),
    );
    expect(res.ok).toBe(true);
    expect(adapter.setEntityStatus).not.toHaveBeenCalled();
    expect(
      calls.some((c) => c.text.includes('INSERT INTO "MarketingAuditLog"')),
    ).toBe(false);
  });

  it('provider failure reverts conditionally and rethrows identical', async () => {
    const { service, calls } = entitiesSvc(
      (text) => {
        if (text.includes('FOR UPDATE OF e')) return [CLAIM_ROW];
        if (text.includes('UPDATE "MarketingCampaign"'))
          return [{ id: 'camp-1' }];
        return [];
      },
      {
        withTokenRefresh: jest.fn(async () => {
          throw new Error('provider down');
        }),
      },
    );
    await expect(
      inTenant(() => service.setEntityStatus('campaign', 'camp-1', 'ACTIVE')),
    ).rejects.toThrow('Failed to enable campaign: provider down');
    // claim update + revert update (status = target guard)
    const updates = calls.filter((c) =>
      c.text.includes('UPDATE "MarketingCampaign"'),
    );
    expect(updates).toHaveLength(2);
    expect(updates[1].params).toEqual([
      TENANT_ID,
      'camp-1',
      'PAUSED',
      'PAUSED',
      false,
      'ACTIVE',
    ]);
  });

  it('deleted entity refuses in claim tx, no flip, no send', async () => {
    const { service, adapter, calls } = entitiesSvc((text) =>
      text.includes('FOR UPDATE OF e')
        ? [{ ...CLAIM_ROW, status: 'DELETED', deletedFromProvider: true }]
        : [{ id: 'camp-1' }],
    );
    await expect(
      inTenant(() => service.setEntityStatus('campaign', 'camp-1', 'ACTIVE')),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(adapter.setEntityStatus).not.toHaveBeenCalled();
    expect(
      calls.some((c) => c.text.includes('UPDATE "MarketingCampaign"')),
    ).toBe(false);
  });

  it('missing entity is NotFound; flag off still claims via SQL', async () => {
    const { service } = entitiesSvc(() => []);
    await expect(
      inTenant(() => service.setEntityStatus('adset', 'nope', 'PAUSED')),
    ).rejects.toBeInstanceOf(NotFoundException);

    const { database, withTenant } = makeDatabase((text) => {
      if (text.includes('FOR UPDATE OF e')) return [CLAIM_ROW];
      if (text.includes('UPDATE "MarketingCampaign"')) return [{ id: 'camp-1' }];
      return [];
    });
    const prisma: any = {
      marketingConnection: {
        findFirst: jest.fn().mockResolvedValue({ id: 'conn-1', accessTokenEnc: 'enc:tok' }),
      },
      marketingCampaign: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'camp-1',
          providerCampaignId: '2384345',
          name: 'x',
          status: 'PAUSED',
          isArchived: false,
          deletedFromProvider: false,
          adAccount: {
            providerAccountId: 'act_111',
            connection: {
              id: 'conn-1',
              status: 'connected',
              platform: { slug: 'facebook' },
            },
          },
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      marketingAuditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    const adapter: any = {
      setEntityStatus: jest.fn().mockResolvedValue(undefined),
      withTokenRefresh: jest.fn(async (_c: any, _g: any, _r: any, fn: any) =>
        fn('tok'),
      ),
    };
    const off = new MarketingEntitiesService( attachSqlFake(prisma) as never,
      {
        getDecryptedToken: jest.fn(() => ({ token: 'tok' })),
        refreshLongLivedToken: jest.fn(),
      } as never,
      { getAdapter: jest.fn(() => adapter) } as never, withSqlWriteFallback(database, prisma) as never,
      makeFlags({}));
    await inTenant(() => off.setEntityStatus('campaign', 'camp-1', 'ACTIVE'));
    expect(withTenant).toHaveBeenCalled();
    expect(adapter.setEntityStatus).toHaveBeenCalled();
  });
});

function connectionsSvc(handler: Handler, adapterOver: object = {}) {
  const { database, calls, withTenant } = makeDatabase(handler);
  const prisma: any = {
    marketingConnection: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ id: 'conn-1', accessTokenEnc: 'enc:EAAG-xyz' }),
    },
    marketingCampaign: { findFirst: jest.fn(), update: jest.fn() },
    marketingAuditLog: { create: jest.fn() },
    adAccount: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
  };
  const adapter: any = {
    pauseCampaign: jest.fn().mockResolvedValue(undefined),
    resumeCampaign: jest.fn().mockResolvedValue(undefined),
    listAdAccounts: jest.fn().mockResolvedValue([]),
    ...adapterOver,
  };
  const service = new MarketingConnectionsService( attachSqlFake(prisma) as never,
    {
      encrypt: jest.fn((v: string) => `enc:${v}`),
      decrypt: jest.fn((v: string) => v.replace(/^enc:/, '')),
    } as never,
    { ensureDefaults: jest.fn() } as never,
    { getAdapter: jest.fn(() => adapter), hasAdapter: jest.fn(() => true) } as never,
    undefined,
    { canUse: jest.fn(() => true) } as never, withSqlWriteFallback(database, prisma) as never,
    enabled());
  return { service, prisma, adapter, calls, withTenant };
}

describe('marketing.send-claim: pause/resume + discover', () => {
  it('pause claims (no archived clear), sends, finalizes', async () => {
    const { service, adapter, calls } = connectionsSvc((text) => {
      if (text.includes('FOR UPDATE OF e'))
        return [{ ...CLAIM_ROW, status: 'ACTIVE', effectiveStatus: 'ACTIVE' }];
      if (text.includes('UPDATE "MarketingCampaign"')) return [{ id: 'camp-1' }];
      return [];
    });
    const res = await inTenant(() => service.pauseCampaign('camp-1', 'user-1'));
    expect(res).toEqual({ ok: true, status: 'PAUSED' });
    expect(adapter.pauseCampaign).toHaveBeenCalledWith('EAAG-xyz', '2384345');
    const claim = calls.find((c) => c.text.includes('status <> $3'));
    expect(claim?.text).not.toContain('"isArchived" = false');
    noSecrets(calls);
  });

  it('missing campaign is BadRequest, no send', async () => {
    const { service, adapter } = connectionsSvc(() => []);
    await expect(
      inTenant(() => service.resumeCampaign('nope')),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(adapter.resumeCampaign).not.toHaveBeenCalled();
  });

  it('discover: secret-free read, provider list, one apply tx', async () => {
    const account = {
      tenantId: TENANT_ID,
      id: 'acc-1',
      connectionId: 'conn-1',
      businessId: null,
      providerAccountId: 'act_111',
      name: 'Main',
      currency: 'BDT',
      timezone: 'Asia/Dhaka',
      status: 'ACTIVE',
      isActive: true,
      defaultPaymentAccountId: null,
      lastSyncAt: null,
      lastError: null,
      createdAt: D,
      updatedAt: D,
    };
    const { service, adapter, calls, prisma } = connectionsSvc(
      (text) => {
        if (text.includes('FROM "MarketingConnection" c'))
          return [{ id: 'conn-1', status: 'connected', platformSlug: 'facebook' }];
        if (text.includes('FOR UPDATE OF a')) return [];
        if (text.includes('INSERT INTO "AdAccount"')) return [account];
        return [];
      },
      {
        listAdAccounts: jest.fn().mockResolvedValue([
          {
            id: 'act_111',
            name: 'Main',
            currency: 'BDT',
            timezone_name: 'Asia/Dhaka',
            account_status: 1,
          },
          { id: 'act_bad', name: 'Bad', currency: undefined },
        ]),
      },
    );
    const res = await inTenant(() =>
      service.discoverAdAccounts({ connectionId: 'conn-1' }),
    );
    expect(res.discovered).toBe(1);
    expect(res.adAccounts[0].currency).toBe('BDT');
    expect(adapter.listAdAccounts).toHaveBeenCalledWith('EAAG-xyz');
    expect(
      calls.some((c) => c.text.includes('ON CONFLICT (tenant_id, "providerAccountId")')),
    ).toBe(true);
    expect(prisma.adAccount.create).not.toHaveBeenCalled();
    noSecrets(calls);
  });

  it('enabled but unwired throws, no Prisma fallback', async () => {
    const service = new MarketingConnectionsService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      enabled());
    await expect(
      inTenant(() => service.pauseCampaign('camp-1')),
    ).rejects.toThrow('marketing.send-claim');
  });
});
