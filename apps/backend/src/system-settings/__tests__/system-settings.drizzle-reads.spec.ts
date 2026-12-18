import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { SystemSettingsController } from '../system-settings.controller';
import {
  SystemSettingsDrizzleRepository,
  isSecretSettingKeyGuard,
} from '../system-settings-drizzle.repository';

/**
 * Dual-path SAFE-read tests (packet13-B, tags pattern).
 * Selection goes through the closure-flag system only
 * ('system-settings.reads', injected registry — the shipped
 * entry lands in the coordinator integration packet).
 * Fakes only for Prisma/DatabaseService: flag selection,
 * SQL/parameter shape, mapping and the SECRET BOUNDARY —
 * secret-bearing reads (getAll, SMTP, storefront dump)
 * stay on Prisma even with the flag on, and the repository
 * refuses secret keys outright. Golden equivalence lives in
 * test/golden/packet13b-rtn-settings.golden.spec.ts.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';

const REGISTERED = {
  'system-settings.reads': {
    owner: 'drizzle-migration',
    description:
      'System-settings safe read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the system-settings Prisma read path at L3.',
  },
  // Packet43-C: getAll/getSmtpSettings check this separate
  // presence-only closure; reads-flag-on alone keeps them Prisma.
  'system-settings.secret-presence': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};

function makeFlags(env: Record<string, string>): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}

const enabledFlags = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'system-settings.reads',
  });

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

function makePrisma() {
  return {
    systemSetting: {
      findMany: jest.fn().mockResolvedValue([
        { key: 'store_name', value: 'Prisma Shop' },
        { key: 'smtp_pass', value: 'super-secret' },
        { key: 'storage_r2_secret_key', value: 'r2-secret' },
        { key: 'inventory_enabled', value: 'true' },
      ]),
      findFirst: jest
        .fn()
        .mockResolvedValue({ key: 'inventory_enabled', value: 'true' }),
      upsert: jest.fn().mockResolvedValue({}),
    },
    cmsPage: { findMany: jest.fn().mockResolvedValue([]) },
    category: { findMany: jest.fn().mockResolvedValue([]) },
    brand: { findMany: jest.fn().mockResolvedValue([]) },
    shippingOption: { findMany: jest.fn().mockResolvedValue([]) },
    shippingZoneGroup: { findMany: jest.fn().mockResolvedValue([]) },
    paymentOption: { findMany: jest.fn().mockResolvedValue([]) },
  };
}

/** Fake DatabaseService routing canned rows by SQL table. */
function makeDatabase(routes: [string, Record<string, unknown>[]][] = []) {
  const query = jest.fn(async (text: string, _params?: unknown[]) => {
    for (const [needle, rows] of routes) {
      if (text.includes(needle)) return rows;
    }
    return [];
  });
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

function makeController(
  prisma: unknown,
  database: unknown,
  flags?: unknown,
  cache?: unknown,
) {
  return new SystemSettingsController(
    prisma as never,
    {} as never, // storage
    {} as never, // media
    {} as never, // mediaResolver
    (cache ?? {
      get: jest.fn().mockResolvedValue(null),
      getStale: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn().mockResolvedValue(undefined),
    }) as never,
    {} as never, // featureFlags (canUse guard -> true)
    { revalidateStorefront: jest.fn() } as never,
    undefined, // entitlements
    undefined, // smsAvailability
    undefined, // platformOAuthProviders
    undefined, // tenantRegistry
    undefined, // moduleRef
    database as never,
    flags as never,
  );
}

const settingRow = (key: string, value: string) => ({
  tenantId: TENANT_ID,
  key,
  value,
  updatedAt: new Date('2026-12-01T10:00:00.000Z'),
});

describe('secret-key guard', () => {
  it('refuses every secret-bearing key shape, allows safe keys', () => {
    for (const key of [
      'smtp_pass',
      'storage_r2_secret_key',
      'courier_hoorin_api_key',
      'marketing_app_secret',
      'tracking_meta_access_token',
      'tracking_tiktok_access_token',
      'tracking_ga4_api_secret',
      'tracking_meta_destinations',
      'some_password',
      'private_key_pem',
    ]) {
      expect(isSecretSettingKeyGuard(key)).toBe(true);
    }
    for (const key of [
      'store_name',
      'brand_primary',
      'menu_config',
      'inventory_enabled',
      'login_methods',
      'store_systems',
    ]) {
      expect(isSecretSettingKeyGuard(key)).toBe(false);
    }
  });

  it('repository throws before any query on a secret key', async () => {
    const { database, withTenant } = makeDatabase();
    const repo = new SystemSettingsDrizzleRepository(database as never);
    await expect(
      repo.settingsByKeys(TENANT_ID, ['store_name', 'smtp_pass']),
    ).rejects.toThrow(/secret-bearing/);
    await expect(repo.settingValue(TENANT_ID, 'smtp_pass')).rejects.toThrow(
      /secret-bearing/,
    );
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('empty key/id lists short-circuit without a query', async () => {
    const { database, withTenant } = makeDatabase();
    const repo = new SystemSettingsDrizzleRepository(database as never);
    await expect(repo.settingsByKeys(TENANT_ID, [])).resolves.toEqual([]);
    await expect(repo.footerPagesByIds(TENANT_ID, [])).resolves.toEqual([]);
    await expect(repo.footerCategoriesByIds(TENANT_ID, [])).resolves.toEqual(
      [],
    );
    expect(withTenant).not.toHaveBeenCalled();
  });
});

describe('SystemSettingsController closure-flag safe-read selection', () => {
  it('default off: branding + inventory stay on Prisma, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const ctrl = makeController(prisma, database, makeFlags({}));

    const branding = await ctrl.getPublicBranding();
    expect(branding.storeName).toBe('Prisma Shop');
    expect(prisma.systemSetting.findMany).toHaveBeenCalledWith({
      where: { key: { in: expect.arrayContaining(['store_name']) } },
    });
    await expect(ctrl.getInventoryEnabled()).resolves.toEqual({
      enabled: true,
    });
    expect(prisma.systemSetting.findFirst).toHaveBeenCalledWith({
      where: { key: 'inventory_enabled' },
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: branding reads allowlisted keys via withTenant, no secret key bound', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [
        '"SystemSetting"',
        [
          settingRow('store_name', 'Drizzle Shop'),
          settingRow('brand_primary', '#123456'),
        ],
      ],
    ]);
    const ctrl = makeController(prisma, database, enabledFlags());

    const branding = await inTenant(() => ctrl.getPublicBranding());
    expect(branding.storeName).toBe('Drizzle Shop');
    expect(branding.colors.primary).toBe('#123456');
    expect(prisma.systemSetting.findMany).not.toHaveBeenCalled();
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('tenant_id = $1');
    expect(sql).toContain('key = ANY($2::text[])');
    const keys = (params as unknown[])[1] as string[];
    expect(keys).toContain('store_name');
    expect(keys.some((k) => isSecretSettingKeyGuard(k))).toBe(false);
  });

  it('enabled: inventory + footer defaults via Drizzle', async () => {
    const prisma = makePrisma();
    const page = {
      id: 'page-1',
      slug: 'about',
      title: 'About',
      type: 'content',
      isActive: true,
      showInFooter: true,
      sortOrder: 1,
      content: 'hi',
      config: null,
    };
    const { database } = makeDatabase([
      ['"SystemSetting"', [settingRow('inventory_enabled', 'false')]],
      ['"CmsPage"', [page]],
    ]);
    const ctrl = makeController(prisma, database, enabledFlags());

    await expect(inTenant(() => ctrl.getInventoryEnabled())).resolves.toEqual({
      enabled: false,
    });
    const footer = await inTenant(() => ctrl.getFooterConfig('1'));
    expect(footer.brokenItemIds).toEqual([]);
    expect(prisma.cmsPage.findMany).not.toHaveBeenCalled();
    expect(prisma.systemSetting.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: getAll STAYS on Prisma with redaction intact', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const ctrl = makeController(prisma, database, enabledFlags());

    const map = await inTenant(() => ctrl.getAll());
    expect(prisma.systemSetting.findMany).toHaveBeenCalledWith();
    expect(withTenant).not.toHaveBeenCalled();
    expect(map['smtp_pass']).toBe('********');
    expect(map['storage_r2_secret_key']).toBe('');
    expect(map['storage_r2_secret_key_set']).toBe('true');
    expect(JSON.stringify(map)).not.toContain('super-secret');
    expect(JSON.stringify(map)).not.toContain('r2-secret');
  });

  it('enabled: getSmtpSettings STAYS on Prisma, pass masked', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const ctrl = makeController(prisma, database, enabledFlags());

    const map = await inTenant(() => ctrl.getSmtpSettings());
    expect(prisma.systemSetting.findMany).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
    expect(map['smtp_pass']).toBe('********');
  });

  it('enabled: storefront dump stays Prisma, shipping/payment/footer sub-reads via Drizzle', async () => {
    const prisma = makePrisma();
    prisma.systemSetting.findMany.mockResolvedValue([
      { key: 'store_name', value: 'Shop' },
      {
        key: 'menu_config',
        value: JSON.stringify({
          footer: {
            version: 1,
            configured: true,
            columns: [],
          },
        }),
      },
    ]);
    const { database, query } = makeDatabase([
      [
        '"ShippingOption"',
        [{ id: 'ship-1', name: 'Inside Dhaka', amount: '60.00', sortOrder: 1 }],
      ],
      [
        '"ShippingZoneGroup"',
        [
          {
            id: 'zone-1',
            type: 'district',
            amount: '80.50',
            districts: ['Dhaka'],
            label: null,
          },
        ],
      ],
      ['"PaymentOption"', [{ type: 'CASH_ON_DELIVERY', enabled: false }]],
    ]);
    const ctrl = makeController(prisma, database, enabledFlags());

    const cfg = await inTenant(() => ctrl.getStorefrontConfig());
    // Settings dump (secret-bearing) never left Prisma.
    expect(prisma.systemSetting.findMany).toHaveBeenCalledWith();
    expect(prisma.shippingOption.findMany).not.toHaveBeenCalled();
    expect(prisma.shippingZoneGroup.findMany).not.toHaveBeenCalled();
    expect(prisma.paymentOption.findMany).not.toHaveBeenCalled();
    expect(cfg.shippingOptions).toEqual([
      { id: 'ship-1', name: 'Inside Dhaka', amount: 60, sortOrder: 1 },
    ]);
    expect(cfg.shippingZones).toEqual([
      {
        id: 'zone-1',
        type: 'district',
        amount: 80.5,
        districts: ['Dhaka'],
        label: null,
      },
    ]);
    expect(cfg.checkout.paymentOptions.CASH_ON_DELIVERY).toBe(false);
    const sqls = query.mock.calls.map((c) => c[0]);
    expect(sqls.some((s) => s.includes('"SystemSetting"'))).toBe(false);
  });

  it('enabled but DatabaseService unwired: throws, never silent Prisma', async () => {
    const prisma = makePrisma();
    const ctrl = makeController(prisma, undefined, enabledFlags());
    await expect(inTenant(() => ctrl.getPublicBranding())).rejects.toThrow(
      /not wired into SystemSettingsModule/,
    );
    expect(prisma.systemSetting.findMany).not.toHaveBeenCalled();
  });

  it('Drizzle error surfaces on branding, no Prisma fallback', async () => {
    const prisma = makePrisma();
    const database = {
      withTenant: jest.fn().mockRejectedValue(new Error('pg down')),
    };
    const ctrl = makeController(prisma, database, enabledFlags());
    await expect(inTenant(() => ctrl.getPublicBranding())).rejects.toThrow(
      'pg down',
    );
    expect(prisma.systemSetting.findMany).not.toHaveBeenCalled();
  });
});
