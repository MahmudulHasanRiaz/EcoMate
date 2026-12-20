import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { GatewayConfigController } from '../gateway-config.controller';
import {
  GatewayBankGatewayPresenceDrizzleRepository,
  selectGatewayBankGatewayPresence,
} from '../gateway-bank-gateway-presence-drizzle.repository';

/**
 * Packet57-C unit: 'gateways.bank-gateway-presence'
 * selection + SQL shape + controller parity. Flag OFF /
 * context-less = Prisma (selector null, exact pre-packet
 * requireBankGateway findFirst leg); enabled-but-unwired
 * throws on the probe leg only (after the gateway_manual
 * entitlement assert); stored credentials never a
 * projection, presence boolean in SQL only; probe
 * converts while the Prisma bankAccount legs stay
 * unchanged, a missing bank gateway still throws the
 * same NotFound before any bankAccount leg, and a denied
 * tenant still throws before the probe. Real-DB
 * equivalence + isolation + sentinel is the packet57c
 * golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const SENTINEL = 'SENTINEL-57C-SECRET';
const REGISTRY = {
  // Precedence keys checked before the probe on bank routes.
  'gateways.reads': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'gateways.writes': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'gateways.bank-gateway-presence': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};

function makeFlags(closures: string[]) {
  return new ClosureFlagsService({
    env: (closures.length
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: closures.join(','),
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const ON = () => makeFlags(['gateways.bank-gateway-presence']);
const OFF = () => makeFlags([]);

/** Fake withTenant: each query shifts the next queued row set. */
function makeRepo(queue: unknown[][] = []) {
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
    repo: new GatewayBankGatewayPresenceDrizzleRepository(database as never),
    database,
    calls,
    options,
    tenants,
  };
}

/** Every credentials mention must be presence-only. */
function expectSecretNeverProjected(sql: string) {
  expect(sql).toContain('AS "hasCredentials"');
  expect(sql).not.toContain('AS "credentials"');
  const stripped = sql.replace(
    /\(jsonb_typeof\(COALESCE\(g\.credentials[^]*?AS "hasCredentials"/,
    'AS "hasCredentials"',
  );
  expect(stripped).not.toContain('credentials');
}

describe('packet57-C bank-gateway-presence selector', () => {
  it('flag OFF = Prisma (null), even in tenant context', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectGatewayBankGatewayPresence(repo, OFF())).toBeNull();
      expect(selectGatewayBankGatewayPresence(repo, undefined)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { repo } = makeRepo();
    expect(selectGatewayBankGatewayPresence(repo, ON())).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectGatewayBankGatewayPresence(repo, ON())).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() => selectGatewayBankGatewayPresence(undefined, ON())).toThrow(
        /bank-gateway-presence.*not wired/,
      );
    });
  });
});

describe('packet57-C bank-gateway-presence SQL shape', () => {
  it('one read-only tx, tenant_id=$1, id/code+presence only', async () => {
    const { repo, calls, options, tenants } = makeRepo([
      [{ id: 'gw-bank', code: 'bank', hasCredentials: true }],
    ]);
    const row = await repo.findBankGatewayExistence(TENANT);
    expect(row).toEqual({ id: 'gw-bank', code: 'bank', hasCredentials: true });
    expect(JSON.stringify(row)).not.toContain(SENTINEL);
    expect(tenants).toEqual([TENANT]);
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('SELECT g.id, g.code,');
    expect(calls[0].sql).toContain('FROM "PaymentGateway" g');
    expect(calls[0].sql).toContain('WHERE g.tenant_id = $1 AND g.code = $2');
    expect(calls[0].params).toEqual([TENANT, 'bank']);
    expectSecretNeverProjected(calls[0].sql);
  });

  it('missing gateway = null; empty credentials = presence false', async () => {
    const { repo } = makeRepo([
      [],
      [{ id: 'gw-bank', code: 'bank', hasCredentials: false }],
    ]);
    await expect(repo.findBankGatewayExistence(TENANT)).resolves.toBeNull();
    await expect(repo.findBankGatewayExistence(TENANT)).resolves.toEqual({
      id: 'gw-bank',
      code: 'bank',
      hasCredentials: false,
    });
  });
});

describe('packet57-C controller parity', () => {
  function controller(
    prisma: unknown,
    database: unknown,
    flags: unknown,
    canUse: (feature: string) => boolean = () => true,
  ) {
    return new GatewayConfigController(
      prisma as never,
      { canUse } as never,
      database as never,
      flags as never,
      undefined,
    );
  }
  const inTenant = <T>(fn: () => Promise<T>) =>
    runWithTenant({ tenantId: TENANT, slug: 't' }, fn);
  const probeRow = [{ id: 'gw-bank', code: 'bank', hasCredentials: true }];
  const accountRow = {
    id: 'ba-1',
    gatewayId: 'gw-bank',
    bankName: 'Dutch-Bangla Bank',
    accountHolderName: 'EcoMate Ltd',
    accountNumber: '1234567890',
    branchName: 'Motijheel',
    routingNumber: '090123456',
    accountType: 'SAVINGS',
    isActive: true,
    sortOrder: 0,
  };
  const publicRow = {
    id: 'ba-1',
    bankName: 'Dutch-Bangla Bank',
    accountHolderName: 'EcoMate Ltd',
    accountNumber: '1234567890',
    branchName: 'Motijheel',
    routingNumber: '090123456',
    accountType: 'SAVINGS',
    isActive: true,
    sortOrder: 0,
  };

  it('flag OFF list = exact Prisma legs', async () => {
    const findFirst = jest.fn(async () => ({
      id: 'gw-bank',
      code: 'bank',
      credentials: { apiKey: SENTINEL },
    }));
    const findMany = jest.fn(async () => [accountRow]);
    const { database, calls } = makeRepo();
    const ctrl = controller(
      { paymentGateway: { findFirst }, bankAccount: { findMany } },
      database,
      OFF(),
    );
    const out = await inTenant(() => ctrl.findAllBankAccounts());
    expect(findFirst).toHaveBeenCalledWith({ where: { code: 'bank' } });
    expect(findMany).toHaveBeenCalledWith({
      where: { gatewayId: 'gw-bank' },
      orderBy: { sortOrder: 'asc' },
    });
    expect(out).toEqual([publicRow]);
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
    expect(calls).toHaveLength(0);
  });

  it('flag ON list: probe SQL, Prisma gateway read untouched, bankAccount leg unchanged', async () => {
    const findFirst = jest.fn(async () => {
      throw new Error('Prisma gateway read must not run on probe path');
    });
    const findMany = jest.fn(async () => [accountRow]);
    const { database, calls } = makeRepo([probeRow]);
    const ctrl = controller(
      { paymentGateway: { findFirst }, bankAccount: { findMany } },
      database,
      ON(),
    );
    const out = await inTenant(() => ctrl.findAllBankAccounts());
    expect(findFirst).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0].params).toEqual([TENANT, 'bank']);
    expectSecretNeverProjected(calls[0].sql);
    expect(findMany).toHaveBeenCalledWith({
      where: { gatewayId: 'gw-bank' },
      orderBy: { sortOrder: 'asc' },
    });
    expect(out).toEqual([publicRow]);
  });

  it('flag ON missing gateway = same NotFound before any bankAccount leg', async () => {
    const findMany = jest.fn(async () => [accountRow]);
    const create = jest.fn(async () => accountRow);
    const { database, calls } = makeRepo([[], []]);
    const ctrl = controller(
      {
        paymentGateway: {
          findFirst: jest.fn(async () => {
            throw new Error('Prisma gateway read must not run on probe path');
          }),
        },
        bankAccount: { findMany, create },
      },
      database,
      ON(),
    );
    await expect(inTenant(() => ctrl.findAllBankAccounts())).rejects.toThrow(
      'Bank gateway is not configured yet (run the gateway seed)',
    );
    await expect(
      inTenant(() =>
        ctrl.createBankAccount({
          bankName: 'Dutch-Bangla Bank',
          accountHolderName: 'EcoMate Ltd',
          accountNumber: '1234567890',
          branchName: 'Motijheel',
          routingNumber: '090123456',
          accountType: 'SAVINGS',
        } as never),
      ),
    ).rejects.toThrow(
      'Bank gateway is not configured yet (run the gateway seed)',
    );
    expect(calls).toHaveLength(2);
    expect(findMany).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('flag OFF missing gateway = same NotFound, probe never consulted', async () => {
    const findFirst = jest.fn(async () => null);
    const findMany = jest.fn(async () => [accountRow]);
    const { database, calls } = makeRepo();
    const ctrl = controller(
      { paymentGateway: { findFirst }, bankAccount: { findMany } },
      database,
      OFF(),
    );
    await expect(inTenant(() => ctrl.findAllBankAccounts())).rejects.toThrow(
      'Bank gateway is not configured yet (run the gateway seed)',
    );
    expect(findFirst).toHaveBeenCalledWith({ where: { code: 'bank' } });
    expect(calls).toHaveLength(0);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('flag ON denied tenant = Forbidden before probe or bankAccount leg', async () => {
    const findMany = jest.fn(async () => [accountRow]);
    const { database, calls } = makeRepo([probeRow]);
    const ctrl = controller(
      {
        paymentGateway: {
          findFirst: jest.fn(async () => {
            throw new Error('no probe on denied tenant');
          }),
        },
        bankAccount: { findMany },
      },
      database,
      ON(),
      (feature) => feature !== 'gateway_manual',
    );
    await expect(inTenant(() => ctrl.findAllBankAccounts())).rejects.toThrow(
      /gateway_manual/,
    );
    expect(calls).toHaveLength(0);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('flag ON delete: probe id scopes the unchanged Prisma delete leg', async () => {
    const bankFindFirst = jest.fn(async () => accountRow);
    const del = jest.fn(async () => accountRow);
    const { database, calls } = makeRepo([probeRow]);
    const ctrl = controller(
      {
        paymentGateway: {
          findFirst: jest.fn(async () => {
            throw new Error('Prisma gateway read must not run on probe path');
          }),
        },
        bankAccount: { findFirst: bankFindFirst, delete: del },
      },
      database,
      ON(),
    );
    await expect(inTenant(() => ctrl.deleteBankAccount('ba-1'))).resolves.toEqual(
      { deleted: true },
    );
    expect(calls).toHaveLength(1);
    expect(bankFindFirst).toHaveBeenCalledWith({
      where: { id: 'ba-1', gatewayId: 'gw-bank' },
    });
    expect(del).toHaveBeenCalledWith({ where: { id: 'ba-1' } });
  });
});
