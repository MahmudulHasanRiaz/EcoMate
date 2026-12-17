import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { TenantBootstrapService } from '../tenant-bootstrap.service';
import { TenantOwnerService } from '../tenant-owner.service';
import {
  ProvisioningBootstrapDrizzleRepository,
  provisioningTenantBootstrap,
} from '../provisioning-bootstrap-drizzle.repository';

/**
 * Packet28 batch C dual-path unit tests
 * ('provisioning.tenant-bootstrap', flag OFF default):
 * selector, secret non-crossing (passwordHash never reaches
 * the repository; credentials/value never selected), SQL
 * census on a fake tx, rollback blocked mapping.
 * Golden embedded-PG proof:
 * packet28-provisioning-bootstrap.golden.spec.ts (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'provisioning.tenant-bootstrap': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'provisioning.tenant-bootstrap',
  });
const disabled = () => makeFlags({});
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never) =>
    (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
  );
  return { database: { withTenant }, calls };
}

/** Fresh-tenant fake: every insert creates, owner absent. */
const freshHandler: Handler = (text) => {
  if (text.includes('pg_advisory_xact_lock')) return [];
  if (text.startsWith('SELECT id, "betterAuthUserId"')) return [];
  if (text.startsWith('SELECT id FROM "User"')) return [];
  if (text.startsWith('SELECT id FROM "StoreLocation"')) return [];
  if (text.includes('INSERT INTO "User"')) return [{ id: 'owner-1' }];
  if (text.includes('RETURNING key')) return [{ key: 'k' }];
  return [{ id: `id-${Math.random()}` }];
};

const dto = {
  tenantId: TENANT_ID,
  slug: 'acme',
  name: 'Acme Store',
  ownerEmail: 'owner@example.com',
  ownerPhone: '+8801700000000',
  ownerName: 'Acme Owner',
  passwordHash: '$2b$12$supersecrethashvalue',
  canonicalDomain: 'https://acme.ecomate.bd',
};

function assertNoSecrets(
  calls: Array<{ text: string; params?: unknown[] }>,
) {
  for (const { text, params } of calls) {
    // credentials only as literal '{}' write, never selected.
    expect(text).not.toMatch(/SELECT[^;]*credentials/i);
    expect(text).not.toMatch(/RETURNING[^;]*credentials/i);
    expect(text).not.toContain('passwordHash');
    expect(JSON.stringify(params ?? [])).not.toContain('supersecrethash');
    expect(text).not.toMatch(/sql\.raw|\$\{[^}]*tenant/i);
  }
}

describe('packet28 provisioning.tenant-bootstrap selector', () => {
  it('flag OFF / no flags / no tenant context -> Prisma (null)', async () => {
    const repo = new ProvisioningBootstrapDrizzleRepository({
      withTenant: jest.fn(),
    } as never);
    await inTenant(async () => {
      expect(provisioningTenantBootstrap(disabled(), repo)).toBeNull();
      expect(provisioningTenantBootstrap(undefined, repo)).toBeNull();
      expect(provisioningTenantBootstrap(enabled(), repo)).toEqual({
        repository: repo,
        tenantId: TENANT_ID,
      });
    });
    expect(provisioningTenantBootstrap(enabled(), repo)).toBeNull();
  });

  it('enabled but unwired throws, never silent fallback', async () => {
    await inTenant(async () => {
      expect(() => provisioningTenantBootstrap(enabled(), undefined)).toThrow(
        /not wired into ProvisioningModule/,
      );
    });
  });
});

describe('packet28 bootstrap drizzle path', () => {
  it('whole-op one tx: advisory lock first, counts, CMS after, no secret crosses', async () => {
    const { database, calls } = makeDatabase(freshHandler);
    const cmsPages = { ensureTemplatePages: jest.fn().mockResolvedValue(13) };
    const centralAuth = {
      getCentralUserByEmail: jest.fn().mockResolvedValue({ id: 'central-1' }),
    };
    const service = new TenantBootstrapService(
      {} as never,
      cmsPages as never,
      centralAuth as never,
      database as never,
      enabled(),
    );
    const result = await inTenant(() => service.bootstrap(dto as never));
    expect(database.withTenant).toHaveBeenCalledTimes(1);
    expect(calls[0].text).toContain('pg_advisory_xact_lock');
    expect(calls[0].params).toEqual([TENANT_ID]);
    expect(result).toMatchObject({
      tenantId: TENANT_ID,
      ownerUserId: 'owner-1',
      presetsCreated: 5,
      orderStatusesCreated: 16,
      settingsCreated: 11,
      warehousesCreated: 1,
      storeLocationsCreated: 1,
      emailTemplatesCreated: 2,
      pagesCreated: 13,
    });
    expect(cmsPages.ensureTemplatePages).toHaveBeenCalledTimes(1);
    // Central id linked on create; hash nowhere in SQL/params.
    const userInsert = calls.find((c) => c.text.includes('INSERT INTO "User"'));
    expect(userInsert?.params).toContain('central-1');
    assertNoSecrets(calls);
    // Every statement tenant-predicated / tenant-bound.
    for (const { text, params } of calls) {
      // Advisory-lock statement is tenant-bound via $1, the
      // rest carry explicit tenant_id predicates/columns.
      if (!text.includes('pg_advisory_xact_lock')) {
        expect(text).toMatch(/tenant_id/);
      }
      expect(params?.[0]).toBe(TENANT_ID);
    }
    // Unique legs are ON CONFLICT DO NOTHING (exactly-once).
    for (const table of [
      'AccessPreset',
      'OrderStatus',
      'SystemSetting',
      'Warehouse',
      'PaymentOption',
      'PaymentGateway',
      'EmailTemplate',
    ]) {
      const inserts = calls.filter((c) =>
        c.text.includes(`INSERT INTO "${table}"`),
      );
      expect(inserts.length).toBeGreaterThan(0);
      for (const ins of inserts) {
        expect(ins.text).toContain('ON CONFLICT');
        expect(ins.text).toContain('DO NOTHING');
      }
    }
  });

  it('central lookup failure swallowed to null (Prisma parity)', async () => {
    const { database, calls } = makeDatabase(freshHandler);
    const service = new TenantBootstrapService(
      {} as never,
      { ensureTemplatePages: jest.fn().mockResolvedValue(0) } as never,
      {
        getCentralUserByEmail: jest.fn().mockRejectedValue(new Error('down')),
      } as never,
      database as never,
      enabled(),
    );
    const result = await inTenant(() => service.bootstrap(dto as never));
    expect(result.ownerUserId).toBe('owner-1');
    const userInsert = calls.find((c) => c.text.includes('INSERT INTO "User"'));
    expect(userInsert?.params).toContain(null);
  });

  it('existing linked owner: no create, no link update, zero counts', async () => {
    const handler: Handler = (text) => {
      if (text.includes('pg_advisory_xact_lock')) return [];
      if (text.startsWith('SELECT id, "betterAuthUserId"')) {
        return [{ id: 'owner-9', betterAuthUserId: 'central-9' }];
      }
      if (text.startsWith('SELECT id FROM "StoreLocation"')) {
        return [{ id: 'loc-1' }];
      }
      if (text.startsWith('SELECT id FROM "OrderStatus"')) {
        return [{ id: 'status-1' }];
      }
      return []; // every ON CONFLICT insert: already exists
    };
    const { database, calls } = makeDatabase(handler);
    const service = new TenantBootstrapService(
      {} as never,
      { ensureTemplatePages: jest.fn().mockResolvedValue(0) } as never,
      {
        getCentralUserByEmail: jest.fn().mockResolvedValue({ id: 'central-9' }),
      } as never,
      database as never,
      enabled(),
    );
    const result = await inTenant(() => service.bootstrap(dto as never));
    expect(result).toMatchObject({
      ownerUserId: 'owner-9',
      presetsCreated: 0,
      orderStatusesCreated: 0,
      settingsCreated: 0,
      warehousesCreated: 0,
      storeLocationsCreated: 0,
      emailTemplatesCreated: 0,
    });
    expect(calls.some((c) => c.text.startsWith('UPDATE "User"'))).toBe(false);
    expect(calls.some((c) => c.text.includes('INSERT INTO "User"'))).toBe(false);
    assertNoSecrets(calls);
  });
});

describe('packet28 rollback + owner-reset drizzle paths', () => {
  it('rollback one tx: lock, SHARE guard, deletes RETURNING id/key only', async () => {
    const handler: Handler = (text) => {
      if (text.includes('pg_advisory_xact_lock')) return [];
      if (text.startsWith('LOCK TABLE')) return [];
      if (text.includes('count(*)::int')) {
        return [{ orders: 0, products: 0, employees: 0 }];
      }
      if (text.includes('DELETE FROM "CmsPage"')) {
        return Array.from({ length: 13 }, () => ({ id: 'x' }));
      }
      if (text.includes('RETURNING key')) return [{ key: 'a' }, { key: 'b' }];
      return [{ id: 'x' }];
    };
    const { database, calls } = makeDatabase(handler);
    const service = new TenantBootstrapService(
      {} as never,
      { ensureTemplatePages: jest.fn() } as never,
      undefined,
      database as never,
      enabled(),
    );
    const result = await inTenant(() =>
      service.rollback({ tenantId: TENANT_ID, slug: 'acme' }),
    );
    expect(database.withTenant).toHaveBeenCalledTimes(1);
    expect(calls[1].text).toContain('IN SHARE MODE');
    expect(result.deleted).toMatchObject({ cmsPages: 13, systemSettings: 2 });
    for (const { text } of calls) {
      expect(text).not.toMatch(/RETURNING[^;]*(credentials|value)/i);
    }
    assertNoSecrets(calls);
  });

  it('rollback blocked by business data -> ConflictException, no deletes', async () => {
    const handler: Handler = (text) => {
      if (text.includes('count(*)::int')) {
        return [{ orders: 1, products: 0, employees: 0 }];
      }
      return [];
    };
    const { database, calls } = makeDatabase(handler);
    const service = new TenantBootstrapService(
      {} as never,
      { ensureTemplatePages: jest.fn() } as never,
      undefined,
      database as never,
      enabled(),
    );
    await inTenant(async () => {
      await expect(
        service.rollback({ tenantId: TENANT_ID, slug: 'acme' }),
      ).rejects.toThrow('already contains business data');
    });
    expect(calls.some((c) => c.text.startsWith('DELETE'))).toBe(false);
  });

  it('owner reset: read-only lookup, external email after, unknown generic', async () => {
    const handler: Handler = (text, params) =>
      params?.[1] === 'owner@example.com'
        ? [{ id: 'user-1', email: 'owner@example.com' }]
        : [];
    const { database, calls } = makeDatabase(handler);
    const centralAuth = {
      requestCentralPasswordReset: jest.fn().mockResolvedValue(undefined),
    };
    const registry = {
      resolveById: jest.fn().mockReturnValue({ mainHost: 'acme.ecomate.bd' }),
    };
    const service = new TenantOwnerService(
      {} as never,
      centralAuth as never,
      registry as never,
      database as never,
      enabled(),
    );
    const resetDto = {
      tenantId: TENANT_ID,
      slug: 'acme',
      email: 'owner@example.com',
    };
    await inTenant(async () => {
      await expect(service.sendPasswordReset(resetDto as never)).resolves.toEqual(
        { sent: true },
      );
      await expect(
        service.sendPasswordReset({ ...resetDto, email: 'no@x.com' } as never),
      ).resolves.toEqual({ sent: true });
    });
    expect(centralAuth.requestCentralPasswordReset).toHaveBeenCalledTimes(1);
    expect(centralAuth.requestCentralPasswordReset).toHaveBeenCalledWith(
      'owner@example.com',
      'acme.ecomate.bd',
    );
    for (const { text } of calls) {
      expect(text).toMatch(/^SELECT id, email FROM "User"/);
    }
    assertNoSecrets(calls);
  });
});
