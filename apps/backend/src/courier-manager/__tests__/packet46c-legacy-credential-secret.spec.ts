import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import {
  CourierLegacyCredentialSecretDrizzleRepository,
  LEGACY_CREDENTIAL_SECRET_FIELDS,
  selectCourierLegacyCredentialSecret,
} from '../courier-legacy-credential-secret-drizzle.repository';

/**
 * Packet46-C unit: 'courier-manager.legacy-credential-
 * secret' selection + SQL shape. Flag OFF / context-less =
 * Prisma (selector null); enabled-but-unwired throws;
 * presence is computed in SQL, blank=keep merge happens in
 * SQL, RETURNING/SELECT carry the masked shape only — a
 * stored secret is never a projection. Real-DB equivalence
 * + isolation + sentinel is the packet46c golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'courier-manager.legacy-credential-secret': {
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
          DRIZZLE_CLOSURES: 'courier-manager.legacy-credential-secret',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}

const maskedRow = {
  id: 'cc-1',
  courier: 'pathao',
  enabled: true,
  mode: 'production',
  fieldsPresent: ['apiKey'],
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-02T00:00:00.000Z'),
};

function makeRepo(rows: unknown[] = [maskedRow]) {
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
          return sql.includes('unnest($2::text[]') ? [] : rows;
        },
      });
    },
  };
  return {
    repo: new CourierLegacyCredentialSecretDrizzleRepository(database as never),
    calls,
    options,
  };
}

/** No secret column / credentials JSON as a bare projection. */
function expectMaskedProjection(sql: string) {
  for (const field of LEGACY_CREDENTIAL_SECRET_FIELDS) {
    expect(sql).not.toContain(`c."${field}" AS`);
    // Presence expression only.
    expect(sql).toContain(`btrim(COALESCE(c."${field}", '')`);
    expect(sql).toContain(`c.credentials ->> '${field}'`);
    // Every c."field" occurrence is presence or the
    // blank=keep merge — never a projection.
    const occurrences = sql.split(`c."${field}"`).length - 1;
    const allowed =
      sql.split(`COALESCE(c."${field}", '')`).length -
      1 +
      (sql.split(`, c."${field}")`).length - 1);
    expect(occurrences).toBe(allowed);
  }
  expect(sql).not.toContain('c.credentials,');
  expect(sql).toContain('AS "fieldsPresent"');
  expect(sql).toContain('WHERE c.tenant_id = $1');
}

describe('packet46-C legacy-credential-secret selector', () => {
  it('flag OFF / no flags / context-less = Prisma (null)', () => {
    const { repo } = makeRepo();
    expect(
      runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
        selectCourierLegacyCredentialSecret(repo, makeFlags(false)),
      ),
    ).toBeNull();
    expect(
      runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
        selectCourierLegacyCredentialSecret(repo, undefined),
      ),
    ).toBeNull();
    expect(
      selectCourierLegacyCredentialSecret(repo, makeFlags(true)),
    ).toBeNull();
  });

  it('flag ON + tenant selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo();
    const selected = runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
      selectCourierLegacyCredentialSecret(repo, makeFlags(true)),
    );
    expect(selected?.tenantId).toBe(TENANT);
    expect(selected?.repository).toBe(repo);
    expect(() =>
      runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
        selectCourierLegacyCredentialSecret(undefined, makeFlags(true)),
      ),
    ).toThrow('refusing to silently fall back to Prisma');
  });
});

describe('packet46-C presence/write-only SQL shape', () => {
  it('list: seed-missing + masked presence read, one tx', async () => {
    const { repo, calls, options } = makeRepo();
    const rows = await repo.listMasked(TENANT, ['steadfast', 'pathao']);
    expect(rows).toEqual([maskedRow]);
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    expect(calls).toHaveLength(2);

    const seed = calls[0];
    expect(seed.sql).toContain('unnest($2::text[], $3::text[])');
    expect(seed.sql).toContain('ON CONFLICT (tenant_id, courier) DO NOTHING');
    expect(seed.params?.[0]).toBe(TENANT);
    expect(seed.params?.[1]).toEqual(['steadfast', 'pathao']);
    expect(seed.params?.[2]).toHaveLength(2);

    const read = calls[1];
    expect(read.params).toEqual([TENANT]);
    expect(read.sql).toContain('ORDER BY c.courier ASC');
    expectMaskedProjection(read.sql);
  });

  it('list with no defaults to seed skips the insert', async () => {
    const { repo, calls } = makeRepo();
    await repo.listMasked(TENANT, []);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('SELECT');
  });

  it('upsert: supplied write-only, blank=keep merge in SQL, masked RETURNING', async () => {
    const { repo, calls, options } = makeRepo();
    const row = await repo.upsertMasked(TENANT, 'pathao', {
      enabled: true,
      mode: 'production',
      secrets: { apiKey: 'supplied' },
    });
    expect(row).toEqual(maskedRow);
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    expect(calls).toHaveLength(1);
    const write = calls[0];
    expect(write.params?.slice(0, 6)).toEqual([
      TENANT,
      expect.any(String),
      'pathao',
      true,
      'production',
      null,
    ]);
    // apiKey supplied, every other secret param null = keep.
    expect(write.params?.[6]).toBe('supplied');
    expect(write.params?.slice(7)).toEqual(
      LEGACY_CREDENTIAL_SECRET_FIELDS.slice(1).map(() => null),
    );
    expect(write.sql).toContain('ON CONFLICT (tenant_id, courier) DO UPDATE');
    for (const field of LEGACY_CREDENTIAL_SECRET_FIELDS) {
      expect(write.sql).toContain(`"${field}" = COALESCE($`);
      expect(write.sql).toContain(`, c."${field}")`);
    }
    expect(write.sql).toContain('RETURNING');
    expectMaskedProjection(write.sql);
  });

  it('setEnabled: narrow update; missing row = coded P2025', async () => {
    const { repo, calls } = makeRepo([{ courier: 'redx', enabled: true }]);
    await expect(repo.setEnabled(TENANT, 'redx', true)).resolves.toEqual({
      courier: 'redx',
      enabled: true,
    });
    expect(calls[0].params).toEqual([TENANT, 'redx', true]);
    expect(calls[0].sql).toContain('RETURNING c.courier, c.enabled');
    for (const field of LEGACY_CREDENTIAL_SECRET_FIELDS) {
      expect(calls[0].sql).not.toContain(field);
    }

    const empty = makeRepo([]);
    await expect(
      empty.repo.setEnabled(TENANT, 'ghost', true),
    ).rejects.toMatchObject({ code: 'P2025' });
  });

  it('guards refuse unknown field / blank supplied / bad enabled+mode', async () => {
    const { repo, calls } = makeRepo();
    await expect(
      repo.upsertMasked(TENANT, 'pathao', {
        secrets: { nope: 'x' } as never,
      }),
    ).rejects.toThrow(/unknown legacy credential field/);
    await expect(
      repo.upsertMasked(TENANT, 'pathao', { secrets: { apiKey: '  ' } }),
    ).rejects.toThrow(/blank\/non-string/);
    await expect(
      repo.upsertMasked(TENANT, 'pathao', {
        enabled: 'yes' as never,
        secrets: {},
      }),
    ).rejects.toThrow(/non-boolean enabled/);
    await expect(
      repo.upsertMasked(TENANT, 'pathao', {
        mode: 42 as never,
        secrets: {},
      }),
    ).rejects.toThrow(/non-string mode/);
    expect(calls).toHaveLength(0);
  });
});
