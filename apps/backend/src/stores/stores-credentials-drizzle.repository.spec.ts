import { installTenantContext } from '../testing/sql-fake';
installTenantContext();
/**
 * Packet31-D stores.credentials dual-path spec (flag OFF default).
 * Secret-strict: ciphertext binds as a parameter only, RETURNING
 * and count never select it, latest-load selects it alone, and
 * no error/log surface carries a secret value (sentinel).
 */
import {
  StoresCredentialsDrizzleRepository,
  storesDrizzleCredentials,
} from './stores-credentials-drizzle.repository';
import { runWithTenant, tenantStorage } from '../tenancy/tenant-context';

const TENANT = '11111111-2222-4333-8444-555555555555';
const SENTINEL = 'SENTINEL-CIPHERTEXT-DO-NOT-LEAK';

function fakeDb(rows: unknown[] = []) {
  const calls: { sql: string; params: unknown[]; options: unknown }[] = [];
  const database = {
    withTenant: jest.fn(async (_t: string, fn: any, options: unknown) => {
      const tx = {
        query: jest.fn(async (sql: string, params: unknown[]) => {
          calls.push({ sql, params, options });
          return rows;
        }),
      };
      return fn(tx);
    }),
  };
  return { database: database as any, calls };
}

describe('storesDrizzleCredentials selector', () => {
  const repo = new StoresCredentialsDrizzleRepository(fakeDb().database);

  it('no flags wired -> still pinned SQL repository + tenant', () => {
    const sel = storesDrizzleCredentials(undefined, repo);
    expect(sel.repository).toBe(repo);
    expect(sel.tenantId).toBeTruthy();
    tenantStorage.exit(() => {
      expect(() => storesDrizzleCredentials(undefined, repo)).toThrow(
        /Tenant context is required/,
      );
    });
  });



  it('flag on but repo unwired -> throws, never silent fallback', () => {
    const flags: any = { isClosureEnabled: () => true };
    expect(() =>
      runWithTenant({ tenantId: TENANT, slug: 't', status: 'ACTIVE' }, () =>
        storesDrizzleCredentials(flags, undefined),
      ),
    ).toThrow(/not wired/);
  });

  it('flag on + wired -> repository + tenant', () => {
    const flags: any = { isClosureEnabled: () => true };
    const sel = runWithTenant(
      { tenantId: TENANT, slug: 't', status: 'ACTIVE' },
      () => storesDrizzleCredentials(flags, repo),
    );
    expect(sel?.repository).toBe(repo);
    expect(sel?.tenantId).toBe(TENANT);
  });
});

describe('StoresCredentialsDrizzleRepository SQL shape', () => {
  it('latest load selects credentialsEnc only, tenant-bound, newest first', async () => {
    const { database, calls } = fakeDb([{ credentialsEnc: SENTINEL }]);
    const repo = new StoresCredentialsDrizzleRepository(database);
    await expect(repo.latestCredentialEnc(TENANT, 'store-1')).resolves.toBe(
      SENTINEL,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].params).toEqual([TENANT, 'store-1']);
    expect(calls[0].sql).toContain('tenant_id = $1');
    expect(calls[0].sql).toContain('"storeId" = $2');
    expect(calls[0].sql).toContain('ORDER BY c."rotatedAt" DESC');
    // Secret-absence sentinel: no other column, no literal secret.
    expect(calls[0].sql).not.toContain(SENTINEL);
    expect(calls[0].sql).not.toMatch(/keyFingerprint|rotatedById/);
    expect(calls[0].options).toMatchObject({ accessMode: 'read-only' });
  });

  it('latest load empty -> null', async () => {
    const { database } = fakeDb([]);
    const repo = new StoresCredentialsDrizzleRepository(database);
    await expect(repo.latestCredentialEnc(TENANT, 's')).resolves.toBeNull();
  });

  it('insert binds ciphertext as parameter, RETURNING excludes it', async () => {
    const rotatedAt = new Date('2026-12-17T00:00:00Z');
    const { database, calls } = fakeDb([
      { id: 'cred-1', rotatedAt, keyFingerprint: 'app-key' },
    ]);
    const repo = new StoresCredentialsDrizzleRepository(database);
    const row = await repo.insertCredential(TENANT, {
      storeId: 'store-1',
      credentialsEnc: SENTINEL,
      keyFingerprint: 'app-key',
      rotatedById: 'user-1',
    });
    expect(row).toEqual({ id: 'cred-1', rotatedAt, keyFingerprint: 'app-key' });
    expect(JSON.stringify(row)).not.toContain(SENTINEL);
    expect(calls[0].sql).not.toContain(SENTINEL);
    expect(calls[0].params).toContain(SENTINEL);
    expect(calls[0].params[0]).toBe(TENANT);
    const returning = calls[0].sql.split('RETURNING')[1];
    expect(returning).not.toContain('credentialsEnc');
    expect(calls[0].options).toMatchObject({ accessMode: 'read-write' });
  });

  it('insert FK failure maps to P2003 without leaking ciphertext', async () => {
    const database: any = {
      withTenant: async (_t: string, fn: any) =>
        fn({
          query: async () => {
            throw Object.assign(new Error('fk'), { code: '23503' });
          },
        }),
    };
    const repo = new StoresCredentialsDrizzleRepository(database);
    const err: any = await repo
      .insertCredential(TENANT, {
        storeId: 'gone',
        credentialsEnc: SENTINEL,
        keyFingerprint: 'app-key',
      })
      .catch((e) => e);
    expect(err.code).toBe('P2003');
    expect(err.message).not.toContain(SENTINEL);
  });

  it('count selects count only, no secret column', async () => {
    const { database, calls } = fakeDb([{ count: '3' }]);
    const repo = new StoresCredentialsDrizzleRepository(database);
    await expect(repo.credentialCount(TENANT, 'store-1')).resolves.toBe(3);
    expect(calls[0].sql).not.toContain('credentialsEnc');
    expect(calls[0].params).toEqual([TENANT, 'store-1']);
  });
});
