import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { Logger } from '@nestjs/common';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CourierAccountsService } from '../courier-accounts.service';
import { SteadfastCredentialSetsService } from '../steadfast-credential-sets.service';

/**
 * Packet37-D secret/external unit proof (flag OFF in prod):
 * selector fail-to-Prisma OFF/context-less, enabled-unwired
 * throws (never degrades), ON routes to parameterized SQL with
 * tenant bound, and sentinel plaintext/ciphertext never appears
 * in results or logs. Golden twin-path:
 * packet37d-secret-accounts.golden.spec.ts (PACKET37D_GOLDEN=1).
 */
const TENANT = '22222222-2222-4222-8222-222222222222';
const SENTINEL = 'SENTINEL-SECRET-37d-do-not-leak';
const CIPHER = `enc(${SENTINEL})`;
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

const encryption = {
  encrypt: (v: string) => `enc(${v})`,
  decrypt: (v: string) => v.replace(/^enc\(|\)$/g, ''),
} as never;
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

const accountRow = {
  tenantId: TENANT,
  id: 'acc-1',
  courier: 'pathao',
  label: 'Main',
  enabled: true,
  mode: 'production',
  credentialsEnc: `enc(${JSON.stringify({ clientSecret: SENTINEL, storeId: 's1' })})`,
  apiKeyEnc: null,
  secretKeyEnc: null,
  webhookSecretEnc: null,
  isDefault: true,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
};

describe('packet37-D courier secret-accounts selectors', () => {
  it('accounts list: OFF + context-less stay Prisma, ON is meta-only', async () => {
    const prisma = {
      courierCredentialSet: { findMany: jest.fn(async () => [accountRow]) },
    } as never;
    const off = new CourierAccountsService(attachSqlFake(prisma), encryption, undefined, attachSqlFake(prisma) as never, flagsOff);
    const listed = await inTenant(() => off.listAccounts('pathao'));
    expect(listed[0].fieldsPresent).toEqual(['clientSecret', 'storeId']);
    expect(JSON.stringify(listed)).not.toContain(SENTINEL);
    expect(JSON.stringify(listed)).not.toContain(CIPHER);

    const { db, calls } = fakeDb(() => [accountRow]);
    const on = new CourierAccountsService(
      prismaBoom,
      encryption,
      undefined,
      db,
      flagsOn,
    );
    // Context-less flag ON: Prisma path (boom, degraded to []) — no SQL ran.
    await expect(on.listAccounts()).resolves.toEqual([]);
    expect(calls).toHaveLength(0);
    const onListed = await inTenant(() => on.listAccounts('pathao'));
    expect(onListed[0].fieldsPresent).toEqual(['clientSecret', 'storeId']);
    expect(JSON.stringify(onListed)).not.toContain(SENTINEL);
    expect(calls[0].params).toEqual([TENANT, 'pathao']);
    expect(calls[0].sql).toContain('tenant_id = $1');
  });

  it('enabled but unwired throws, never degrades to []', async () => {
    const accounts = new CourierAccountsService(attachSqlFake(prismaBoom), encryption, undefined, attachSqlFake(prismaBoom) as never, flagsOn);
    await expect(inTenant(() => accounts.listAccounts())).rejects.toThrow(
      'courier-manager.secret-accounts" is enabled but DatabaseService is not wired',
    );
    const sets = new SteadfastCredentialSetsService(attachSqlFake(prismaBoom), encryption, attachSqlFake(prismaBoom) as never, flagsOn);
    await expect(inTenant(() => sets.listSets())).rejects.toThrow(
      'courier-manager.secret-accounts" is enabled but DatabaseService is not wired',
    );
  });

  it('steadfast list selects presence booleans, never ciphertext', async () => {
    const { db, calls } = fakeDb(() => [
      {
        id: 'set-1',
        label: 'Main',
        isDefault: true,
        hasApiKey: true,
        hasSecret: true,
        hasWebhook: false,
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
    ]);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    try {
      const sets = new SteadfastCredentialSetsService(
        prismaBoom,
        encryption,
        db,
        flagsOn,
      );
      const listed = await inTenant(() => sets.listSets());
      expect(listed).toEqual([
        expect.objectContaining({ hasApiKey: true, hasSecret: true }),
      ]);
      expect(calls[0].sql).toContain('"apiKeyEnc" IS NOT NULL');
      expect(calls[0].sql).not.toContain('s."apiKeyEnc",');
      expect(calls[0].params).toEqual([TENANT]);
      expect(JSON.stringify(listed)).not.toContain(SENTINEL);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('create binds ciphertext only; result + logs carry no secret', async () => {
    const { db, calls } = fakeDb((sql) => {
      if (sql.includes('pg_advisory_xact_lock')) return [{}];
      if (sql.includes('count(*)')) return [{ n: 0 }];
      if (sql.includes('INSERT INTO "CourierCredentialSet"'))
        return [accountRow];
      return [];
    });
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    try {
      const svc = new CourierAccountsService(
        prismaBoom,
        encryption,
        undefined,
        db,
        flagsOn,
      );
      const created = await inTenant(() =>
        svc.createAccount('pathao', {
          label: 'Main',
          credentials: { clientSecret: SENTINEL, storeId: 's1' },
        }),
      );
      expect(created.fieldsPresent).toEqual(['clientSecret', 'storeId']);
      expect(JSON.stringify(created)).not.toContain(SENTINEL);
      const insert = calls.find((c) => c.sql.includes('INSERT INTO'));
      // Ciphertext is bound as a parameter, never interpolated in SQL.
      expect(insert?.sql).not.toContain(SENTINEL);
      expect(JSON.stringify(insert?.params)).toContain('enc(');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
