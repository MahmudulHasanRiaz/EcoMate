import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CourierManagerController } from '../courier-manager.controller';
import {
  CourierWebhookStatusPresenceDrizzleRepository,
  selectCourierWebhookStatusPresence,
} from '../courier-webhook-status-presence-drizzle.repository';

/**
 * Packet48-C unit: 'courier-manager.webhook-status-presence'
 * selection + SQL shape + controller parity. Flag OFF /
 * context-less = Prisma (selector null, exact pre-packet
 * leg); enabled-but-unwired throws; presence computed in
 * SQL, secret value never a projection. Real-DB
 * equivalence + isolation + sentinel is the packet48c
 * golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const SENTINEL = 'SENTINEL-48C-SECRET';
const REGISTRY = {
  'courier-manager.webhook-status-presence': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};

function makeFlags(on: boolean) {
  return new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: 'courier-manager.webhook-status-presence',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}

const presenceRows = [
  { courier: 'steadfast', hasSecret: true },
  { courier: 'pathao', hasSecret: false },
  { courier: 'redx', hasSecret: false },
  { courier: 'carrybee', hasSecret: true },
  { courier: 'unknownco', hasSecret: true },
];

function makeRepo(rows: unknown[] = presenceRows) {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const options: unknown[] = [];
  const tenants: string[] = [];
  const database = {
    withTenant: async (
      tenantId: string,
      fn: (tx: {
        query: (sql: string, params?: unknown[]) => Promise<unknown[]>;
      }) => Promise<unknown>,
      opts?: unknown,
    ) => {
      tenants.push(tenantId);
      options.push(opts);
      return fn({
        query: async (sql: string, params?: unknown[]) => {
          calls.push({ sql, params });
          return rows;
        },
      });
    },
  };
  return {
    repo: new CourierWebhookStatusPresenceDrizzleRepository(database as never),
    database,
    calls,
    options,
    tenants,
  };
}

describe('packet48-C webhook-status-presence selector', () => {
  it('flag OFF = Prisma (null), even in tenant context', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectCourierWebhookStatusPresence(repo, makeFlags(false))).toBeNull();
      expect(selectCourierWebhookStatusPresence(repo, undefined)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { repo } = makeRepo();
    expect(selectCourierWebhookStatusPresence(repo, makeFlags(true))).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectCourierWebhookStatusPresence(repo, makeFlags(true))).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() =>
        selectCourierWebhookStatusPresence(undefined, makeFlags(true)),
      ).toThrow(/webhook-status-presence.*not wired/);
    });
  });
});

describe('packet48-C webhook-status-presence SQL shape', () => {
  it('one read-only statement, tenant_id=$1, presence-only projection', async () => {
    const { repo, calls, options, tenants } = makeRepo();
    const rows = await repo.webhookSecretPresence(TENANT);
    expect(rows).toEqual(presenceRows);
    expect(tenants).toEqual([TENANT]);
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    const { sql, params } = calls[0];
    expect(sql).toContain('FROM "CourierCredentials"');
    expect(sql).toContain('WHERE tenant_id = $1');
    expect(params).toEqual([TENANT]);
    // Secret column contributes only the btrim presence term:
    // projected as the hasSecret boolean, never as itself,
    // and no other credential column is referenced.
    expect(sql).toContain(`AS "hasSecret"`);
    expect(sql).not.toContain(`AS "webhookSecret"`);
    expect(sql).toMatch(
      /^SELECT courier, \(btrim\(COALESCE\("webhookSecret", ''\), .*\) <> ''\) AS "hasSecret" FROM /,
    );
    for (const col of [
      'apiKey',
      'secretKey',
      'password',
      'clientSecret',
      'pathaoIntegrationSecret',
      'credentials',
    ]) {
      expect(sql).not.toContain(col);
    }
    expect(JSON.stringify(rows)).not.toContain(SENTINEL);
  });

  it('empty result maps to no rows', async () => {
    const { repo } = makeRepo([]);
    await expect(repo.webhookSecretPresence(TENANT)).resolves.toEqual([]);
  });
});

describe('packet48-C getWebhookStatus parity', () => {
  const prismaRows = [
    { courier: 'steadfast', webhookSecret: SENTINEL },
    { courier: 'pathao', webhookSecret: '   ' },
    { courier: 'redx', webhookSecret: '' },
    { courier: 'carrybee', webhookSecret: ` ${SENTINEL}-2 ` },
    { courier: 'unknownco', webhookSecret: SENTINEL },
  ];
  const expected = {
    steadfast: { configured: true },
    pathao: { configured: false },
    redx: { configured: false },
    carrybee: { configured: true },
  };
  const boomPrisma = new Proxy(
    {},
    {
      get: () => {
        throw new Error('Prisma must not be touched on the Drizzle path');
      },
    },
  ) as never;
  const savedEnv = process.env['REDX_WEBHOOK_SECRET'];
  beforeEach(() => {
    delete process.env['REDX_WEBHOOK_SECRET'];
  });
  afterAll(() => {
    if (savedEnv === undefined) delete process.env['REDX_WEBHOOK_SECRET'];
    else process.env['REDX_WEBHOOK_SECRET'] = savedEnv;
  });

  function controller(
    prisma: unknown,
    database: unknown,
    on: boolean,
    sets?: unknown,
  ) {
    return new CourierManagerController(
      {} as never,
      {} as never,
      prisma as never,
      {} as never,
      {} as never,
      sets as never,
      undefined,
      undefined,
      database as never,
      makeFlags(on),
    );
  }

  it('flag OFF = exact Prisma leg, sentinel absent', async () => {
    const findMany = jest.fn(async () => prismaRows);
    const ctl = controller({ courierCredentials: { findMany } }, undefined, false);
    const out = await runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
      ctl.getWebhookStatus(),
    );
    expect(out).toEqual(expected);
    expect(findMany).toHaveBeenCalledWith({
      select: { courier: true, webhookSecret: true },
    });
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
  });

  it('flag ON = presence SQL, Prisma untouched, same shape', async () => {
    const { database } = makeRepo();
    const ctl = controller(boomPrisma, database, true);
    const out = await runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
      ctl.getWebhookStatus(),
    );
    expect(out).toEqual(expected);
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
  });

  it('steadfast set leg + redx env fallback stay shared on flag ON', async () => {
    process.env['REDX_WEBHOOK_SECRET'] = ' env-secret ';
    const { database } = makeRepo([
      { courier: 'steadfast', hasSecret: false },
      { courier: 'redx', hasSecret: false },
    ]);
    const sets = { listSets: async () => [{ hasWebhook: true }] };
    const ctl = controller(boomPrisma, database, true, sets);
    const out = await runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
      ctl.getWebhookStatus(),
    );
    expect(out).toEqual({
      steadfast: { configured: true },
      pathao: { configured: false },
      redx: { configured: true },
      carrybee: { configured: false },
    });
  });

  it('no rows: all unconfigured on both paths', async () => {
    const off = controller(
      { courierCredentials: { findMany: async () => [] } },
      undefined,
      false,
    );
    const { database } = makeRepo([]);
    const on = controller(boomPrisma, database, true);
    const none = {
      steadfast: { configured: false },
      pathao: { configured: false },
      redx: { configured: false },
      carrybee: { configured: false },
    };
    await expect(
      runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
        off.getWebhookStatus(),
      ),
    ).resolves.toEqual(none);
    await expect(
      runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
        on.getWebhookStatus(),
      ),
    ).resolves.toEqual(none);
  });
});
