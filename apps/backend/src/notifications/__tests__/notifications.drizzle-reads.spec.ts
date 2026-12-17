jest.mock('../../queue/email-queue/email-queue.service', () => ({
  EmailQueueService: class {},
}));

// Module-wiring tests import the real NotificationsModule; stub its
// pre-existing PrismaModule/QueueModule imports (Bull/Redis + tenant
// DB config) while keeping DatabaseModule/ClosureFlagsModule real.
// The Prisma stub reads its value from a holder set before compile.
jest.mock('../../prisma/prisma.module', () => {
  const { Global, Module } = require('@nestjs/common');
  const { PrismaService } = require('../../prisma/prisma.service');

  @Global()
  @Module({
    providers: [
      {
        provide: PrismaService,
        useFactory: () => (globalThis as any).__notificationsPrismaStub,
      },
    ],
    exports: [PrismaService],
  })
  class PrismaModule {}
  return { PrismaModule };
});

jest.mock('../../queue/queue.module', () => {
  const { Global, Module } = require('@nestjs/common');
  const {
    EmailQueueService,
  } = require('../../queue/email-queue/email-queue.service');

  @Global()
  @Module({
    providers: [
      { provide: EmailQueueService, useValue: { send: async () => {} } },
    ],
    exports: [EmailQueueService],
  })
  class QueueModule {}
  return { QueueModule };
});

import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { NotificationsModule } from '../notifications.module';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { NotificationsService } from '../notifications.service';
import {
  mapNotificationLogRow,
  mapNotificationSettingRow,
} from '../notifications-drizzle.repository';

/**
 * Dual-path read tests (packet5, coupons pattern). Selection goes
 * through the closure-flag system only ('notifications.reads');
 * these tests build a real ClosureFlagsService from env objects so
 * the matrix below is the production selection logic, not a stub.
 *
 * Scope under test: ONLY findAllSettings/findAllLogs flip.
 * createSetting (upsert), updateSetting, removeSetting and
 * sendNotification stay on Prisma even with the closure enabled —
 * asserted below. Log rows carry recipient PII; the mapped shape
 * must match Prisma exactly, with no extra keys — asserted by key
 * order/equality below.
 *
 * 'notifications.reads' is NOT in the shipped registry yet — its
 * registry entry and env pass-throughs land in the integration
 * packet, which this batch must not touch. Every test therefore
 * passes an injected registry containing the key; there is
 * deliberately no real-shipped-registry test. Fakes only for
 * Prisma/DatabaseService: these prove flag selection, SQL/parameter
 * shape and row shape logic — they are NOT golden/equivalence proof
 * against a real DB (DEC-22), which must pass on staging before the
 * flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const rawSettingRow = {
  tenantId: TENANT_ID,
  id: 'setting-1',
  channel: 'email',
  type: 'order_confirmation',
  enabled: true,
  config: { fromName: 'Shop' },
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};

const rawLogRow = {
  tenantId: TENANT_ID,
  id: 'log-1',
  channel: 'email',
  eventType: 'order_confirmation',
  recipient: 'a@b.com',
  subject: 'Hi',
  content: 'x',
  status: 'pending',
  error: null,
  metadata: { performedBy: 'user-1' },
  sentAt: new Date('2026-12-03T09:00:00.000Z'),
};

function makePrisma() {
  return {
    notificationSetting: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-setting' }]),
      findFirst: jest.fn().mockResolvedValue({ id: 'prisma-setting' }),
      upsert: jest.fn().mockResolvedValue({ id: 'prisma-setting' }),
      update: jest.fn().mockResolvedValue({ id: 'prisma-setting' }),
      delete: jest.fn().mockResolvedValue({ id: 'prisma-setting' }),
    },
    notificationLog: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-log' }]),
      count: jest.fn().mockResolvedValue(41),
      create: jest
        .fn()
        .mockImplementation(({ data }: any) => ({ id: 'prisma-log', ...data })),
    },
  };
}

function makeDatabase(responses: Record<string, unknown>[][] = [[rawSettingRow]]) {
  const queue = [...responses];
  const query = jest.fn(async (_text: string, _params?: unknown[]) =>
    queue.length > 1 ? queue.shift()! : queue[0],
  );
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

const REGISTERED = {
  'notifications.reads': {
    owner: 'drizzle-migration',
    description:
      'Notifications module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the notifications Prisma read path at L3.',
  },
  'notifications.writes': {
    owner: 'drizzle-migration',
    description:
      'notifications module write closures (packet17-G) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the notifications Prisma write path at L3.',
  },
  // Packet50-B: registered here (off in every env below) so
  // sendNotification's own selector resolves; its dual-path
  // is covered by packet50b-send-log.spec/golden.
  'notifications.send-log': {
    owner: 'drizzle-migration',
    description: 'notifications send-log closure (packet50-B).',
    expiry: 'Remove with the notifications Prisma send path at L3.',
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

function listEnabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'notifications.reads',
  });
}

function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
  emailQueue: unknown = { send: jest.fn().mockResolvedValue(undefined) },
): NotificationsService {
  return new NotificationsService(
    prisma as never,
    emailQueue as never,
    database as never,
    flags,
  );
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('Row mapping (exact Prisma shape, no widening)', () => {
  it('mapNotificationSettingRow: key order, JSON config passthrough, null config', () => {
    const mapped = mapNotificationSettingRow({ ...rawSettingRow });
    expect(mapped).toEqual(rawSettingRow);
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'channel',
      'type',
      'enabled',
      'config',
      'createdAt',
      'updatedAt',
    ]);
    expect(mapped.config).toBe(rawSettingRow.config);
    expect(
      mapNotificationSettingRow({ ...rawSettingRow, config: null }).config,
    ).toBeNull();
    expect(
      mapNotificationSettingRow({ ...rawSettingRow, config: undefined })
        .config,
    ).toBeNull();
  });

  it('mapNotificationLogRow: key order, PII fields exact, nulls + JSON metadata', () => {
    const mapped = mapNotificationLogRow({ ...rawLogRow });
    expect(mapped).toEqual(rawLogRow);
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'channel',
      'eventType',
      'recipient',
      'subject',
      'content',
      'status',
      'error',
      'metadata',
      'sentAt',
    ]);
    expect(mapped.metadata).toBe(rawLogRow.metadata);
    const nulled = mapNotificationLogRow({
      ...rawLogRow,
      subject: null,
      content: null,
      error: 'boom',
      metadata: null,
    });
    expect(nulled.subject).toBeNull();
    expect(nulled.content).toBeNull();
    expect(nulled.error).toBe('boom');
    expect(nulled.metadata).toBeNull();
  });
});

describe('NotificationsService closure-flag read selection', () => {
  it('default off: settings/logs stay on Prisma with exact args, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, makeFlags({}));

    await expect(service.findAllSettings()).resolves.toEqual([
      { id: 'prisma-setting' },
    ]);
    expect(prisma.notificationSetting.findMany).toHaveBeenCalledWith();

    await expect(service.findAllLogs(2, 20, 'email', 'failed')).resolves.toEqual(
      {
        data: [{ id: 'prisma-log' }],
        meta: { total: 41, page: 2, perPage: 20, totalPages: 3 },
      },
    );
    expect(prisma.notificationLog.findMany).toHaveBeenCalledWith({
      where: { channel: 'email', status: 'failed' },
      skip: 20,
      take: 20,
      orderBy: { sentAt: 'desc' },
    });
    expect(prisma.notificationLog.count).toHaveBeenCalledWith({
      where: { channel: 'email', status: 'failed' },
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags/database unwired: Prisma path still works (existing constructor shape)', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma);
    await expect(service.findAllSettings()).resolves.toEqual([
      { id: 'prisma-setting' },
    ]);
    // Page/perPage clamping identical on the Prisma path.
    await expect(service.findAllLogs(0, 500)).resolves.toMatchObject({
      meta: { page: 1, perPage: 100 },
    });
    expect(prisma.notificationLog.findMany).toHaveBeenCalledWith({
      where: {},
      skip: 0,
      take: 100,
      orderBy: { sentAt: 'desc' },
    });
  });

  it('master off: list entry and override alone never enable Drizzle', async () => {
    for (const env of [
      { DRIZZLE_CLOSURES: 'notifications.reads' },
      { DRIZZLE_CLOSURE_NOTIFICATIONS_READS: 'true' },
    ]) {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase();
      const service = makeService(prisma, database, makeFlags(env));
      await expect(inTenant(() => service.findAllSettings())).resolves.toEqual(
        [{ id: 'prisma-setting' }],
      );
      expect(withTenant).not.toHaveBeenCalled();
    }
  });

  it('list enable: findAllSettings runs tenant-scoped pure SQL, bare array unchanged', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([[rawSettingRow]]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() => service.findAllSettings());

    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "NotificationSetting"');
    expect(sql).toContain('tenant_id AS "tenantId"');
    expect(sql).toContain(`("createdAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain(`("updatedAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain('WHERE tenant_id = $1');
    expect(sql).toContain('ORDER BY "createdAt" ASC, id ASC');
    expect(sql).not.toContain('LIMIT');
    expect(params).toEqual([TENANT_ID]);
    expect(result).toEqual([rawSettingRow]);
    expect(prisma.notificationSetting.findMany).not.toHaveBeenCalled();
  });

  it('list enable: findAllLogs filters + paginates in one tx, exact data/meta', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [rawLogRow],
      [{ total: '41' }],
    ]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() =>
      service.findAllLogs(2, 20, 'email', 'failed'),
    );

    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(2);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "NotificationLog"');
    expect(sql).toContain('tenant_id AS "tenantId"');
    expect(sql).toContain(`("sentAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain('WHERE tenant_id = $1 AND channel = $2 AND status = $3');
    expect(sql).toContain('ORDER BY "sentAt" DESC, id DESC');
    expect(sql).toContain('LIMIT $4 OFFSET $5');
    // Filter values bound, never interpolated into the SQL text.
    expect(sql).not.toContain('failed');
    expect(params).toEqual([TENANT_ID, 'email', 'failed', 20, 20]);

    const [countSql, countParams] = query.mock.calls[1];
    expect(countSql).toContain(
      'SELECT count(*)::text AS total FROM "NotificationLog"',
    );
    expect(countSql).toContain(
      'WHERE tenant_id = $1 AND channel = $2 AND status = $3',
    );
    expect(countParams).toEqual([TENANT_ID, 'email', 'failed']);

    expect(result).toEqual({
      data: [rawLogRow],
      meta: { total: 41, page: 2, perPage: 20, totalPages: 3 },
    });
    expect(prisma.notificationLog.findMany).not.toHaveBeenCalled();
    expect(prisma.notificationLog.count).not.toHaveBeenCalled();
  });

  it('list enable: findAllLogs no/one filter placeholder numbering + clamping', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[], [{ total: '0' }]]);
    const service = makeService(prisma, database, listEnabledFlags());

    // No filters, page/perPage clamped identically to Prisma path.
    const empty = await inTenant(() => service.findAllLogs(0, 500));
    expect(query.mock.calls[0][0]).toContain('WHERE tenant_id = $1');
    expect(query.mock.calls[0][0]).toContain('LIMIT $2 OFFSET $3');
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, 100, 0]);
    expect(query.mock.calls[1][1]).toEqual([TENANT_ID]);
    expect(empty).toEqual({
      data: [],
      meta: { total: 0, page: 1, perPage: 100, totalPages: 0 },
    });

    // Status only: single bound filter at $2; empty-string channel is
    // falsy and omitted, exactly as the Prisma where builder.
    const { database: db2, query: q2 } = makeDatabase([[], [{ total: '0' }]]);
    const service2 = makeService(prisma, db2, listEnabledFlags());
    await inTenant(() => service2.findAllLogs(1, 20, '', 'pending'));
    expect(q2.mock.calls[0][0]).toContain(
      'WHERE tenant_id = $1 AND status = $2',
    );
    expect(q2.mock.calls[0][0]).toContain('LIMIT $3 OFFSET $4');
    expect(q2.mock.calls[0][1]).toEqual([TENANT_ID, 'pending', 20, 0]);
  });

  it('override true (no list entry): settings read via Drizzle, Prisma untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([[rawSettingRow]]);
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURE_NOTIFICATIONS_READS: 'true',
      }),
    );
    await expect(inTenant(() => service.findAllSettings())).resolves.toEqual([
      rawSettingRow,
    ]);
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.notificationSetting.findMany).not.toHaveBeenCalled();
  });

  it('override false beats list entry: Prisma path (rollback lever)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'notifications.reads',
        DRIZZLE_CLOSURE_NOTIFICATIONS_READS: 'false',
      }),
    );
    await expect(inTenant(() => service.findAllSettings())).resolves.toEqual([
      { id: 'prisma-setting' },
    ]);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort match: listed tenant reads via Drizzle; mismatch/no-context stays Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([[rawSettingRow]]);
    const matched = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'notifications.reads',
        DRIZZLE_CLOSURE_NOTIFICATIONS_READS_TENANTS: `${OTHER_TENANT_ID},${TENANT_ID}`,
      }),
    );
    await expect(inTenant(() => matched.findAllSettings())).resolves.toEqual([
      rawSettingRow,
    ]);
    expect(withTenant).toHaveBeenCalledTimes(1);

    const mismatched = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'notifications.reads',
        DRIZZLE_CLOSURE_NOTIFICATIONS_READS_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await expect(inTenant(() => mismatched.findAllSettings())).resolves.toEqual(
      [{ id: 'prisma-setting' }],
    );

    const noContext = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'notifications.reads',
        DRIZZLE_CLOSURE_NOTIFICATIONS_READS_TENANTS: TENANT_ID,
      }),
    );
    await expect(noContext.findAllSettings()).resolves.toEqual([
      { id: 'prisma-setting' },
    ]);
    expect(withTenant).toHaveBeenCalledTimes(1);
  });

  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma, undefined, listEnabledFlags());
    await expect(inTenant(() => service.findAllSettings())).rejects.toThrow(
      /not wired into NotificationsModule/,
    );
    await expect(inTenant(() => service.findAllLogs())).rejects.toThrow(
      /not wired into NotificationsModule/,
    );
    expect(prisma.notificationSetting.findMany).not.toHaveBeenCalled();
    expect(prisma.notificationLog.findMany).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom) };
    const service = makeService(prisma, database, listEnabledFlags());

    await expect(inTenant(() => service.findAllSettings())).rejects.toBe(boom);
    await expect(inTenant(() => service.findAllLogs())).rejects.toBe(boom);
    expect(prisma.notificationSetting.findMany).not.toHaveBeenCalled();
    expect(prisma.notificationLog.findMany).not.toHaveBeenCalled();
  });

  it('enabled without tenant context: fails before any query', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, listEnabledFlags());

    const err = await service.findAllSettings().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: 'TENANT_CONTEXT_REQUIRED',
      message: 'Tenant context is required',
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.notificationSetting.findMany).not.toHaveBeenCalled();
  });

  it('enabled: upsert/update/remove/send stay on Prisma (writes never flip)', async () => {
    const prisma = makePrisma();
    prisma.notificationSetting.findFirst.mockResolvedValue({ enabled: true });
    const emailQueue = { send: jest.fn().mockResolvedValue(undefined) };
    const { database, withTenant } = makeDatabase([[rawSettingRow]]);
    const service = makeService(
      prisma,
      database,
      listEnabledFlags(),
      emailQueue,
    );

    await inTenant(() =>
      service.createSetting({
        channel: 'email',
        type: 'order_confirmation',
      } as never),
    );
    expect(prisma.notificationSetting.upsert).toHaveBeenCalledTimes(1);

    await inTenant(() =>
      service.updateSetting('setting-1', { enabled: false } as never),
    );
    expect(prisma.notificationSetting.update).toHaveBeenCalledWith({
      where: { id: 'setting-1' },
      data: { enabled: false },
    });

    await inTenant(() => service.removeSetting('setting-1'));
    expect(prisma.notificationSetting.delete).toHaveBeenCalledWith({
      where: { id: 'setting-1' },
    });

    const log: any = await inTenant(() =>
      service.sendNotification({
        channel: 'email',
        eventType: 'order_confirmation',
        recipient: 'a@b.com',
        subject: 'Hi',
        content: 'x',
      } as never),
    );
    expect(emailQueue.send).toHaveBeenCalledTimes(1);
    expect(log.status).toBe('pending');
    expect(prisma.notificationLog.create).toHaveBeenCalledTimes(1);

    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: update/remove missing setting still throws the Prisma-path 404', async () => {
    const prisma = makePrisma();
    prisma.notificationSetting.findFirst.mockResolvedValue(null);
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, listEnabledFlags());

    await expect(
      inTenant(() => service.updateSetting('nope', {} as never)),
    ).rejects.toThrow(NotFoundException);
    await expect(inTenant(() => service.removeSetting('nope'))).rejects.toThrow(
      'Notification setting not found',
    );
    expect(withTenant).not.toHaveBeenCalled();
  });

  describe('module wiring', () => {
    const savedEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...savedEnv };
      delete (globalThis as any).__notificationsPrismaStub;
    });

    it('flag-off boot needs no DB URL and reads via Prisma', async () => {
      delete process.env.DATABASE_URL;
      delete process.env.TENANT_DATABASE_URL;
      delete process.env.DRIZZLE_DATABASE_ENABLED;
      delete process.env.DRIZZLE_CLOSURES;
      delete process.env.DRIZZLE_CLOSURE_NOTIFICATIONS_READS;
      const prisma = makePrisma();
      (globalThis as any).__notificationsPrismaStub = prisma;
      // Flags overridden with the injected registry:
      // 'notifications.reads' is not in the shipped registry until
      // the integration packet, so the real provider would
      // (correctly) throw on the unknown key in test env.
      // Everything else is the real module wiring.
      const moduleRef = await Test.createTestingModule({
        imports: [NotificationsModule],
      })
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(makeFlags({}))
        .compile();
      try {
        const service = moduleRef.get(NotificationsService);
        await expect(service.findAllSettings()).resolves.toEqual([
          { id: 'prisma-setting' },
        ]);
        expect(prisma.notificationSetting.findMany).toHaveBeenCalledTimes(1);
      } finally {
        await moduleRef.close();
      }
    });

    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      (globalThis as any).__notificationsPrismaStub = prisma;
      const { database, withTenant } = makeDatabase([[rawSettingRow]]);
      const moduleRef = await Test.createTestingModule({
        imports: [NotificationsModule],
      })
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const service = moduleRef.get(NotificationsService);
        await expect(inTenant(() => service.findAllSettings())).resolves.toEqual(
          [rawSettingRow],
        );
        expect(withTenant).toHaveBeenCalledTimes(1);
        expect(prisma.notificationSetting.findMany).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
