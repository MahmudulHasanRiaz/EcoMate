import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import {
  SystemSettingsSecretPresenceDrizzleRepository,
  systemSettingsDrizzleSecretPresence,
} from '../system-settings-secret-presence-drizzle.repository';

/**
 * Packet43-C unit: 'system-settings.secret-presence' selection +
 * SQL shape. Flag OFF / context-less = Prisma (selector null);
 * enabled-but-unwired throws; presence-only projection — secret
 * branches return literals, destinations stripped in-SQL, no
 * bound parameter carries a secret. Real-DB equivalence +
 * isolation + sentinel is the packet43c golden spec.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'system-settings.secret-presence': {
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
          DRIZZLE_CLOSURES: 'system-settings.secret-presence',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}

function makeRepo(rows: unknown[]) {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const database = {
    withTenant: async (
      _tenantId: string,
      fn: (tx: {
        query: (sql: string, params?: unknown[]) => Promise<unknown[]>;
      }) => Promise<unknown>,
    ) =>
      fn({
        query: async (sql: string, params?: unknown[]) => {
          calls.push({ sql, params });
          return rows;
        },
      }),
  };
  return {
    repo: new SystemSettingsSecretPresenceDrizzleRepository(
      database as never,
    ),
    calls,
  };
}

describe('packet43-C system-settings.secret-presence selector', () => {
  it('flag OFF / no flags / context-less = Prisma (null)', () => {
    const { repo } = makeRepo([]);
    expect(
      runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
        systemSettingsDrizzleSecretPresence(makeFlags(false), repo),
      ),
    ).toBeNull();
    expect(
      runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
        systemSettingsDrizzleSecretPresence(undefined, repo),
      ),
    ).toBeNull();
    expect(systemSettingsDrizzleSecretPresence(makeFlags(true), repo)).toBeNull();
  });

  it('flag ON + tenant selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo([]);
    const selected = runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
      systemSettingsDrizzleSecretPresence(makeFlags(true), repo),
    );
    expect(selected?.tenantId).toBe(TENANT);
    expect(selected?.repository).toBe(repo);
    expect(() =>
      runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
        systemSettingsDrizzleSecretPresence(makeFlags(true), undefined),
      ),
    ).toThrow('refusing to silently fall back to Prisma');
  });
});

describe('packet43-C presence-only SQL shape', () => {
  it('allSettingsPresence: map + _set markers, tenant-bound, secret literals only', async () => {
    const { repo, calls } = makeRepo([
      { key: 'shop_name', value: 'Demo', isSet: false },
      { key: 'smtp_pass', value: '********', isSet: false },
      { key: 'storage_r2_secret_key', value: '', isSet: true },
      { key: 'tracking_ga4_api_secret', value: '', isSet: false },
    ]);
    const map = await repo.allSettingsPresence(TENANT);
    expect(map).toEqual({
      shop_name: 'Demo',
      smtp_pass: '********',
      storage_r2_secret_key: '',
      storage_r2_secret_key_set: 'true',
      tracking_ga4_api_secret: '',
    });
    expect(calls).toHaveLength(1);
    const { sql, params } = calls[0];
    expect(params).toEqual([TENANT]);
    expect(sql).toContain('tenant_id = $1');
    expect(sql).toContain("'********'");
    expect(sql).toContain('pg_input_is_valid');
    expect(sql).toContain("'hasAccessToken'");
    // Secret pattern mirrors the controller regex.
    expect(sql).toContain(
      '(secret|password|passwd|_pass$|access_token|api_key|',
    );
    // No plain `SELECT ... value` dump: value only via the CASE.
    expect(sql).not.toMatch(/SELECT key, value/);
  });

  it('smtpSettingsPresence: keys bound as array, masked map', async () => {
    const { repo, calls } = makeRepo([
      { key: 'smtp_host', value: 'mail.example.com' },
      { key: 'smtp_pass', value: '********' },
    ]);
    const keys = ['smtp_host', 'smtp_pass'];
    const map = await repo.smtpSettingsPresence(TENANT, keys);
    expect(map).toEqual({
      smtp_host: 'mail.example.com',
      smtp_pass: '********',
    });
    expect(calls[0].params).toEqual([TENANT, keys]);
    expect(calls[0].sql).toContain('key = ANY($2)');
  });
});
