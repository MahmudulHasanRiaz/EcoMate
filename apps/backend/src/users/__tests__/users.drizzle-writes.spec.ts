import { NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { UsersService } from '../users.service';

/**
 * Dual-path writes (packet20a, 'users.writes'): UserSettings
 * only. create/update/deactivate/reactivate/remove/bulk*
 * stay Prisma pinned even flag-on (central credentials/PII).
 */
const settingsRow = {
  tenantId: 'x',
  id: 'set-1',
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
  displayItems: null,
  autoVariantSelect: true,
  createdAt: new Date(),
  updatedAt: new Date(),
};
function makePrisma() {
  return {
    userProfile: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      deleteMany: jest.fn(),
    },
    userSettings: {
      findFirst: jest.fn().mockResolvedValue(settingsRow),
      create: jest.fn().mockResolvedValue(settingsRow),
      upsert: jest.fn().mockResolvedValue(settingsRow),
    },
    $transaction: jest.fn(),
  };
}
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: {
      'users.reads': {
        owner: 'drizzle-migration',
        description: 'test',
        expiry: 'test',
      },
      'users.writes': {
        owner: 'drizzle-migration',
        description: 'test',
        expiry: 'test',
      },
    },
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'users.writes' });
type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(
    async (
      _t: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      opts?: unknown,
    ) => {
      options.push(opts);
      return fn({ query });
    },
  );
  return { database: { withTenant }, withTenant, calls, options };
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
const WRITE_OPTS = { accessMode: 'read-write', operationClass: 'write' };
const makeSvc = (prisma: unknown, database: unknown, flags: unknown) =>
  new UsersService(
    prisma as never,
    undefined,
    undefined,
    database as never,
    flags as never,
  );

describe('users.writes selection', () => {
  it('default off: getSettings/updateSettings stay Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const svc = makeSvc(prisma, database, makeFlags({}));
    await inTenant(() => svc.getSettings('user-1'));
    await inTenant(() => svc.updateSettings('user-1', { autoVariantSelect: false }));
    expect(prisma.userSettings.upsert).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: updateSettings upsert, tenant_id=$1, write opts', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(() => [
      { ...settingsRow, tenantId: TENANT_ID, autoVariantSelect: false },
    ]);
    const svc = makeSvc(prisma, database, enabled());
    const row = await inTenant(() =>
      svc.updateSettings('user-1', { autoVariantSelect: false }),
    );
    expect(row.autoVariantSelect).toBe(false);
    expect(prisma.userSettings.upsert).not.toHaveBeenCalled();
    expect(options).toEqual([WRITE_OPTS]);
    expect(calls[0].text).toContain('ON CONFLICT ("userId") DO UPDATE');
    expect(calls[0].text).toContain('"UserSettings".tenant_id = $1');
    expect(calls[0].params?.[0]).toBe(TENANT_ID);
    expect(calls[0].params?.[3]).toBe(false);
  });

  it('enabled: undefined dto upsert never resets autoVariantSelect', async () => {
    const { database, calls } = makeDatabase(() => [
      { ...settingsRow, tenantId: TENANT_ID },
    ]);
    const svc = makeSvc(makePrisma(), database, enabled());
    await inTenant(() => svc.updateSettings('user-1', {}));
    expect(calls[0].text).not.toContain('EXCLUDED."autoVariantSelect"');
    expect(calls[0].params?.[3]).toBe(true); // create-leg @default
  });

  it('enabled: getSettings existing row = no INSERT; missing = INSERT defaults', async () => {
    const hit = makeDatabase(() => [{ ...settingsRow, tenantId: TENANT_ID }]);
    const svcHit = makeSvc(makePrisma(), hit.database, enabled());
    await inTenant(() => svcHit.getSettings('user-1'));
    expect(hit.calls).toHaveLength(1);
    expect(hit.options).toEqual([WRITE_OPTS]);

    const miss = makeDatabase((t) =>
      t.startsWith('INSERT') ? [{ ...settingsRow, tenantId: TENANT_ID }] : [],
    );
    const svcMiss = makeSvc(makePrisma(), miss.database, enabled());
    const row = await inTenant(() => svcMiss.getSettings('user-1'));
    expect(row.theme).toBe('light');
    expect(miss.calls[1].text).toContain('INSERT INTO "UserSettings"');
    expect(miss.calls.every((c) => c.params?.[0] === TENANT_ID)).toBe(true);
  });

  it('enabled: unknown userId FK 23503 -> P2003; cross-tenant conflict 0 rows -> P2025', async () => {
    const fk = makeDatabase(() => {
      throw Object.assign(new Error('fk'), { code: '23503' });
    });
    const svcFk = makeSvc(makePrisma(), fk.database, enabled());
    await expect(
      inTenant(() => svcFk.updateSettings('ghost', { autoVariantSelect: true })),
    ).rejects.toMatchObject({ code: 'P2003' });

    const none = makeDatabase(() => []);
    const svcNone = makeSvc(makePrisma(), none.database, enabled());
    await expect(
      inTenant(() => svcNone.updateSettings('user-1', { autoVariantSelect: true })),
    ).rejects.toMatchObject({ code: 'P2025' });
  });

  it('enabled: identity writes stay Prisma pinned (update/remove 404 leg)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const svc = makeSvc(prisma, database, enabled());
    await expect(
      inTenant(() => svc.update('user-1', { firstName: 'X' } as never)),
    ).rejects.toThrow(NotFoundException);
    await expect(inTenant(() => svc.remove('user-1'))).rejects.toThrow(
      NotFoundException,
    );
    expect(prisma.userProfile.findFirst).toHaveBeenCalledTimes(2);
    expect(withTenant).not.toHaveBeenCalled();
  });
});
