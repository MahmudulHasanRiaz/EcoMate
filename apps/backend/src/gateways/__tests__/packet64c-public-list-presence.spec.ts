import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { GatewayConfigController } from '../gateway-config.controller';
import {
  GatewayPublicListPresenceDrizzleRepository,
  selectGatewayPublicListPresence,
} from '../gateway-public-list-presence-drizzle.repository';

/**
 * Packet64-C unit: 'gateways.public-list-presence'
 * selection + SQL shape + controller parity. Flag OFF /
 * context-less = Prisma (selector null, exact pre-packet
 * findAll leg); enabled-but-unwired throws; PipraPay
 * configured presence computed in SQL, credential values
 * never a projection. Real-DB equivalence + isolation +
 * sentinel is the packet64c golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const SENTINEL = 'SENTINEL-64C-SECRET';
const REGISTRY = {
  'gateways.public-list-presence': {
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
          DRIZZLE_CLOSURES: 'gateways.public-list-presence',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const GW_ROWS = [
  {
    id: 'gw-bank',
    code: 'bank',
    name: 'Bank Transfer',
    type: 'manual',
    paymentOptionType: 'FULL_PAYMENT',
    paymentOptionName: 'Full Payment',
    enabled: true,
    mode: 'personal',
    phoneNumber: null,
    logoUrl: null,
    pipraPayConfigured: false,
  },
  {
    id: 'gw-pipra',
    code: 'piprapay',
    name: 'PipraPay (API)',
    type: 'api',
    paymentOptionType: 'FULL_PAYMENT',
    paymentOptionName: 'Full Payment',
    enabled: true,
    mode: 'production',
    phoneNumber: null,
    logoUrl: null,
    pipraPayConfigured: true,
  },
  {
    id: 'gw-pipra-off',
    code: 'piprapay',
    name: 'PipraPay unconfigured',
    type: 'api',
    paymentOptionType: 'FULL_PAYMENT',
    paymentOptionName: null,
    enabled: true,
    mode: 'production',
    phoneNumber: null,
    logoUrl: null,
    pipraPayConfigured: false,
  },
];
const BANK_ROWS = [
  {
    id: 'ba-1',
    gatewayId: 'gw-bank',
    bankName: 'Bank',
    accountHolderName: 'Holder',
    accountNumber: '123',
    branchName: 'Branch',
    routingNumber: '456',
    accountType: 'SAVINGS',
    isActive: true,
    sortOrder: 0,
  },
];
function makeRepo(queue: unknown[][] = [GW_ROWS, BANK_ROWS]) {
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
          return queue.length > 0 ? queue.shift()! : [];
        },
      });
    },
  };
  return {
    repo: new GatewayPublicListPresenceDrizzleRepository(database as never),
    database,
    calls,
    options,
    tenants,
  };
}
function expectSecretNeverProjected(sql: string) {
  expect(sql).toContain('AS "pipraPayConfigured"');
  expect(sql).not.toContain('AS credentials');
  expect(sql).not.toContain('g.credentials,');
  expect(sql).not.toContain('SELECT g.*');
  // credentials only inside the configured boolean.
  const stripped = sql.replace(
    /\(jsonb_typeof\(g\.credentials\)[\s\S]*?AS "pipraPayConfigured"/,
    'AS "pipraPayConfigured"',
  );
  expect(stripped).not.toContain('credentials');
  expect(stripped).not.toContain('apiKey');
  expect(stripped).not.toContain('baseUrl');
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

describe('packet64-C public-list-presence selector', () => {
  it('flag OFF = Prisma (null), even in tenant context', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectGatewayPublicListPresence(repo, makeFlags(false))).toBeNull();
      expect(selectGatewayPublicListPresence(repo, undefined)).toBeNull();
    });
  });
  it('context-less stays Prisma even with flag ON', () => {
    const { repo } = makeRepo();
    expect(selectGatewayPublicListPresence(repo, makeFlags(true))).toBeNull();
  });
  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectGatewayPublicListPresence(repo, makeFlags(true))).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() =>
        selectGatewayPublicListPresence(undefined, makeFlags(true)),
      ).toThrow(/public-list-presence.*not wired/);
    });
  });
});

describe('packet64-C public-list-presence SQL shape', () => {
  it('storefront: one read-only tx, tenant_id=$1, option-enabled + presence only', async () => {
    const { repo, calls, options, tenants } = makeRepo();
    const rows = await repo.findAllPublic(TENANT, false);
    expect(rows).toHaveLength(3);
    expect(rows[0].bankAccounts).toEqual([
      {
        id: 'ba-1',
        bankName: 'Bank',
        accountHolderName: 'Holder',
        accountNumber: '123',
        branchName: 'Branch',
        routingNumber: '456',
        accountType: 'SAVINGS',
        isActive: true,
        sortOrder: 0,
      },
    ]);
    expect(rows[2].paymentOptionName).toBeUndefined();
    expect(JSON.stringify(rows)).not.toContain(SENTINEL);
    expect(tenants).toEqual([TENANT]);
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[0].sql).toContain('FROM "PaymentGateway" g');
    expect(calls[0].sql).toContain(
      'LEFT JOIN "PaymentOption" o ON o.tenant_id = $1 AND o.type = g."paymentOptionType"',
    );
    expect(calls[0].sql).toContain(
      'WHERE g.tenant_id = $1 AND g.enabled = true AND g."showOnStorefront" = true AND o.enabled = true',
    );
    expect(calls[0].sql).toContain('ORDER BY g."sortOrder" ASC, g.id ASC');
    expect(calls[0].params).toEqual([TENANT]);
    expectSecretNeverProjected(calls[0].sql);
    expect(calls[1].sql).toContain('FROM "BankAccount"');
    expect(calls[1].sql).toContain(
      'WHERE tenant_id = $1 AND "isActive" = true AND "gatewayId" = ANY($2)',
    );
    expect(calls[1].params).toEqual([
      TENANT,
      ['gw-bank', 'gw-pipra', 'gw-pipra-off'],
    ]);
    expect(calls[1].sql).not.toContain('credentials');
  });
  it('pos: showOnPos only, no paymentOption.enabled narrowing (D7)', async () => {
    const { repo, calls } = makeRepo();
    await repo.findAllPublic(TENANT, true);
    expect(calls[0].sql).toContain('g."showOnPos" = true');
    expect(calls[0].sql).not.toContain('o.enabled');
    expect(calls[0].sql).not.toContain('showOnStorefront');
  });
  it('no gateways = no bank-account query', async () => {
    const { repo, calls } = makeRepo([[]]);
    await expect(repo.findAllPublic(TENANT, false)).resolves.toEqual([]);
    expect(calls).toHaveLength(1);
  });
});

describe('packet64-C controller parity', () => {
  function controller(prisma: any, database: any, on: boolean) {
    return new GatewayConfigController(
      prisma,
      undefined,
      database,
      makeFlags(on),
    );
  }
  const prismaRow = (over: any = {}) => ({
    id: 'gw-bank',
    code: 'bank',
    name: 'Bank Transfer',
    type: 'manual',
    paymentOptionType: 'FULL_PAYMENT',
    paymentOption: { name: 'Full Payment' },
    enabled: true,
    mode: 'personal',
    phoneNumber: null,
    logoUrl: null,
    credentials: { apiKey: SENTINEL },
    bankAccounts: BANK_ROWS,
    ...over,
  });

  it('flag OFF = exact Prisma findMany leg, response stripped', async () => {
    const findMany = jest.fn(async () => [prismaRow()]);
    const prisma = { paymentGateway: { findMany } };
    const { database, calls } = makeRepo();
    const out: any = await inTenant(() =>
      controller(prisma, database, false).findAll(undefined),
    );
    expect(findMany).toHaveBeenCalledWith({
      where: {
        enabled: true,
        showOnStorefront: true,
        paymentOption: { enabled: true },
      },
      orderBy: { sortOrder: 'asc' },
      include: {
        paymentOption: true,
        bankAccounts: {
          where: { isActive: true },
          orderBy: { sortOrder: 'asc' },
        },
      },
    });
    expect(calls).toHaveLength(0);
    expect(out).toEqual([
      {
        id: 'gw-bank',
        code: 'bank',
        name: 'Bank Transfer',
        type: 'manual',
        paymentOptionType: 'FULL_PAYMENT',
        paymentOptionName: 'Full Payment',
        enabled: true,
        mode: 'personal',
        phoneNumber: null,
        logoUrl: null,
        bankAccounts: BANK_ROWS.map(({ gatewayId, ...rest }) => rest),
      },
    ]);
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
  });

  it('flag ON: presence SQL, zero Prisma, unconfigured piprapay hidden', async () => {
    const findMany = jest.fn(async () => {
      throw new Error('Prisma leg must not run when flag ON');
    });
    const prisma = { paymentGateway: { findMany } };
    const { database, calls } = makeRepo();
    const out: any = await inTenant(() =>
      controller(prisma, database, true).findAll(undefined),
    );
    expect(findMany).not.toHaveBeenCalled();
    expect(calls).toHaveLength(2);
    expectSecretNeverProjected(calls[0].sql);
    // gw-pipra-off (pipraPayConfigured=false) filtered by
    // the shared gatewayVisible, exactly as Prisma path.
    expect(out.map((g: any) => g.id)).toEqual(['gw-bank', 'gw-pipra']);
    expect(out[0].paymentOptionName).toBe('Full Payment');
    expect(out[0].bankAccounts).toHaveLength(1);
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
    expect(JSON.stringify(out)).not.toContain('pipraPayConfigured');
    expect(JSON.stringify(out)).not.toContain('credentials');
  });

  it('flag ON pos surface passes isPos through', async () => {
    const prisma = {
      paymentGateway: {
        findMany: jest.fn(async () => {
          throw new Error('Prisma leg must not run when flag ON');
        }),
      },
    };
    const { database, calls } = makeRepo();
    await inTenant(() => controller(prisma, database, true).findAll('pos'));
    expect(calls[0].sql).toContain('g."showOnPos" = true');
  });

  it('context-less flag ON stays Prisma (public-route pin)', async () => {
    const findMany = jest.fn(async () => [prismaRow()]);
    const prisma = { paymentGateway: { findMany } };
    const { database, calls } = makeRepo();
    const out: any = await controller(prisma, database, true).findAll(
      undefined,
    );
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
    expect(out).toHaveLength(1);
  });
});
