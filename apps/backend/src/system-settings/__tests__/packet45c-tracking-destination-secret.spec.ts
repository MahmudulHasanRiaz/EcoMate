import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import {
  SystemSettingsTrackingDestinationSecretDrizzleRepository,
  systemSettingsDrizzleTrackingDestinationSecret,
} from '../system-settings-tracking-destination-secret-drizzle.repository';

/**
 * Packet45-C unit: 'system-settings.tracking-destination-
 * secret' selection + SQL shape. Flag OFF / context-less =
 * Prisma (selector null); enabled-but-unwired throws;
 * presence read selects ids only, keep-stored merge happens
 * in SQL, RETURNING carries the key only — a stored token
 * is never in a projection. Real-DB equivalence +
 * isolation + sentinel is the packet45c golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'system-settings.tracking-destination-secret': {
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
          DRIZZLE_CLOSURES: 'system-settings.tracking-destination-secret',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}

function makeRepo(presenceRows: unknown[] = [{ id: 'dest-a' }]) {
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
          return sql.includes('SELECT id FROM stored_tokens')
            ? presenceRows
            : [{ key: 'k' }];
        },
      });
    },
  };
  return {
    repo: new SystemSettingsTrackingDestinationSecretDrizzleRepository(
      database as never,
    ),
    calls,
    options,
  };
}

describe('packet45-C tracking-destination-secret selector', () => {
  it('flag OFF / no flags / context-less = Prisma (null)', () => {
    const { repo } = makeRepo();
    expect(
      runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
        systemSettingsDrizzleTrackingDestinationSecret(makeFlags(false), repo),
      ),
    ).toBeNull();
    expect(
      runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
        systemSettingsDrizzleTrackingDestinationSecret(undefined, repo),
      ),
    ).toBeNull();
    expect(
      systemSettingsDrizzleTrackingDestinationSecret(makeFlags(true), repo),
    ).toBeNull();
  });

  it('flag ON + tenant selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo();
    const selected = runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
      systemSettingsDrizzleTrackingDestinationSecret(makeFlags(true), repo),
    );
    expect(selected?.tenantId).toBe(TENANT);
    expect(selected?.repository).toBe(repo);
    expect(() =>
      runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
        systemSettingsDrizzleTrackingDestinationSecret(
          makeFlags(true),
          undefined,
        ),
      ),
    ).toThrow('refusing to silently fall back to Prisma');
  });
});

describe('packet45-C presence/write-only SQL shape', () => {
  it('presence ids only, merge in SQL, key-only RETURNING, one tx', async () => {
    const { repo, calls, options } = makeRepo();
    const seen: string[][] = [];
    await repo.upsertTrackingDestinations(TENANT, (presenceIds) => {
      seen.push([...presenceIds]);
      return {
        value: JSON.stringify([
          { id: 'dest-a', accessToken: '' },
          { id: 'dest-b', accessToken: 'supplied' },
        ]),
        keepTokenIds: ['dest-a'],
      };
    });
    expect(seen).toEqual([['dest-a']]);
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    expect(calls).toHaveLength(2);

    const presence = calls[0];
    expect(presence.params).toEqual([TENANT]);
    expect(presence.sql).toContain(
      "SELECT id FROM stored_tokens WHERE token <> ''",
    );
    expect(presence.sql).toContain('pg_input_is_valid');
    expect(presence.sql).toContain('DISTINCT ON');
    expect(presence.sql).toContain('LIMIT 10');
    expect(presence.sql).toContain('WHERE tenant_id = $1');
    // Token exists only inside the CTE expression, never as
    // a top-level projection.
    expect(presence.sql).not.toContain('SELECT token');
    expect(presence.sql).not.toContain('SELECT id, token');

    const write = calls[1];
    expect(write.params?.[0]).toBe(TENANT);
    expect(write.params?.[2]).toEqual(['dest-a']);
    expect(write.sql).toContain('jsonb_agg');
    expect(write.sql).toContain("elem ->> 'id' = ANY($3::text[])");
    expect(write.sql).toContain('LEFT JOIN stored_tokens st');
    expect(write.sql).toContain('INSERT INTO "SystemSetting" AS s');
    expect(write.sql).toContain('ON CONFLICT (tenant_id, key)');
    expect(write.sql).toContain('WHERE s.tenant_id = $1');
    expect(write.sql).toContain('RETURNING s.key');
    expect(write.sql).not.toMatch(/RETURNING[^;]*value/);
  });

  it('empty clear: plain write-only upsert, no merge params', async () => {
    const { repo, calls } = makeRepo([]);
    await repo.upsertTrackingDestinations(TENANT, () => ({
      value: '',
      keepTokenIds: [],
    }));
    expect(calls).toHaveLength(2);
    expect(calls[1].params).toEqual([TENANT]);
    expect(calls[1].sql).toContain(
      "VALUES ($1, 'tracking_meta_destinations', '',",
    );
    expect(calls[1].sql).toContain('RETURNING s.key');
    expect(calls[1].sql).not.toContain('jsonb_agg');
  });

  it('guards refuse keep without presence / keep on clear / non-string', async () => {
    const { repo, calls } = makeRepo([{ id: 'dest-a' }]);
    await expect(
      repo.upsertTrackingDestinations(TENANT, () => ({
        value: '[]',
        keepTokenIds: ['dest-ghost'],
      })),
    ).rejects.toThrow(/no stored token present/);
    await expect(
      repo.upsertTrackingDestinations(TENANT, () => ({
        value: '',
        keepTokenIds: ['dest-a'],
      })),
    ).rejects.toThrow(/empty .* clear/);
    await expect(
      repo.upsertTrackingDestinations(TENANT, () => ({
        value: 42 as never,
        keepTokenIds: [],
      })),
    ).rejects.toThrow(/non-string/);
    // Presence read only — no write statement ran.
    expect(calls).toHaveLength(3);
    for (const { sql } of calls) expect(sql).not.toContain('INSERT');
  });

  it('prepare throw propagates before any write (validation rollback)', async () => {
    const { repo, calls } = makeRepo();
    await expect(
      repo.upsertTrackingDestinations(TENANT, () => {
        throw new Error('accessToken is required');
      }),
    ).rejects.toThrow('accessToken is required');
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).not.toContain('INSERT');
  });
});
