import { getTableConfig } from 'drizzle-orm/pg-core';
import { userSettings } from '../../database/schema/user-settings';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { SettingsService } from '../settings.service';
import { mapUserSettingsRow } from '../settings-drizzle.repository';

/**
 * Dual-path write spike tests (T2-prep, updateDisplay upsert only).
 * Selection goes through the closure-flag system only
 * ('settings.writes'); these tests build a real ClosureFlagsService
 * from env objects so the matrix below is the production selection
 * logic, not a stub of it. 'settings.writes' is registered in the
 * shipped registry; enabled cases inject a registry containing it
 * and the default-off case uses the shipped registry. Fakes only
 * for Prisma/DatabaseService: these
 * prove flag selection, SQL/parameter shape and row mapping logic —
 * they are NOT golden/equivalence proof against a real DB (DEC-22),
 * which must pass on staging before the flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const rawRow = {
  tenantId: TENANT_ID,
  id: 'settings-1',
  userId: 'user-1',
  theme: 'light',
  font: 'inter',
  username: null,
  email: null,
  bio: null,
  urls: null,
  accountName: null,
  accountDob: null,
  accountLanguage: null,
  notificationType: 'all',
  notificationMobile: false,
  notificationCommunicationEmail: false,
  notificationSocialEmail: false,
  notificationMarketingEmail: false,
  notificationSecurityEmail: true,
  displayItems: '["a","b"]',
  autoVariantSelect: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};

function makePrisma() {
  return {
    userSettings: {
      findFirst: jest.fn().mockResolvedValue({ ...rawRow }),
      create: jest.fn(),
      upsert: jest.fn().mockResolvedValue({ ...rawRow }),
    },
    userProfile: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ username: 'op', email: 'op@example.com' }),
    },
  };
}

/** Fake DatabaseService: records withTenant args, serves canned rows. */
function makeDatabase(rows: Record<string, unknown>[] = [rawRow]) {
  const query = jest.fn(async (_text: string, _params?: unknown[]) => rows);
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

const REGISTRY_WITH_SETTINGS_WRITES = {
  'settings.reads': {
    owner: 'drizzle-migration',
    description: 'settings.reads fixture (packet27).',
    expiry: 'Remove with the settings.reads Prisma path at L3.',
  },
  'settings.writes': {
    owner: 'drizzle-migration',
    description: 'test registry entry',
    expiry: 'test',
  },
};

function makeFlags(
  env: Record<string, string>,
  registry?: typeof REGISTRY_WITH_SETTINGS_WRITES,
): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry,
    auditLog: () => {},
    warnLog: () => {},
  });
}

/** Master on + closure enabled via the DRIZZLE_CLOSURES list. */
function enabledFlags(): ClosureFlagsService {
  return makeFlags(
    { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'settings.writes' },
    REGISTRY_WITH_SETTINGS_WRITES,
  );
}

function inTenant<T>(fn: () => Promise<T>, tenantId = TENANT_ID): Promise<T> {
  return runWithTenant({ tenantId, slug: 'test' }, fn);
}

describe('userSettings schema matches the live table', () => {
  it('table and column names are exact (baseline migration)', () => {
    const config = getTableConfig(userSettings);
    expect(config.name).toBe('UserSettings');
    expect(config.columns.map((c) => c.name)).toEqual([
      'tenant_id',
      'id',
      'userId',
      'theme',
      'font',
      'username',
      'email',
      'bio',
      'urls',
      'accountName',
      'accountDob',
      'accountLanguage',
      'notificationType',
      'notificationMobile',
      'notificationCommunicationEmail',
      'notificationSocialEmail',
      'notificationMarketingEmail',
      'notificationSecurityEmail',
      'displayItems',
      'autoVariantSelect',
      'createdAt',
      'updatedAt',
    ]);
    expect(config.columns.map((c) => c.notNull)).toEqual([
      true,
      true,
      true,
      true,
      true,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      true,
      true,
      true,
      true,
      true,
      true,
      false,
      true,
      true,
      true,
    ]);
    expect(config.indexes.map((i) => i.config.name).sort()).toEqual([
      'UserSettings_tenant_id_idx',
      'UserSettings_userId_key',
    ]);
  });
});

describe('mapUserSettingsRow', () => {
  it('returns the Prisma shape: tenantId naming, key order, Date objects', () => {
    const mapped = mapUserSettingsRow({ ...rawRow });
    expect(Object.keys(mapped)).toEqual(Object.keys(rawRow));
    expect(mapped).toEqual(rawRow);
    expect(mapped.createdAt).toBeInstanceOf(Date);
    expect(mapped.updatedAt).toBeInstanceOf(Date);
    expect(mapped.username).toBeNull();
  });

  it('normalises string timestamps to Date', () => {
    const mapped = mapUserSettingsRow({
      ...rawRow,
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-02T11:30:00.000Z',
    });
    expect(mapped.createdAt).toEqual(new Date('2026-12-01T10:00:00.000Z'));
    expect(mapped.updatedAt).toEqual(new Date('2026-12-02T11:30:00.000Z'));
  });
});

describe('SettingsService closure-flag write selection (updateDisplay)', () => {
  it('default off: updateDisplay stays on Prisma, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new SettingsService(
      prisma as never,
      database as never,
      makeFlags({}, REGISTRY_WITH_SETTINGS_WRITES),
    );

    const result = await inTenant(() =>
      service.updateDisplay('user-1', { items: ['a', 'b'] }),
    );
    expect(result.display).toEqual({ items: ['a', 'b'] });
    expect(prisma.userSettings.upsert).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
      create: { userId: 'user-1', displayItems: '["a","b"]' },
      update: { displayItems: '["a","b"]' },
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('registered key (shipped registry), master on but closure off: fails to Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    // Shipped registry contains 'settings.writes'; master on but the
    // closure itself is not enabled, so the write stays on Prisma.
    const service = new SettingsService(
      prisma as never,
      database as never,
      makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true' }),
    );

    await inTenant(() => service.updateDisplay('user-1', { items: ['x'] }));
    expect(prisma.userSettings.upsert).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags and DatabaseService unwired: Prisma path still works', async () => {
    const prisma = makePrisma();
    const service = new SettingsService(prisma as never);
    await service.updateDisplay('user-1', { items: [] });
    expect(prisma.userSettings.upsert).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
      create: { userId: 'user-1', displayItems: '[]' },
      update: { displayItems: '[]' },
    });
  });

  it('master off: list entry alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new SettingsService(
      prisma as never,
      database as never,
      makeFlags(
        { DRIZZLE_CLOSURES: 'settings.writes' },
        REGISTRY_WITH_SETTINGS_WRITES,
      ),
    );
    await inTenant(() => service.updateDisplay('user-1', { items: ['x'] }));
    expect(prisma.userSettings.upsert).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: pure-SQL upsert in read-write withTenant, exact return shape', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase();
    const service = new SettingsService(
      prisma as never,
      database as never,
      enabledFlags(),
    );

    const result = await inTenant(() =>
      service.updateDisplay('user-1', { items: ['a', 'b'] }),
    );
    // Exact return shape: getSettings() output, unchanged.
    expect(result.display).toEqual({ items: ['a', 'b'] });
    expect(result.appearance).toEqual({ theme: 'light', font: 'inter' });
    expect(prisma.userSettings.upsert).not.toHaveBeenCalled();

    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant.mock.calls[0][0]).toBe(TENANT_ID);
    expect(withTenant.mock.calls[0][2]).toEqual({
      accessMode: 'read-write',
      operationClass: 'write',
    });

    expect(query).toHaveBeenCalledTimes(1);
    const [sqlText, params] = query.mock.calls[0];
    expect(sqlText).toContain('INSERT INTO "UserSettings"');
    expect(sqlText).toContain('ON CONFLICT ("userId") DO UPDATE SET');
    expect(sqlText).toContain('"updatedAt" = (now() AT TIME ZONE \'UTC\')');
    expect(sqlText).toContain('WHERE "UserSettings".tenant_id = $1');
    expect(sqlText).toContain('RETURNING tenant_id AS "tenantId"');
    expect(params?.[0]).toBe(TENANT_ID);
    expect(params?.[1]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(params?.slice(2)).toEqual(['user-1', '["a","b"]', true]);
  });

  it('enabled + items omitted: undefined-strip params (NULL + false)', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase();
    const service = new SettingsService(
      prisma as never,
      database as never,
      enabledFlags(),
    );

    await inTenant(() => service.updateDisplay('user-1', {}));
    const [sqlText, params] = query.mock.calls[0];
    // CASE keeps the stored value on conflict; updatedAt still bumps.
    expect(sqlText).toContain('CASE WHEN $5');
    expect(sqlText).toContain('ELSE "UserSettings"."displayItems" END');
    expect(params?.slice(2)).toEqual(['user-1', null, false]);
    expect(prisma.userSettings.upsert).not.toHaveBeenCalled();
  });

  it('enabled + cohort mismatch: Prisma path', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new SettingsService(
      prisma as never,
      database as never,
      makeFlags(
        {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: 'settings.writes',
          DRIZZLE_CLOSURE_SETTINGS_WRITES_TENANTS: OTHER_TENANT_ID,
        },
        REGISTRY_WITH_SETTINGS_WRITES,
      ),
    );
    await inTenant(() => service.updateDisplay('user-1', { items: ['x'] }));
    expect(prisma.userSettings.upsert).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService unwired: throws, no silent Prisma', async () => {
    const prisma = makePrisma();
    const service = new SettingsService(
      prisma as never,
      undefined,
      enabledFlags(),
    );
    await expect(
      inTenant(() => service.updateDisplay('user-1', { items: ['x'] })),
    ).rejects.toThrow(/settings\.writes.*DatabaseService is not wired/);
    expect(prisma.userSettings.upsert).not.toHaveBeenCalled();
  });

  it('enabled + 0 RETURNING rows (cross-tenant conflict): throws', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([]);
    const service = new SettingsService(
      prisma as never,
      database as never,
      enabledFlags(),
    );
    await expect(
      inTenant(() => service.updateDisplay('user-1', { items: ['x'] })),
    ).rejects.toThrow(/not in the current tenant/);
    expect(prisma.userSettings.upsert).not.toHaveBeenCalled();
  });

  it('packet21-D: preference upserts flip with the same closure', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase();
    const service = new SettingsService(
      prisma as never,
      database as never,
      enabledFlags(),
    );
    await inTenant(() =>
      service.updateAppearance('user-1', { theme: 'dark' }),
    );
    await inTenant(() =>
      service.updateNotifications('user-1', { mobile: true }),
    );
    await inTenant(() =>
      service.updateProfile('user-1', { username: 'boss' }),
    );
    await inTenant(() =>
      service.updateAccount('user-1', { language: 'bn' }),
    );
    expect(prisma.userSettings.upsert).not.toHaveBeenCalled();
    expect(withTenant).toHaveBeenCalledTimes(4);
    const [sqlText, params] = query.mock.calls[0];
    expect(sqlText).toContain('INSERT INTO "UserSettings" AS us');
    expect(sqlText).toContain('ON CONFLICT ("userId") DO UPDATE SET');
    expect(sqlText).toContain('"theme" = EXCLUDED."theme"');
    expect(sqlText).toContain('WHERE us.tenant_id = $1');
    expect(params?.[0]).toBe(TENANT_ID);
    expect(params?.slice(2)).toEqual(['user-1', 'dark']);
  });

  it('packet21-D: preference upserts stay Prisma when flag off', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new SettingsService(
      prisma as never,
      database as never,
      makeFlags({}, REGISTRY_WITH_SETTINGS_WRITES),
    );
    await inTenant(() =>
      service.updateAppearance('user-1', { theme: 'dark' }),
    );
    expect(prisma.userSettings.upsert).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
      create: { userId: 'user-1', theme: 'dark' },
      update: { theme: 'dark' },
    });
    expect(withTenant).not.toHaveBeenCalled();
  });
});
