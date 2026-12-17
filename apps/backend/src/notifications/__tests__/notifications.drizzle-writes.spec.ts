import { NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { NotificationsService } from '../notifications.service';

/**
 * Dual-path write tests (packet17-G, 'notifications.writes').
 * Selection via real ClosureFlagsService + injected registry
 * (shipped entry lands in packet17 integration). Fakes only:
 * NOT golden proof (DEC-22; packet17g golden covers real DB).
 * sendNotification stays Prisma with writes on (its own
 * 'notifications.send-log' closure, packet50-B, is off here).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const row = {
  tenantId: TENANT_ID,
  id: 'ns-1',
  channel: 'email',
  type: 'order_placed',
  enabled: true,
  config: { from: 'shop@example.com' },
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};
const REGISTRY = Object.fromEntries(
  ['notifications.reads', 'notifications.writes', 'notifications.send-log'].map((k) => [
    k,
    { owner: 'drizzle-migration', description: 'test', expiry: 'test' },
  ]),
);
const makeFlags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY,
    auditLog: () => {},
    warnLog: () => {},
  });
const writesOn = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'notifications.writes',
  });
type Handler = (t: string, p?: unknown[]) => Record<string, unknown>[];
function makeDb(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: any, opts?: unknown) => {
    options.push(opts);
    return fn({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}
function makePrisma() {
  return {
    notificationSetting: {
      upsert: jest.fn().mockResolvedValue(row),
      findFirst: jest.fn().mockResolvedValue(row),
      findMany: jest.fn().mockResolvedValue([row]),
      update: jest.fn().mockResolvedValue(row),
      delete: jest.fn().mockResolvedValue(row),
    },
    notificationLog: { create: jest.fn().mockResolvedValue({ id: 'log-1' }) },
  };
}
const emailQueue = { send: jest.fn().mockResolvedValue(undefined) };
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
const svc = (prisma: any, db: any, flags: any) =>
  new NotificationsService(prisma, emailQueue as never, db, flags);

describe('notifications.writes selection', () => {
  it('default off: settings CRUD stays Prisma, db untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDb(() => [row]);
    const s = svc(prisma, database, makeFlags({}));
    await inTenant(() =>
      s.createSetting({ channel: 'email', type: 'order_placed' }),
    );
    await inTenant(() => s.updateSetting('ns-1', { enabled: false }));
    await inTenant(() => s.removeSetting('ns-1'));
    expect(prisma.notificationSetting.upsert).toHaveBeenCalledTimes(1);
    expect(prisma.notificationSetting.update).toHaveBeenCalledTimes(1);
    expect(prisma.notificationSetting.delete).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: upsert ON CONFLICT tenant target, provided-only legs', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDb(() => [row]);
    const s = svc(prisma, database, writesOn());
    const result = await inTenant(() =>
      s.createSetting({ channel: 'email', type: 'order_placed', enabled: false }),
    );
    expect(result).toEqual(row);
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    expect(calls[0].text).toContain(
      'ON CONFLICT (tenant_id, channel, type) DO UPDATE',
    );
    expect(calls[0].text).toContain('WHERE ns.tenant_id = $1');
    expect(calls[0].params?.[0]).toBe(TENANT_ID);
    // enabled provided=false, config not provided
    expect(calls[0].params?.slice(4)).toEqual([true, false, false, null]);
    expect(prisma.notificationSetting.upsert).not.toHaveBeenCalled();
  });

  it('enabled: update binds provided fields + jsonb, delete returns row', async () => {
    const { database, calls } = makeDb(() => [row]);
    const s = svc(makePrisma(), database, writesOn());
    await inTenant(() =>
      s.updateSetting('ns-1', { config: { from: 'a@b.c' } }),
    );
    expect(calls[0].text).toContain('config = $3::jsonb');
    expect(calls[0].text).toContain('WHERE ns.tenant_id = $1 AND ns.id = $2');
    expect(calls[0].params).toEqual([
      TENANT_ID,
      'ns-1',
      JSON.stringify({ from: 'a@b.c' }),
    ]);
    await expect(inTenant(() => s.removeSetting('ns-1'))).resolves.toEqual(row);
    expect(calls[1].text).toContain('DELETE FROM "NotificationSetting"');
  });

  it('enabled: missing id -> NotFound (P2025 mapped), unique -> P2002', async () => {
    const missing = makeDb(() => []);
    const s = svc(makePrisma(), missing.database, writesOn());
    await expect(
      inTenant(() => s.updateSetting('nope', { enabled: true })),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(inTenant(() => s.removeSetting('nope'))).rejects.toThrow(
      'Notification setting not found',
    );
    const dup = makeDb(() => {
      throw Object.assign(new Error('dup'), { code: '23505' });
    });
    const s2 = svc(makePrisma(), dup.database, writesOn());
    await expect(
      inTenant(() => s2.updateSetting('ns-1', { type: 'x' })),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('sendNotification Prisma with writes on, send-log off', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDb(() => [row]);
    const s = svc(prisma, database, writesOn());
    await inTenant(() =>
      s.sendNotification({
        channel: 'email',
        eventType: 'order_placed',
        recipient: 'c@example.com',
        content: 'hi',
      }),
    );
    expect(prisma.notificationSetting.findFirst).toHaveBeenCalled();
    expect(prisma.notificationLog.create).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but unwired: throws, no Prisma fallback', async () => {
    const prisma = makePrisma();
    const s = svc(prisma, undefined, writesOn());
    await expect(
      inTenant(() => s.createSetting({ channel: 'sms', type: 'otp' })),
    ).rejects.toThrow('notifications.writes');
    expect(prisma.notificationSetting.upsert).not.toHaveBeenCalled();
  });
});
