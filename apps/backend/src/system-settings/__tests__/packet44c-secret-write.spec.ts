import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import {
  SystemSettingsSecretWriteDrizzleRepository,
  systemSettingsDrizzleSecretWrite,
} from '../system-settings-secret-write-drizzle.repository';

/**
 * Packet44-C unit: 'system-settings.secret-write' selection +
 * SQL shape. Flag OFF / context-less = Prisma (selector null);
 * enabled-but-unwired throws; writes are write-only — no
 * SELECT, RETURNING carries key + presence boolean only, the
 * keep-stored merge is a CASE on the stored row. Real-DB
 * equivalence + isolation + sentinel is the packet44c golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'system-settings.secret-write': {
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
          DRIZZLE_CLOSURES: 'system-settings.secret-write',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}

function makeRepo(rows: unknown[] = [{ key: 'k', present: true }]) {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const options: unknown[] = [];
  const database = {
    withTenant: async (
      _tenantId: string,
      fn: (tx: {
        query: (sql: string, params?: unknown[]) => Promise<unknown[]>;
      }) => Promise<unknown>,
      opts?: unknown,
    ) => {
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
    repo: new SystemSettingsSecretWriteDrizzleRepository(database as never),
    calls,
    options,
  };
}

describe('packet44-C system-settings.secret-write selector', () => {
  it('flag OFF / no flags / context-less = Prisma (null)', () => {
    const { repo } = makeRepo();
    expect(
      runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
        systemSettingsDrizzleSecretWrite(makeFlags(false), repo),
      ),
    ).toBeNull();
    expect(
      runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
        systemSettingsDrizzleSecretWrite(undefined, repo),
      ),
    ).toBeNull();
    expect(systemSettingsDrizzleSecretWrite(makeFlags(true), repo)).toBeNull();
  });

  it('flag ON + tenant selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo();
    const selected = runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
      systemSettingsDrizzleSecretWrite(makeFlags(true), repo),
    );
    expect(selected?.tenantId).toBe(TENANT);
    expect(selected?.repository).toBe(repo);
    expect(() =>
      runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
        systemSettingsDrizzleSecretWrite(makeFlags(true), undefined),
      ),
    ).toThrow('refusing to silently fall back to Prisma');
  });
});

describe('packet44-C write-only SQL shape', () => {
  it('upsertSecretSetting keep-stored: CASE merge, presence-only RETURNING', async () => {
    const { repo, calls, options } = makeRepo();
    const out = await repo.upsertSecretSetting(
      TENANT,
      'courier_hoorin_api_key',
      '',
      true,
    );
    expect(out).toEqual({ present: true });
    expect(options[0]).toEqual({
      accessMode: 'read-write',
      operationClass: 'write',
    });
    expect(calls).toHaveLength(1);
    const { sql, params } = calls[0];
    expect(params).toEqual([TENANT, 'courier_hoorin_api_key', '', true]);
    expect(sql).toContain('INSERT INTO "SystemSetting" AS s');
    expect(sql).toContain('ON CONFLICT (tenant_id, key)');
    expect(sql).toContain("CASE WHEN $4 AND s.value <> ''");
    expect(sql).toContain('THEN s.value ELSE EXCLUDED.value END');
    expect(sql).toContain('WHERE s.tenant_id = $1');
    expect(sql).toContain("RETURNING s.key, (s.value <> '') AS present");
    // Write-only: no SELECT, value never in a projection.
    expect(sql).not.toMatch(/\bSELECT\b/);
    expect(sql).not.toMatch(/RETURNING[^;]*\bs\.value\b(?!\s*<>)/);
  });

  it('upsertSecretSetting supplied value binds write-only, keepStored=false', async () => {
    const { repo, calls } = makeRepo([{ key: 'smtp_pass', present: true }]);
    await repo.upsertSecretSetting(TENANT, 'smtp_pass', 'supplied', false);
    expect(calls[0].params).toEqual([TENANT, 'smtp_pass', 'supplied', false]);
    expect(calls[0].sql).not.toMatch(/\bSELECT\b/);
  });

  it('guards refuse non-secret / non-string before any query', async () => {
    const { repo, calls } = makeRepo();
    await expect(
      repo.upsertSecretSetting(TENANT, 'store_name', 'v', false),
    ).rejects.toThrow(/non-secret/);
    await expect(
      repo.upsertSecretSetting(
        TENANT,
        'tracking_meta_destinations',
        'v',
        false,
      ),
    ).rejects.toThrow(/non-secret/);
    await expect(
      repo.upsertSecretSetting(
        TENANT,
        'smtp_pass',
        42 as never,
        false,
      ),
    ).rejects.toThrow(/non-string/);
    expect(calls).toHaveLength(0);
  });

  it('upsertSmtpSettings: allowlist order, one tx, key-only RETURNING', async () => {
    const { repo, calls, options } = makeRepo([{ key: 'smtp_host' }]);
    await repo.upsertSmtpSettings(TENANT, [
      ['smtp_host', 'mail.example.com'],
      ['smtp_pass', 'supplied'],
    ]);
    expect(options).toHaveLength(1);
    expect(calls).toHaveLength(2);
    expect(calls[0].params).toEqual([TENANT, 'smtp_host', 'mail.example.com']);
    expect(calls[1].params).toEqual([TENANT, 'smtp_pass', 'supplied']);
    for (const { sql } of calls) {
      expect(sql).toContain('ON CONFLICT (tenant_id, key)');
      expect(sql).toContain('RETURNING s.key');
      expect(sql).not.toMatch(/\bSELECT\b/);
      expect(sql).not.toContain('present');
    }
  });

  it('upsertSmtpSettings guards + empty entries = no tx', async () => {
    const { repo, calls, options } = makeRepo();
    await expect(
      repo.upsertSmtpSettings(TENANT, [['storage_r2_secret_key', 'v']]),
    ).rejects.toThrow(/non-SMTP/);
    await expect(
      repo.upsertSmtpSettings(TENANT, [['smtp_pass', null as never]]),
    ).rejects.toThrow(/non-string/);
    await repo.upsertSmtpSettings(TENANT, []);
    expect(calls).toHaveLength(0);
    expect(options).toHaveLength(0);
  });
});
