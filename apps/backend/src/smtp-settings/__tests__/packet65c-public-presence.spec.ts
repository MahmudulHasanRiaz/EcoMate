import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { SmtpSettingsService } from '../smtp-settings.service';
import {
  SmtpPublicPresenceDrizzleRepository,
  selectSmtpPublicPresence,
} from '../smtp-public-presence-drizzle.repository';

/**
 * Packet65-C unit: 'smtp-settings.public-presence'
 * selection + SQL shape + service parity. Flag OFF /
 * context-less / mismatched = Prisma resolve leg;
 * enabled-but-unwired throws; hasPassword presence
 * computed in SQL, ciphertext never a projection;
 * missing-row / absent-password falls through to
 * resolve() (create + legacy migration unchanged).
 * Real-DB equivalence + isolation + sentinel is the
 * packet65c golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-8888-4777-8666-555555555555';
const SENTINEL = 'SENTINEL-65C-CIPHERTEXT';
const REGISTRY = {
  // resolve() fallback checks this key; never enabled here.
  'smtp-settings.secret': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'smtp-settings.public-presence': {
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
          DRIZZLE_CLOSURES: 'smtp-settings.public-presence',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const PUBLIC_ROW = {
  mode: 'BYO',
  enabled: true,
  host: 'mail.example.com',
  port: 465,
  username: 'sender@example.com',
  hasPassword: true,
  encryption: 'SSL',
  fromEmail: 'from@example.com',
  fromName: 'Shop',
};
function makeRepo(queue: unknown[][] = [[PUBLIC_ROW]]) {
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
    repo: new SmtpPublicPresenceDrizzleRepository(database as never),
    database,
    calls,
    options,
    tenants,
  };
}
function expectSecretNeverProjected(sql: string) {
  expect(sql).toContain(
    '("passwordEncrypted" IS NOT NULL AND "passwordEncrypted" <> \'\') AS "hasPassword"',
  );
  expect(sql).not.toContain('AS "passwordEncrypted"');
  expect(sql).not.toContain('SELECT *');
  // passwordEncrypted only inside the presence boolean.
  const stripped = sql.replace(
    /\("passwordEncrypted" IS NOT NULL AND "passwordEncrypted" <> ''\) AS "hasPassword"/,
    'AS "hasPassword"',
  );
  expect(stripped).not.toContain('passwordEncrypted');
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

describe('packet65-C public-presence selector', () => {
  it('flag OFF = Prisma (null), even in tenant context', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(
        selectSmtpPublicPresence(repo, makeFlags(false), TENANT),
      ).toBeNull();
      expect(selectSmtpPublicPresence(repo, undefined, TENANT)).toBeNull();
    });
  });
  it('context-less and mismatched tenant stay Prisma even flag ON', () => {
    const { repo } = makeRepo();
    expect(selectSmtpPublicPresence(repo, makeFlags(true), TENANT)).toBeNull();
    runWithTenant({ tenantId: OTHER, slug: 't' }, () => {
      expect(
        selectSmtpPublicPresence(repo, makeFlags(true), TENANT),
      ).toBeNull();
    });
  });
  it('flag ON + matching context selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectSmtpPublicPresence(repo, makeFlags(true), TENANT)).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() =>
        selectSmtpPublicPresence(undefined, makeFlags(true), TENANT),
      ).toThrow(/public-presence.*not wired/);
    });
  });
});

describe('packet65-C public-presence SQL shape', () => {
  it('one read-only tx, tenant_id=$1, presence boolean only', async () => {
    const { repo, calls, options, tenants } = makeRepo();
    const row = await repo.findPublicPresence(TENANT);
    expect(row).toEqual(PUBLIC_ROW);
    expect(JSON.stringify(row)).not.toContain(SENTINEL);
    expect(tenants).toEqual([TENANT]);
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('FROM "SmtpConfig" WHERE tenant_id = $1');
    expect(calls[0].params).toEqual([TENANT]);
    expectSecretNeverProjected(calls[0].sql);
  });
  it('missing row = null (service falls through to resolve)', async () => {
    const { repo } = makeRepo([[]]);
    await expect(repo.findPublicPresence(TENANT)).resolves.toBeNull();
  });
});

describe('packet65-C service parity (getSettings)', () => {
  const savedEnv = { ...process.env };
  beforeEach(() => {
    delete process.env.PLATFORM_API_URL;
    delete process.env.INTERNAL_SERVICE_SECRET;
  });
  afterAll(() => {
    process.env = savedEnv;
  });
  const prismaRow = (over: Record<string, unknown> = {}) => ({
    tenantId: TENANT,
    mode: 'BYO',
    enabled: true,
    host: 'mail.example.com',
    port: 465,
    username: 'sender@example.com',
    passwordEncrypted: SENTINEL,
    encryption: 'SSL',
    fromEmail: 'from@example.com',
    fromName: 'Shop',
    ...over,
  });
  function service(prisma: unknown, database: unknown, on: boolean) {
    const encryption = {
      isConfigured: () => true,
      decrypt: jest.fn(() => 'plain-password'),
      encrypt: jest.fn(() => 'enc'),
    };
    return {
      svc: new SmtpSettingsService(
        prisma as never,
        encryption as never,
        database as never,
        makeFlags(on),
      ),
      encryption,
    };
  }

  it('flag OFF = exact Prisma resolve leg, public view stripped', async () => {
    const findUnique = jest.fn(async () => prismaRow());
    const prisma = { smtpConfig: { findUnique } };
    const { database, calls } = makeRepo();
    const { svc, encryption } = service(prisma, database, false);
    const out = await inTenant(() => svc.getSettings(TENANT));
    expect(findUnique).toHaveBeenCalledWith({ where: { tenantId: TENANT } });
    expect(encryption.decrypt).toHaveBeenCalledWith(SENTINEL);
    expect(calls).toHaveLength(0);
    expect(out).toEqual({
      ...PUBLIC_ROW,
      balance: null,
      balanceError: 'Email balance is temporarily unavailable',
    });
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
    expect('password' in out).toBe(false);
  });

  it('flag ON steady state: presence SQL, zero Prisma, zero decrypt', async () => {
    const findUnique = jest.fn(async () => {
      throw new Error('Prisma leg must not run when flag ON');
    });
    const prisma = { smtpConfig: { findUnique } };
    const { database, calls } = makeRepo();
    const { svc, encryption } = service(prisma, database, true);
    const out = await inTenant(() => svc.getSettings(TENANT));
    expect(findUnique).not.toHaveBeenCalled();
    expect(encryption.decrypt).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expectSecretNeverProjected(calls[0].sql);
    expect(out).toEqual({
      ...PUBLIC_ROW,
      balance: null,
      balanceError: 'Email balance is temporarily unavailable',
    });
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
    expect(JSON.stringify(out)).not.toContain('passwordEncrypted');
  });

  it('flag ON absent password falls through to resolve (legacy migration leg)', async () => {
    // Row without password + no legacy key: resolve
    // attempts migration, finds nothing, returns row.
    const findUnique = jest.fn(async () =>
      prismaRow({ passwordEncrypted: null, mode: 'SAAS', host: null }),
    );
    const settingFindUnique = jest.fn(async () => null);
    const prisma = {
      smtpConfig: { findUnique },
      systemSetting: { findUnique: settingFindUnique },
    };
    const { database, calls } = makeRepo([
      [{ ...PUBLIC_ROW, mode: 'SAAS', host: null, hasPassword: false }],
    ]);
    const { svc } = service(prisma, database, true);
    const out = await inTenant(() => svc.getSettings(TENANT));
    expect(calls).toHaveLength(1);
    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(settingFindUnique).toHaveBeenCalledWith({
      where: { tenantId_key: { tenantId: TENANT, key: 'smtp_pass' } },
    });
    expect(out.hasPassword).toBe(false);
    expect(out.mode).toBe('SAAS');
  });

  it('flag ON missing row falls through to resolve create leg', async () => {
    const created = prismaRow({
      mode: 'SAAS',
      host: null,
      port: null,
      username: null,
      passwordEncrypted: null,
      encryption: 'STARTTLS',
      fromEmail: null,
      fromName: null,
    });
    const prisma = {
      smtpConfig: {
        findUnique: jest.fn(async () => null),
        create: jest.fn(async () => created),
      },
      systemSetting: { findMany: jest.fn(async () => []) },
    };
    const { database } = makeRepo([[]]);
    const { svc } = service(prisma, database, true);
    const out = await inTenant(() => svc.getSettings(TENANT));
    expect(prisma.smtpConfig.create).toHaveBeenCalledWith({
      data: { tenantId: TENANT },
    });
    expect(out).toMatchObject({ mode: 'SAAS', hasPassword: false });
  });

  it('context-less flag ON stays Prisma', async () => {
    const findUnique = jest.fn(async () => prismaRow());
    const prisma = { smtpConfig: { findUnique } };
    const { database, calls } = makeRepo();
    const { svc } = service(prisma, database, true);
    const out = await svc.getSettings(TENANT);
    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
    expect(out.hasPassword).toBe(true);
  });
});
