import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { NotificationsService } from '../notifications.service';
import {
  NotificationsSendLogDrizzleRepository,
  selectNotificationsSendLog,
} from '../notifications-send-log-drizzle.repository';

/**
 * Packet50-B unit: 'notifications.send-log' selection + SQL
 * shape + sendNotification branch parity. Flag OFF /
 * context-less = Prisma; enabled-but-unwired throws
 * pre-dispatch; one flag picks both DB legs, email dispatch
 * shared exactly once, never dual-executed. Real-DB
 * equivalence + isolation is the packet50b golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'notifications.send-log': {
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
          DRIZZLE_CLOSURES: 'notifications.send-log',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}

const logRow = {
  tenantId: TENANT,
  id: 'log-1',
  channel: 'email',
  eventType: 'order_created',
  recipient: 'a@example.com',
  subject: 'Hi',
  content: 'Body',
  status: 'pending',
  error: null,
  metadata: { performedBy: 'user-1' },
  sentAt: new Date('2026-12-18T00:00:00.000Z'),
};

function makeRepo(setting: { enabled: boolean } | null = { enabled: true }) {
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
          if (sql.startsWith('SELECT enabled')) {
            return setting ? [setting] : [];
          }
          // Echo the bound status/error so branch parity is visible.
          return [
            {
              ...logRow,
              channel: params?.[2],
              eventType: params?.[3],
              recipient: params?.[4],
              subject: params?.[5],
              content: params?.[6],
              status: params?.[7],
              error: params?.[8],
              metadata: JSON.parse(params?.[9] as string),
            },
          ];
        },
      });
    },
  };
  return {
    repo: new NotificationsSendLogDrizzleRepository(database as never),
    database,
    calls,
    options,
  };
}

describe('packet50-B send-log selector', () => {
  it('flag OFF / unwired flags = Prisma (null), even in context', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectNotificationsSendLog(repo, makeFlags(false))).toBeNull();
      expect(selectNotificationsSendLog(repo, undefined)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { repo } = makeRepo();
    expect(selectNotificationsSendLog(repo, makeFlags(true))).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectNotificationsSendLog(repo, makeFlags(true))).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() =>
        selectNotificationsSendLog(undefined, makeFlags(true)),
      ).toThrow(/notifications\.send-log.*not wired/);
    });
  });
});

describe('packet50-B send-log SQL shape', () => {
  it('setting lookup: enabled only, tenant_id=$1, read-only', async () => {
    const { repo, calls, options } = makeRepo({ enabled: false });
    await expect(
      repo.findSettingEnabled(TENANT, 'email', 'order_created'),
    ).resolves.toEqual({ enabled: false });
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('SELECT enabled FROM "NotificationSetting"');
    expect(calls[0].sql).toContain(
      'WHERE tenant_id = $1 AND channel = $2 AND type = $3',
    );
    expect(calls[0].sql).not.toContain('config');
    expect(calls[0].params).toEqual([TENANT, 'email', 'order_created']);
  });

  it('missing setting maps null', async () => {
    const { repo } = makeRepo(null);
    await expect(
      repo.findSettingEnabled(TENANT, 'email', 'x'),
    ).resolves.toBeNull();
  });

  it('log create: one write tx, tenant_id bound, undefined -> null', async () => {
    const { repo, calls, options } = makeRepo();
    const row = await repo.createLog(TENANT, {
      channel: 'email',
      eventType: 'order_created',
      recipient: 'a@example.com',
      status: 'failed',
      error: 'boom',
      metadata: {},
    });
    expect(row.status).toBe('failed');
    expect(row.error).toBe('boom');
    expect(row.subject).toBeNull();
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('INSERT INTO "NotificationLog"');
    expect(calls[0].sql).toContain('(tenant_id, id, channel, "eventType"');
    expect(calls[0].sql).toContain('$10::jsonb');
    expect(calls[0].params?.[0]).toBe(TENANT);
    expect(calls[0].params?.[5]).toBeNull();
    expect(calls[0].params?.[6]).toBeNull();
    expect(calls[0].params?.[9]).toBe('{}');
  });
});

describe('packet50-B sendNotification parity', () => {
  const dto = {
    channel: 'email',
    eventType: 'order_created',
    recipient: 'a@example.com',
    subject: 'Hi',
    content: 'Body',
  };
  const boomPrisma = new Proxy(
    {},
    {
      get: () => {
        throw new Error('Prisma must not be touched on the Drizzle path');
      },
    },
  ) as never;

  function prismaFake(setting: { enabled: boolean } | null) {
    const creates: unknown[] = [];
    return {
      creates,
      prisma: {
        notificationSetting: { findFirst: async () => setting },
        notificationLog: {
          create: async ({ data }: { data: Record<string, unknown> }) => {
            creates.push(data);
            return {
              ...logRow,
              ...data,
              subject: data.subject ?? null,
              content: data.content ?? null,
              error: data.error ?? null,
            };
          },
        },
      },
    };
  }

  async function runBoth(
    setting: { enabled: boolean } | null,
    sendImpl: () => Promise<void>,
    input = dto,
  ) {
    const offSend = jest.fn(sendImpl);
    const { prisma, creates } = prismaFake(setting);
    const off = new NotificationsService(
      prisma as never,
      { send: offSend } as never,
      undefined,
      makeFlags(false),
    );
    const a = await runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
      off.sendNotification(input as never, 'user-1'),
    );

    const onSend = jest.fn(sendImpl);
    const { database, calls } = makeRepo(setting);
    const on = new NotificationsService(
      boomPrisma,
      { send: onSend } as never,
      database as never,
      makeFlags(true),
    );
    const b = await runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
      on.sendNotification(input as never, 'user-1'),
    );
    // Dispatch exactly once per path (or zero), never dual.
    expect(onSend.mock.calls.length).toBe(offSend.mock.calls.length);
    expect(creates).toHaveLength(1);
    expect(calls.filter((c) => c.sql.startsWith('INSERT'))).toHaveLength(1);
    expect(b).toEqual(a);
    return b;
  }

  it('missing setting: failed log, no dispatch', async () => {
    const out = await runBoth(null, async () => {
      throw new Error('must not dispatch');
    });
    expect(out.status).toBe('failed');
    expect(out.error).toBe('Notification setting not found');
  });

  it('disabled setting: failed log, no dispatch', async () => {
    const out = await runBoth({ enabled: false }, async () => {
      throw new Error('must not dispatch');
    });
    expect(out.error).toBe('Notification setting is disabled');
  });

  it('enabled + enqueue ok: pending log, dispatch once', async () => {
    const out = await runBoth({ enabled: true }, async () => undefined);
    expect(out.status).toBe('pending');
    expect(out.error).toBeNull();
  });

  it('enabled + enqueue throws: failed log with message', async () => {
    const out = await runBoth({ enabled: true }, async () => {
      throw new Error('queue down');
    });
    expect(out.status).toBe('failed');
    expect(out.error).toBe('queue down');
  });

  it('non-email channel: channel_not_implemented, no dispatch', async () => {
    const out = await runBoth(
      { enabled: true },
      async () => {
        throw new Error('must not dispatch');
      },
      { ...dto, channel: 'sms' },
    );
    expect(out.error).toBe('channel_not_implemented: sms');
  });

  it('context-less flag ON stays Prisma', async () => {
    const { prisma, creates } = prismaFake({ enabled: true });
    const send = jest.fn(async () => undefined);
    const svc = new NotificationsService(
      prisma as never,
      { send } as never,
      undefined,
      makeFlags(true),
    );
    const out = await svc.sendNotification(dto as never);
    expect(out.status).toBe('pending');
    expect(creates).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
