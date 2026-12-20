import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { GatewayConfigController } from '../gateway-config.controller';

/**
 * Packet41-C unit: 'gateways.credential-merge' selection + SQL
 * shape. Flag OFF / context-less = Prisma exactly; enabled-but-
 * unwired throws; the blank=keep merge is computed in SQL so a
 * stored secret value is never selected into JS (sentinel below
 * must appear in no result and no query text — supplied values
 * travel only as bound parameters). Real-DB equivalence +
 * sentinel absence is the packet41c golden spec.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const SENTINEL = 'SENTINEL-STORED-SECRET-41c';
const REGISTRY = {
  'gateways.credential-merge': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
const D = new Date('2026-12-01T10:00:00.000Z');
const gatewayRow = {
  tenantId: TENANT,
  id: 'gw-1',
  code: 'bkash',
  name: 'bKash',
  type: 'manual',
  paymentOptionType: 'FULL_PAYMENT',
  enabled: true,
  mode: 'personal',
  phoneNumber: null,
  accountId: 'acc-1',
  sortOrder: 0,
  staffAutoVerifiedOverride: null,
  editAllowedOverride: null,
  showOnStorefront: true,
  showOnAdmin: true,
  showOnPos: true,
  logoUrl: null,
  createdAt: D,
  updatedAt: D,
  credentialKeys: ['appKey', 'appSecret'],
};

function makeFlags(on: boolean) {
  return new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: 'gateways.credential-merge',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}

function makePrisma() {
  return {
    account: { findFirst: jest.fn(), create: jest.fn() },
    paymentOption: { upsert: jest.fn().mockResolvedValue({}) },
    paymentGateway: {
      create: jest.fn().mockResolvedValue({
        ...gatewayRow,
        credentials: { appSecret: SENTINEL },
      }),
      upsert: jest.fn().mockResolvedValue({
        ...gatewayRow,
        credentials: { appSecret: SENTINEL },
      }),
      findFirst: jest
        .fn()
        .mockResolvedValue({ id: 'gw-1', credentials: { appSecret: SENTINEL } }),
      update: jest.fn().mockResolvedValue({}),
    },
  };
}

type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function make(on: boolean, handler?: Handler) {
  const prisma = makePrisma();
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    if (handler) return handler(text, params);
    if (text.includes('FROM "Account"'))
      return [
        {
          id: 'acc-1',
          code: '1001',
          name: 'Cash',
          type: 'asset',
          isGroup: false,
          isActive: true,
          isSystem: false,
        },
      ];
    if (text.startsWith('SELECT g.id FROM "PaymentGateway"'))
      return [{ id: 'gw-1' }];
    if (text.includes('"PaymentGateway"')) return [{ ...gatewayRow }];
    return [];
  });
  const withTenant = jest.fn(
    async (_t: string, fn: never, _opts?: unknown) =>
      (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
  );
  const controller = new GatewayConfigController(
    prisma as never,
    undefined,
    { withTenant } as never,
    makeFlags(on),
  );
  return { controller, prisma, calls, withTenant };
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);
const dto = {
  name: 'bKash',
  type: 'manual',
  paymentOptionType: 'FULL_PAYMENT',
  enabled: true,
  credentials: { appKey: 'new-key', appSecret: '   ' },
};

describe('packet41-C gateways.credential-merge', () => {
  // createGateway/upsertGateway encrypt credentials via
  // EncryptionService, which throws when APP_ENCRYPTION_KEY is unset.
  let savedKey: string | undefined;
  beforeAll(() => {
    savedKey = process.env.APP_ENCRYPTION_KEY;
    process.env.APP_ENCRYPTION_KEY = 'a'.repeat(64);
  });
  afterAll(() => {
    if (savedKey === undefined) delete process.env.APP_ENCRYPTION_KEY;
    else process.env.APP_ENCRYPTION_KEY = savedKey;
  });

  it('flag OFF stays Prisma and masks the sentinel', async () => {
    const { controller, prisma, withTenant } = make(false);
    const res = await inTenant(() => controller.upsertGateway('bkash', dto));
    expect(prisma.paymentGateway.upsert).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
    expect(JSON.stringify(res)).not.toContain(SENTINEL);
  });

  it('context-less stays Prisma even when enabled', async () => {
    const { controller, prisma, withTenant } = make(true);
    await controller.upsertGateway('bkash', dto);
    expect(prisma.paymentGateway.upsert).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but unwired throws instead of silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const controller = new GatewayConfigController(
      prisma as never,
      undefined,
      undefined,
      makeFlags(true),
    );
    await expect(
      inTenant(() => controller.upsertGateway('bkash', dto)),
    ).rejects.toThrow(/gateways\.credential-merge.*not wired/);
    expect(prisma.paymentGateway.upsert).not.toHaveBeenCalled();
  });

  it('flag ON upsert: merge in SQL, stored values never selected, sentinel absent', async () => {
    const { controller, prisma, calls } = make(true);
    const res = await inTenant(() => controller.upsertGateway('bkash', dto));
    expect(prisma.paymentGateway.upsert).not.toHaveBeenCalled();
    expect(prisma.paymentGateway.findFirst).not.toHaveBeenCalled();
    expect(res.credentialKeys).toEqual(['appKey', 'appSecret']);
    expect(JSON.stringify(res)).not.toContain(SENTINEL);
    expect(res).not.toHaveProperty('credentials');
    for (const c of calls) {
      expect(c.text).not.toContain(SENTINEL);
      // $1 is the tenant on every statement (advisory-lock key embeds it).
      expect(String(c.params?.[0])).toContain(TENANT);
    }
    const update = calls.find((c) => c.text.startsWith('UPDATE "PaymentGateway"'));
    expect(update).toBeDefined();
    // Blank=keep merge computed in PG over the stored column;
    // supplied payload is a bound parameter, never SQL text.
    expect(update!.text).toContain('jsonb_object_agg');
    expect(update!.text).toContain('g.credentials');
    expect(update!.text).not.toContain('new-key');
    // Supplied payload travels as a bound parameter with non-blank
    // values encrypted at rest (enc:v1:); blank stays blank so the
    // SQL merge keeps the stored secret.
    const supplied = update!.params?.find(
      (p): p is string => typeof p === 'string' && p.includes('"appKey"'),
    );
    expect(supplied).toBeDefined();
    expect(supplied).not.toContain('new-key');
    const suppliedCreds = JSON.parse(supplied!);
    expect(suppliedCreds.appKey).toMatch(/^enc:v1:/);
    expect(suppliedCreds.appSecret).toBe('   ');
    // No SELECT returns the credentials column itself.
    for (const c of calls.filter((x) => x.text.startsWith('SELECT'))) {
      expect(c.text).not.toMatch(/SELECT[^;]*\bcredentials\b(?!.*credentialKeys)/);
    }
    // Advisory lock serialises same-code upserts.
    expect(calls.some((c) => c.text.includes('pg_advisory_xact_lock'))).toBe(
      true,
    );
  });

  it('flag ON create: unfiltered credentialKeys SQL + settlement fold when unmapped', async () => {
    const { controller, calls } = make(true, (text) => {
      if (text.includes('INSERT INTO "PaymentGateway"'))
        return [{ ...gatewayRow, accountId: null, credentialKeys: ['appKey', 'blank'] }];
      if (text.includes('FROM "Account"')) return [];
      if (text.includes('INSERT INTO "Account"'))
        return [
          {
            id: 'acc-new',
            code: 'GW-BKASH',
            name: 'bKash Settlement',
            type: 'asset',
            isActive: true,
            isGroup: false,
            isSystem: true,
          },
        ];
      if (text.startsWith('UPDATE "PaymentGateway"')) return [{ id: 'gw-1' }];
      return [];
    });
    const res = await inTenant(() =>
      controller.createGateway({ code: 'bkash', ...dto }),
    );
    expect(res.accountId).toBe('acc-new');
    expect(JSON.stringify(res)).not.toContain(SENTINEL);
    const insert = calls.find((c) =>
      c.text.includes('INSERT INTO "PaymentGateway"'),
    );
    // maskCreated parity: every key, no non-blank filter.
    expect(insert!.text).toContain('"credentialKeys"');
    expect(insert!.text).not.toContain("btrim(value #>> '{}') <> ''");
    // Settlement ensure ran inside the same withTenant tx.
    expect(calls.some((c) => c.text.includes('INSERT INTO "Account"'))).toBe(
      true,
    );
  });

  it('flag ON update present-key discipline: absent accountId/overrides untouched', async () => {
    const { controller, calls } = make(true);
    await inTenant(() => controller.upsertGateway('bkash', dto));
    const update = calls.find((c) => c.text.startsWith('UPDATE "PaymentGateway"'));
    const setClause = update!.text.split(' RETURNING')[0];
    expect(setClause).not.toContain('"accountId" =');
    expect(setClause).not.toContain('staffAutoVerifiedOverride');
    expect(setClause).not.toContain('showOnStorefront');

    const second = make(true);
    await inTenant(() =>
      second.controller.upsertGateway('bkash', {
        ...dto,
        accountId: null,
        staffAutoVerifiedOverride: null,
        showOnPos: false,
      }),
    );
    const update2 = second.calls.find((c) =>
      c.text.startsWith('UPDATE "PaymentGateway"'),
    );
    const setClause2 = update2!.text.split(' RETURNING')[0];
    expect(setClause2).toContain('"accountId" =');
    expect(setClause2).toContain('"staffAutoVerifiedOverride" =');
    expect(setClause2).toContain('"showOnPos" =');
    expect(update2!.params).toContain(false);
  });
});
