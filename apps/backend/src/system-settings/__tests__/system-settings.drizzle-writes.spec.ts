import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { SystemSettingsController } from '../system-settings.controller';
import { SystemSettingsDrizzleRepository } from '../system-settings-drizzle.repository';

/**
 * Dual-path write tests (packet20i, 'system-settings.writes').
 * ONLY set()'s non-secret config leg converts; secret keys,
 * tracking_meta_destinations, SMTP and the footer-migration
 * upsert stay Prisma even flag-on. Fakes prove selection/
 * SQL/params; real-DB equivalence is the golden spec.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'system-settings.reads': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'system-settings.writes': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  // Packet44-C/45-C: registered (flags stay OFF here —
  // DRIZZLE_CLOSURES names only writes) so secret legs
  // resolve to Prisma, not UnknownClosureError.
  'system-settings.secret-write': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'system-settings.tracking-destination-secret': {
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
    DRIZZLE_CLOSURES: 'system-settings.writes',
  });
function makeDatabase() {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return [
      {
        tenantId: TENANT_ID,
        key: params?.[1],
        value: params?.[2],
        updatedAt: new Date('2026-12-02T10:00:00.000Z'),
      },
    ];
  });
  const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
    options.push(opts);
    return (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}
function makeController(flags: ClosureFlagsService, database?: unknown) {
  const prisma = {
    systemSetting: {
      findFirst: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({}),
    },
  };
  const cache = { delete: jest.fn().mockResolvedValue(undefined) };
  const controller = new SystemSettingsController(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    cache as never,
    {} as never,
    { revalidateStorefront: jest.fn() } as never,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    database as never,
    flags as never,
  );
  return { controller, prisma, cache };
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
const admin = { role: 'admin' };

describe('SystemSettings writes closure', () => {
  it('default off + master off: non-secret set() stays Prisma', async () => {
    for (const flags of [
      makeFlags({}),
      makeFlags({ DRIZZLE_CLOSURES: 'system-settings.writes' }),
    ]) {
      const { database, withTenant } = makeDatabase();
      const { controller, prisma } = makeController(flags, database);
      await inTenant(() =>
        controller.set('store_name', { value: 'Acme' }, admin),
      );
      expect(prisma.systemSetting.upsert).toHaveBeenCalledTimes(1);
      expect(withTenant).not.toHaveBeenCalled();
    }
  });

  it('enabled non-secret: one write tx, AS s upsert tenant_id=$1, cache still purged', async () => {
    const { database, withTenant, calls, options } = makeDatabase();
    const { controller, prisma, cache } = makeController(enabled(), database);
    const out = await inTenant(() =>
      controller.set('store_name', { value: 'Acme' }, admin),
    );
    expect(out).toEqual({ key: 'store_name', value: 'Acme' });
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant.mock.calls[0][0]).toBe(TENANT_ID);
    expect(options[0]).toEqual({
      accessMode: 'read-write',
      operationClass: 'write',
    });
    expect(calls[0].text).toContain('INSERT INTO "SystemSetting" AS s');
    expect(calls[0].text).toContain('ON CONFLICT (tenant_id, key)');
    expect(calls[0].text).toContain('WHERE s.tenant_id = $1');
    expect(calls[0].params).toEqual([TENANT_ID, 'store_name', 'Acme']);
    expect(prisma.systemSetting.upsert).not.toHaveBeenCalled();
    expect(cache.delete).toHaveBeenCalledTimes(1);
  });

  it('enabled but secret key stays Prisma (smtp_pass, api_key pattern)', async () => {
    const { database, withTenant } = makeDatabase();
    const { controller, prisma } = makeController(enabled(), database);
    await inTenant(() =>
      controller.set('smtp_pass', { value: 'x' }, admin),
    );
    await inTenant(() =>
      controller.set('courier_hoorin_api_key', { value: 'y' }, admin),
    );
    expect(prisma.systemSetting.upsert).toHaveBeenCalledTimes(2);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but tracking_meta_destinations stays Prisma (embedded tokens)', async () => {
    const { database, withTenant } = makeDatabase();
    const { controller, prisma } = makeController(enabled(), database);
    await inTenant(() =>
      controller.set('tracking_meta_destinations', { value: '' }, admin),
    );
    expect(prisma.systemSetting.upsert).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but updateSmtpSettings stays Prisma whole-loop', async () => {
    const { database, withTenant } = makeDatabase();
    const { controller, prisma } = makeController(enabled(), database);
    await inTenant(() =>
      controller.updateSmtpSettings({ smtp_host: 'h', smtp_pass: 'p' }),
    );
    expect(prisma.systemSetting.upsert).toHaveBeenCalledTimes(2);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but unwired: non-secret throws, secret still Prisma', async () => {
    const { controller, prisma } = makeController(enabled(), undefined);
    await expect(
      inTenant(() => controller.set('store_name', { value: 'A' }, admin)),
    ).rejects.toThrow(/system-settings\.writes/);
    await inTenant(() =>
      controller.set('smtp_pass', { value: 'x' }, admin),
    );
    expect(prisma.systemSetting.upsert).toHaveBeenCalledTimes(1);
  });

  it('repository refuses secret write keys before any query', async () => {
    const { database, withTenant } = makeDatabase();
    const repo = new SystemSettingsDrizzleRepository(database as never);
    await expect(
      repo.upsertSetting(TENANT_ID, 'storage_r2_secret_key', 'v'),
    ).rejects.toThrow(/secret-bearing/);
    await expect(
      repo.upsertSetting(TENANT_ID, 'tracking_meta_destinations', 'v'),
    ).rejects.toThrow(/secret-bearing/);
    expect(withTenant).not.toHaveBeenCalled();
  });
});
