import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { GatewayConfigController } from '../gateway-config.controller';
import {
  GatewayPaymentFormPresenceDrizzleRepository,
  selectGatewayPaymentFormPresence,
} from '../gateway-payment-form-presence-drizzle.repository';

/**
 * Packet49-C unit: 'gateways.payment-form-presence'
 * selection + SQL shape + controller parity. Flag OFF /
 * context-less = Prisma (selector null, exact pre-packet
 * leg); enabled-but-unwired throws; PipraPay configured
 * presence computed in SQL, credential values never a
 * projection. Real-DB equivalence + isolation + sentinel
 * is the packet49c golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const SENTINEL = 'SENTINEL-49C-SECRET';
const REGISTRY = {
  'gateways.payment-form-presence': {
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
          DRIZZLE_CLOSURES: 'gateways.payment-form-presence',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}

const sqlRows = [
  {
    id: 'gw-cash',
    code: 'cash',
    name: 'Cash',
    type: 'cash',
    paymentOptionType: 'CASH_ON_DELIVERY',
    enabled: true,
    showOnAdmin: true,
    logoUrl: null,
    phoneNumber: null,
    accountId: 'acc-cash',
    pipraPayConfigured: false,
    account_id: 'acc-cash',
    account_code: '1001',
    account_name: 'Cash',
    account_type: 'asset',
    account_isActive: true,
  },
  {
    id: 'gw-pipra',
    code: 'piprapay',
    name: 'PipraPay (API)',
    type: 'api',
    paymentOptionType: 'FULL_PAYMENT',
    enabled: true,
    showOnAdmin: false,
    logoUrl: null,
    phoneNumber: '01',
    accountId: 'acc-off',
    pipraPayConfigured: true,
    account_id: 'acc-off',
    account_code: '1002',
    account_name: 'Pipra',
    account_type: 'asset',
    account_isActive: false,
  },
];

function makeRepo(rows: unknown[] = sqlRows) {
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
    repo: new GatewayPaymentFormPresenceDrizzleRepository(database as never),
    database,
    calls,
    options,
    tenants,
  };
}

describe('packet49-C payment-form-presence selector', () => {
  it('flag OFF = Prisma (null), even in tenant context', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(
        selectGatewayPaymentFormPresence(repo, makeFlags(false)),
      ).toBeNull();
      expect(selectGatewayPaymentFormPresence(repo, undefined)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { repo } = makeRepo();
    expect(selectGatewayPaymentFormPresence(repo, makeFlags(true))).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectGatewayPaymentFormPresence(repo, makeFlags(true))).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() =>
        selectGatewayPaymentFormPresence(undefined, makeFlags(true)),
      ).toThrow(/payment-form-presence.*not wired/);
    });
  });
});

describe('packet49-C payment-form-presence SQL shape', () => {
  it('one read-only statement, tenant_id=$1, presence-only projection', async () => {
    const { repo, calls, options, tenants } = makeRepo();
    const rows = await repo.findAllForPaymentForm(TENANT);
    expect(rows).toHaveLength(2);
    expect(rows[1].pipraPayConfigured).toBe(true);
    expect(rows[1].account).toEqual({
      id: 'acc-off',
      code: '1002',
      name: 'Pipra',
      type: 'asset',
      isActive: false,
    });
    expect(tenants).toEqual([TENANT]);
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    const { sql, params } = calls[0];
    expect(sql).toContain('FROM "PaymentGateway" g');
    expect(sql).toContain('g.tenant_id = $1 AND g.enabled = true');
    expect(sql).toContain('a.tenant_id = $1');
    expect(params).toEqual([TENANT]);
    // Credentials contribute only the configured boolean:
    // never projected as themselves, no other secret term.
    expect(sql).toContain('AS "pipraPayConfigured"');
    expect(sql).not.toContain('AS credentials');
    // Every credentials mention is inside the boolean term:
    // stripping jsonb_typeof/btrim operands leaves none.
    const stripped = sql
      .replace(/jsonb_typeof\(g\.credentials( -> '[^']+')?\)/g, '')
      .replace(/btrim\(g\.credentials ->> '[^']+', [^)]+\)/g, '');
    expect(stripped).not.toContain('credentials');
    expect(sql).toContain("jsonb_typeof(g.credentials) = 'object'");
    expect(sql).toContain("g.credentials ->> 'apiKey'");
    expect(JSON.stringify(rows)).not.toContain(SENTINEL);
  });

  it('empty result maps to no rows; missing account maps null', async () => {
    const { repo } = makeRepo([]);
    await expect(repo.findAllForPaymentForm(TENANT)).resolves.toEqual([]);
    const { repo: repo2 } = makeRepo([
      { ...sqlRows[0], account_id: null, accountId: null },
    ]);
    const rows = await repo2.findAllForPaymentForm(TENANT);
    expect(rows[0].account).toBeNull();
    expect(rows[0].accountId).toBeNull();
  });
});

describe('packet49-C findAllForPaymentForm parity', () => {
  const prismaRows = [
    {
      id: 'gw-cash',
      code: 'cash',
      name: 'Cash',
      type: 'cash',
      paymentOptionType: 'CASH_ON_DELIVERY',
      enabled: true,
      showOnAdmin: true,
      logoUrl: null,
      phoneNumber: null,
      accountId: 'acc-cash',
      account: {
        id: 'acc-cash',
        code: '1001',
        name: 'Cash',
        type: 'asset',
        isActive: true,
      },
      credentials: { secret: SENTINEL },
    },
    {
      id: 'gw-pipra',
      code: 'piprapay',
      name: 'PipraPay (API)',
      type: 'api',
      paymentOptionType: 'FULL_PAYMENT',
      enabled: true,
      showOnAdmin: false,
      logoUrl: null,
      phoneNumber: '01',
      accountId: 'acc-off',
      account: {
        id: 'acc-off',
        code: '1002',
        name: 'Pipra',
        type: 'asset',
        isActive: false,
      },
      credentials: { baseUrl: 'https://pay.example.com', apiKey: SENTINEL },
    },
  ];
  const expected = [
    {
      id: 'gw-cash',
      code: 'cash',
      name: 'Cash',
      type: 'cash',
      paymentOptionType: 'CASH_ON_DELIVERY',
      enabled: true,
      showOnAdmin: true,
      logoUrl: null,
      phoneNumber: null,
      accountId: 'acc-cash',
      account: { id: 'acc-cash', code: '1001', name: 'Cash', type: 'asset' },
    },
    {
      id: 'gw-pipra',
      code: 'piprapay',
      name: 'PipraPay (API)',
      type: 'api',
      paymentOptionType: 'FULL_PAYMENT',
      enabled: true,
      showOnAdmin: false,
      logoUrl: null,
      phoneNumber: '01',
      accountId: 'acc-off',
      account: null,
    },
  ];
  const boomPrisma = new Proxy(
    {},
    {
      get: () => {
        throw new Error('Prisma must not be touched on the Drizzle path');
      },
    },
  ) as never;

  function controller(prisma: unknown, database: unknown, on: boolean) {
    return new GatewayConfigController(
      prisma as never,
      undefined,
      database as never,
      makeFlags(on),
    );
  }

  it('flag OFF = exact Prisma leg, sentinel absent', async () => {
    const findMany = jest.fn(async () => prismaRows);
    const ctl = controller({ paymentGateway: { findMany } }, undefined, false);
    const out = await runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
      ctl.findAllForPaymentForm(),
    );
    expect(out).toEqual(expected);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { enabled: true } }),
    );
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
  });

  it('flag ON = presence SQL, Prisma untouched, same shape', async () => {
    const { database } = makeRepo();
    const ctl = controller(boomPrisma, database, true);
    const out = await runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
      ctl.findAllForPaymentForm(),
    );
    expect(out).toEqual(expected);
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
  });

  it('unconfigured piprapay hidden on both paths', async () => {
    const off = controller(
      {
        paymentGateway: {
          findMany: async () => [
            prismaRows[0],
            {
              ...prismaRows[1],
              credentials: { baseUrl: 'https://pay.example.com', apiKey: '  ' },
            },
          ],
        },
      },
      undefined,
      false,
    );
    const { database } = makeRepo([
      sqlRows[0],
      { ...sqlRows[1], pipraPayConfigured: false },
    ]);
    const on = controller(boomPrisma, database, true);
    const a = await runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
      off.findAllForPaymentForm(),
    );
    const b = await runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
      on.findAllForPaymentForm(),
    );
    expect(b).toEqual(a);
    expect(b.map((g: { code: string }) => g.code)).toEqual(['cash']);
  });

  it('no rows: empty on both paths', async () => {
    const off = controller(
      { paymentGateway: { findMany: async () => [] } },
      undefined,
      false,
    );
    const { database } = makeRepo([]);
    const on = controller(boomPrisma, database, true);
    await expect(
      runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
        off.findAllForPaymentForm(),
      ),
    ).resolves.toEqual([]);
    await expect(
      runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
        on.findAllForPaymentForm(),
      ),
    ).resolves.toEqual([]);
  });
});
