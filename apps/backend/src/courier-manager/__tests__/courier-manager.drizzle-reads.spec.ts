import { WebhookAttemptOutcome } from '@prisma/client';
import { runWithTenant } from '../../tenancy/tenant-context';
import { WebhookAttemptService } from '../webhook-attempt.service';
import { CourierAccountsService } from '../courier-accounts.service';
import { CourierCustomerHistoryService } from '../courier-customer-history.service';
import { CourierManagerController } from '../courier-manager.controller';
import { CourierTrackingService } from '../courier-tracking.service';
import { CourierManagerDrizzleRepository } from '../courier-manager-drizzle.repository';

/**
 * Dual-path tests (packet9 batch B, customers/media pattern).
 * Scope: 'courier-manager.reads' closure ONLY — webhook attempts
 * (9 sites), history report-cache + calibration (4), channel
 * assignments (9), default-office-note (2), plus packet11-C
 * reads (48: channel-options sources, tracking, manager probes,
 * controller lookup, webhook resolution/helpers). Secrets/
 * credentials, all writes and settlement stay Prisma even with
 * the closure enabled; no SQL issued here may name a secret
 * column (asserted).
 *
 * 'courier-manager.reads' is NOT in the shipped registry yet —
 * registry entry + env companions land in the integration packet
 * (coordinator-owned). Selection is therefore driven by a fake
 * ClosureFlagsService; fakes prove selection, SQL/parameter shape
 * and row shape — NOT golden equivalence (DEC-22), which lives in
 * test/golden/courier-manager.golden.spec.ts.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const RECEIVED = new Date('2026-12-01T10:00:00.000Z');

type QueryCall = { sql: string; params: unknown[]; options: unknown };

function makeDb(handler: (sql: string, params: unknown[]) => unknown[]) {
  const calls: QueryCall[] = [];
  const database = {
    withTenant: jest.fn(
      async (
        tenantId: string,
        fn: (tx: unknown) => Promise<unknown>,
        options: unknown,
      ) => {
        expect(tenantId).toBe(TENANT_ID);
        const tx = {
          query: async (sql: string, params: unknown[] = []) => {
            calls.push({ sql, params, options });
            return handler(sql, params);
          },
        };
        return fn(tx);
      },
    ),
  };
  return { database: database as never, calls };
}

const flagsOn = { isClosureEnabled: jest.fn(() => true) } as never;
const flagsOff = { isClosureEnabled: jest.fn(() => false) } as never;

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

function expectNoSecretColumns(calls: QueryCall[]) {
  for (const c of calls) {
    expect(c.sql).not.toMatch(
      /"(credentialsEnc|apiKeyEnc|secretKeyEnc|webhookSecretEnc|apiKey|secretKey|webhookSecret|password|credentials|accessToken|refreshToken|clientSecret|pathaoIntegrationSecret)"/,
    );
    // Explicit tenant predicate, or tenant_id bound as $1 on INSERT.
    expect(c.sql).toMatch(/tenant_id = \$1|\(tenant_id,/);
    expect(c.params[0]).toBe(TENANT_ID);
  }
}

const assignmentRow = {
  id: 'asg-1',
  courier: 'pathao',
  accountId: 'acc-1',
  channelKind: 'website',
  channelRefId: 'native',
  channelName: null,
  separateStoreShopId: null,
  createdAt: RECEIVED,
  updatedAt: RECEIVED,
};

describe('courier-manager drizzle dual-path', () => {
  describe('webhook attempts', () => {
    it('flag off: logAttempt stays on Prisma, database untouched', async () => {
      const prisma = {
        webhookAttempt: {
          create: jest.fn().mockResolvedValue({ id: 'prisma-1' }),
        },
      };
      const { database, calls } = makeDb(() => []);
      const svc = new WebhookAttemptService(
        prisma as never, undefined, database, flagsOff,
      );
      const id = await inTenant(() =>
        svc.logAttempt({
          courier: 'pathao', path: '/webhooks/courier/pathao',
          outcome: WebhookAttemptOutcome.SUCCESS,
        }),
      );
      expect(id).toBe('prisma-1');
      expect(prisma.webhookAttempt.create).toHaveBeenCalledTimes(1);
      expect(calls).toHaveLength(0);
    });

    it('flag on: startAttempt inserts tenant-predicated, returns id+receivedAt', async () => {
      const prisma = { webhookAttempt: { create: jest.fn() } };
      const { database, calls } = makeDb(() => [
        { id: 'att-1', receivedAt: RECEIVED },
      ]);
      const svc = new WebhookAttemptService(
        prisma as never, undefined, database, flagsOn,
      );
      const out = await inTenant(() =>
        svc.startAttempt('pathao', '/p', 'corr-1', '1.2.3.4', 'key-1'),
      );
      expect(out).toEqual({ id: 'att-1', receivedAt: RECEIVED });
      expect(prisma.webhookAttempt.create).not.toHaveBeenCalled();
      expect(calls[0].sql).toContain('INSERT INTO "WebhookAttempt"');
      expect(calls[0].params).toContain('key-1');
      expect(calls[0].options).toEqual({
        accessMode: 'read-write', operationClass: 'write',
      });
      expectNoSecretColumns(calls);
    });

    it('flag on: unique violation rethrown as P2002 (controller replay contract)', async () => {
      const { database } = makeDb(() => {
        const err = new Error('duplicate key') as Error & { code: string };
        err.code = '23505';
        throw err;
      });
      const svc = new WebhookAttemptService(
        {} as never, undefined, database, flagsOn,
      );
      await expect(
        inTenant(() => svc.startAttempt('pathao', '/p', undefined, undefined, 'k')),
      ).rejects.toMatchObject({ code: 'P2002' });
    });

    it('flag on: completeAttempt missing row throws P2025', async () => {
      const { database, calls } = makeDb(() => []);
      const svc = new WebhookAttemptService(
        {} as never, undefined, database, flagsOn,
      );
      await expect(
        inTenant(() =>
          svc.completeAttempt('att-x', {
            outcome: WebhookAttemptOutcome.SUCCESS,
          }),
        ),
      ).rejects.toMatchObject({ code: 'P2025' });
      expectNoSecretColumns(calls);
    });

    it('flag on: getSummary shapes the three reads identically', async () => {
      let n = 0;
      const { database, calls } = makeDb(() => {
        n += 1;
        if (n === 1) return [{ receivedAt: RECEIVED, responseStatus: 401 }];
        if (n === 2) return [{ receivedAt: RECEIVED }];
        return [{
          receivedAt: RECEIVED, outcome: 'AUTH_FAILED',
          message: 'bad sig', responseStatus: 401,
        }];
      });
      const svc = new WebhookAttemptService(
        {} as never, undefined, database, flagsOn,
      );
      const summary = await inTenant(() => svc.getSummary('pathao'));
      expect(summary).toEqual({
        lastReceivedAt: RECEIVED,
        lastSuccessAt: RECEIVED,
        lastFailureAt: RECEIVED,
        lastHttpStatus: 401,
        lastFailureReason: 'AUTH_FAILED: bad sig',
      });
      expect(calls).toHaveLength(3);
      expect(calls[0].options).toEqual({
        accessMode: 'read-only', operationClass: 'read',
      });
      expectNoSecretColumns(calls);
    });

    it('flag on: recent/detail keep exact Prisma select key order', async () => {
      const recentRaw = {
        id: 'att-1', receivedAt: RECEIVED, completedAt: null,
        durationMs: 12, responseStatus: 200, outcome: 'SUCCESS',
        failureStage: null, correlationId: 'c1', notificationType: null,
        consignmentId: 'CN1', invoice: 'INV1', courierEvent: null,
        message: null, isDuplicate: false, idempotencyKey: null,
        authResult: 'MATCHED',
      };
      const { database, calls } = makeDb((sql) =>
        sql.includes('"sourceIp"')
          ? [{
              id: 'att-1', courier: 'pathao', receivedAt: RECEIVED,
              completedAt: null, durationMs: 12, method: 'POST',
              path: '/p', responseStatus: 200, outcome: 'SUCCESS',
              failureStage: null, correlationId: 'c1', sourceIp: '1.2.3.4',
              authResult: 'MATCHED', notificationType: null,
              consignmentId: 'CN1', invoice: 'INV1', courierEvent: null,
              message: null, isDuplicate: false, idempotencyKey: null,
            }]
          : [recentRaw],
      );
      const svc = new WebhookAttemptService(
        {} as never, undefined, database, flagsOn,
      );
      const recent = (await inTenant(() =>
        svc.getRecentAttempts('pathao', { limit: 500 }),
      )) as Record<string, unknown>[];
      expect(Object.keys(recent[0])).toEqual(Object.keys(recentRaw));
      // limit clamped to MAX_RECENT_ATTEMPTS=50 before binding
      expect(calls[0].params[calls[0].params.length - 1]).toBe(50);
      const detail = (await inTenant(() =>
        svc.getAttemptDetail('att-1'),
      )) as Record<string, unknown>;
      expect(Object.keys(detail)).toEqual([
        'id', 'courier', 'receivedAt', 'completedAt', 'durationMs',
        'method', 'path', 'responseStatus', 'outcome', 'failureStage',
        'correlationId', 'sourceIp', 'authResult', 'notificationType',
        'consignmentId', 'invoice', 'courierEvent', 'message',
        'isDuplicate', 'idempotencyKey',
      ]);
      expectNoSecretColumns(calls);
    });
  });

  describe('channel assignments', () => {
    const encryption = {} as never;

    it('flag on: listAssignments maps view rows, no secret columns', async () => {
      const { database, calls } = makeDb(() => [assignmentRow]);
      const svc = new CourierAccountsService(
        {} as never, encryption, undefined, database, flagsOn,
      );
      const rows = await inTenant(() => svc.listAssignments('pathao'));
      expect(rows).toEqual([assignmentRow]);
      expect(calls[0].params).toEqual([TENANT_ID, 'pathao']);
      expectNoSecretColumns(calls);
    });

    it('flag on: createAssignment conflict + disabled-account parity', async () => {
      const conflictDb = makeDb((sql) => {
        if (sql.includes('"CourierCredentialSet"')) {
          return [{ id: 'acc-1', courier: 'pathao', label: 'Main', enabled: true }];
        }
        if (sql.includes('SELECT id FROM "CourierChannelAssignment"')) {
          return [{ id: 'asg-9' }];
        }
        return [];
      });
      const svc = new CourierAccountsService(
        {} as never, encryption, undefined, conflictDb.database, flagsOn,
      );
      await expect(
        inTenant(() =>
          svc.createAssignment({
            courier: 'pathao', accountId: 'acc-1', channelKind: 'website',
            channelRefId: 'native',
          }),
        ),
      ).rejects.toThrow(/already assigned for pathao \(assignment asg-9\)/);
      expectNoSecretColumns(conflictDb.calls);

      const disabledDb = makeDb(() => [
        { id: 'acc-1', courier: 'pathao', label: 'Main', enabled: false },
      ]);
      const svc2 = new CourierAccountsService(
        {} as never, encryption, undefined, disabledDb.database, flagsOn,
      );
      await expect(
        inTenant(() =>
          svc2.createAssignment({
            courier: 'pathao', accountId: 'acc-1', channelKind: 'website',
            channelRefId: 'native',
          }),
        ),
      ).rejects.toThrow(/is disabled — enable it before assigning/);
    });

    it('flag on: updateAssignment 404 + deleteAssignment', async () => {
      const missing = makeDb(() => []);
      const svc = new CourierAccountsService(
        {} as never, encryption, undefined, missing.database, flagsOn,
      );
      await expect(
        inTenant(() => svc.updateAssignment('nope', { channelName: 'x' })),
      ).rejects.toThrow('Channel assignment not found');
      await expect(
        inTenant(() => svc.deleteAssignment('nope')),
      ).rejects.toThrow('Channel assignment not found');

      let n = 0;
      const ok = makeDb(() => {
        n += 1;
        return n === 1 ? [{ id: 'asg-1' }] : [];
      });
      const svc2 = new CourierAccountsService(
        {} as never, encryption, undefined, ok.database, flagsOn,
      );
      await expect(
        inTenant(() => svc2.deleteAssignment('asg-1')),
      ).resolves.toEqual({ deleted: true });
      expectNoSecretColumns(ok.calls);
    });

    it('flag off: listAssignments stays on Prisma delegate', async () => {
      const prisma = {
        courierChannelAssignment: {
          findMany: jest.fn().mockResolvedValue([assignmentRow]),
        },
      };
      const { database, calls } = makeDb(() => []);
      const svc = new CourierAccountsService(
        prisma as never, encryption, undefined, database, flagsOff,
      );
      const rows = await inTenant(() => svc.listAssignments());
      expect(rows).toEqual([assignmentRow]);
      expect(calls).toHaveLength(0);
    });
  });

  describe('history cache + default note', () => {
    it('flag on: fresh cached report served without Prisma or courier fetch', async () => {
      const report = {
        success: 8, cancel: 2, total: 10, successRatio: 0.8,
        source: 'actual', schemaVersion: 3,
      };
      const prisma = {
        courierReportCache: { findFirst: jest.fn(), upsert: jest.fn() },
        courierCredentials: { findFirst: jest.fn() },
      };
      const { database, calls } = makeDb(() => [{
        report, courierStatus: 'fresh', fetchedAt: new Date(),
      }]);
      const svc = new CourierCustomerHistoryService(
        prisma as never, undefined, database, flagsOn,
      );
      const out = await inTenant(() =>
        svc.getCustomerHistory('redx', '01712345678'),
      );
      expect(out.cached).toBe(true);
      expect(out.report?.total).toBe(10);
      expect(prisma.courierReportCache.findFirst).not.toHaveBeenCalled();
      expect(prisma.courierCredentials.findFirst).not.toHaveBeenCalled();
      expectNoSecretColumns(calls);
    });

    it('flag on: default-note get/put via SystemSetting SQL', async () => {
      const prisma = {
        systemSetting: { findFirst: jest.fn(), upsert: jest.fn() },
      };
      const { database, calls } = makeDb((sql) =>
        sql.startsWith('SELECT') ? [{ value: 'call first' }] : [],
      );
      const controller = new CourierManagerController(
        {} as never, {} as never, prisma as never, {} as never,
        {} as never, undefined, undefined, undefined, database, flagsOn,
      );
      await expect(inTenant(() => controller.getDefaultNote())).resolves.toEqual({
        note: 'call first',
      });
      await expect(
        inTenant(() => controller.setDefaultNote({ note: 'new note' })),
      ).resolves.toEqual({ note: 'new note' });
      expect(prisma.systemSetting.findFirst).not.toHaveBeenCalled();
      expect(prisma.systemSetting.upsert).not.toHaveBeenCalled();
      expect(calls[1].sql).toContain('ON CONFLICT (tenant_id, key)');
      expectNoSecretColumns(calls);
    });
  });


  describe('packet11-C reads', () => {
    const encryption = {
      encrypt: jest.fn((v: string) => `enc:${v}`),
      decrypt: jest.fn((v: string) => v.replace(/^enc:/, '')),
    } as never;

    it('flag on: listChannelOptions five sources via SQL, labels only', async () => {
      const prisma = {
        store: { findMany: jest.fn() },
        warehouse: { findMany: jest.fn() },
        salesChannelEntity: { findMany: jest.fn() },
        courierChannelAssignment: { findMany: jest.fn() },
        courierCredentialSet: { findMany: jest.fn() },
      };
      const { database, calls } = makeDb((sql) => {
        if (sql.includes('FROM "Store"'))
          return [{ id: 'st-1', kind: 'NATIVE', name: 'Native', domainNormalised: null }];
        if (sql.includes('FROM "Warehouse"'))
          return [{ id: 'wh-1', name: 'Dhaka', isActive: true }];
        if (sql.includes('FROM "SalesChannelEntity"'))
          return [{ id: 'en-1', channel: 'MESSAGING', name: 'Page', isActive: true, sortOrder: 0 }];
        if (sql.includes('FROM "CourierChannelAssignment"'))
          return [{ ...assignmentRow, channelKind: 'showroom', channelRefId: 'wh-1' }];
        if (sql.includes('FROM "CourierCredentialSet"'))
          return [{ id: 'acc-1', label: 'Main' }];
        return [];
      });
      const svc = new CourierAccountsService(
        prisma as never, encryption, undefined, database, flagsOn,
      );
      const out = await inTenant(() => svc.listChannelOptions('pathao'));
      expect(out.map((o) => o.kind)).toEqual([
        'website', 'showroom', 'messaging',
      ]);
      expect(out[1].assignedAccountName).toBe('Main');
      expect(prisma.store.findMany).not.toHaveBeenCalled();
      expect(prisma.courierCredentialSet.findMany).not.toHaveBeenCalled();
      expect(calls).toHaveLength(5);
      const labelCall = calls.find((c) =>
        c.sql.includes('FROM "CourierCredentialSet"'),
      );
      expect(labelCall?.sql).toContain('SELECT id, label');
      expectNoSecretColumns(calls);
    });

    it('flag on: tracking order+dispatches and cache read via SQL', async () => {
      const prisma = {
        order: { findFirst: jest.fn() },
        courierReportCache: { findFirst: jest.fn(), upsert: jest.fn() },
        courierCredentials: { findFirst: jest.fn() },
        isRestoreWriteBlocked: jest.fn().mockResolvedValue(false),
      };
      const cache = {
        get: jest.fn().mockResolvedValue(null),
        set: jest.fn().mockResolvedValue(undefined),
      };
      const { database, calls } = makeDb((sql) => {
        if (sql.includes('FROM "Order"'))
          return [{ customerId: null, customerPhone: '01712345678', guestPhone: null }];
        if (sql.includes('FROM "Dispatch"'))
          return [{ courier: 'pathao', consignmentId: 'CN-1', trackingCode: 'TC-1' }];
        if (sql.includes('FROM "CourierReportCache"'))
          return [{
            report: {
              courier: 'pathao', phone: '01712345678', consignmentId: 'CN-1',
              configured: true, events: [], fetchedAt: RECEIVED.toISOString(),
              currentStatus: 'delivered',
            },
            courierStatus: 'delivered',
            fetchedAt: RECEIVED,
            expiresAt: new Date(Date.now() + 3_600_000),
          }];
        return [];
      });
      const svc = new CourierTrackingService(
        prisma as never, cache as never, {} as never, undefined,
        database, flagsOn,
      );
      const out = await inTenant(() => svc.getOrderTracking('ord-1'));
      expect(out.trackers).toHaveLength(1);
      expect(out.trackers[0].consignmentId).toBe('CN-1');
      expect(prisma.order.findFirst).not.toHaveBeenCalled();
      expect(prisma.courierReportCache.findFirst).not.toHaveBeenCalled();
      expectNoSecretColumns(calls);
    });

    it('flag on: controller legacy webhook lookup by displayId via SQL, update stays Prisma', async () => {
      const prisma = {
        order: {
          findFirst: jest.fn(),
          update: jest.fn().mockResolvedValue({}),
        },
      };
      const { database, calls } = makeDb(() => [{
        id: 'ord-1', courierStatus: null, courierTrackingCode: null,
        courierConsignmentId: null, trashedAt: null,
      }]);
      const controller = new CourierManagerController(
        {} as never, {} as never, prisma as never, {} as never,
        {} as never, undefined, undefined, undefined, database, flagsOn,
      );
      await expect(
        inTenant(() =>
          controller.webhook('pathao', {
            merchant_order_id: 'ORD-1', status: 'delivered',
          }),
        ),
      ).resolves.toEqual({ received: true });
      expect(prisma.order.findFirst).not.toHaveBeenCalled();
      expect(prisma.order.update).toHaveBeenCalledWith({
        where: { id: 'ord-1' },
        data: { courierStatus: 'Delivered' },
      });
      expect(calls[0].sql).toContain('"displayId" = $2');
      expect(calls[0].sql).not.toContain('trashedAt" IS NULL');
      expectNoSecretColumns(calls);
    });

    it('repository probes: tenant-predicated, parameterized, no secrets', async () => {
      const { database, calls } = makeDb((sql) => {
        if (sql.includes('count(*)')) return [{ n: '2' }];
        if (sql.includes('FROM "Order" o')) return [];
        return [{
          id: 'x-1', status: 'DELIVERED', orderId: 'ord-1',
          courierStatus: null, courierTrackingCode: null,
          courierConsignmentId: 'CN-1', trashedAt: null,
          timeline: [], shippingAddress: { address: 'Dhaka' },
          name: 'Delivered', statusName: 'Shipping',
        }];
      });
      const repo = new CourierManagerDrizzleRepository(database);
      await repo.orderByConsignmentId(TENANT_ID, 'CN-1', true);
      await repo.dispatchOrderId(TENANT_ID, 'pathao', 'CN-1');
      await repo.dispatchByConsignment(TENANT_ID, 'pathao', 'CN-1');
      await repo.hasProgressDispatch(TENANT_ID, 'ord-1');
      await expect(
        repo.dispatchCountWithConsignment(TENANT_ID, 'ord-1', 'pathao'),
      ).resolves.toBe(2);
      await repo.exchangeOrders(TENANT_ID, 'ord-1');
      await repo.liveDispatchesForOrders(TENANT_ID, 'pathao', ['ord-1']);
      await repo.orderWithStatusName(TENANT_ID, 'ord-1');
      await repo.openReturnForOrder(TENANT_ID, 'ord-1');
      await repo.orderStatusByName(TENANT_ID, 'Delivered');
      for (const c of calls) {
        expect(c.options).toEqual({
          accessMode: 'read-only', operationClass: 'read',
        });
      }
      expectNoSecretColumns(calls);
    });

    it('flag off: tracking stays on Prisma, database untouched', async () => {
      const prisma = {
        order: { findFirst: jest.fn().mockResolvedValue(null) },
      };
      const { database, calls } = makeDb(() => []);
      const svc = new CourierTrackingService(
        prisma as never, {} as never, {} as never, undefined,
        database, flagsOff,
      );
      await expect(inTenant(() => svc.getOrderTracking('ord-1'))).resolves.toEqual({
        orderId: 'ord-1', trackers: [],
      });
      expect(prisma.order.findFirst).toHaveBeenCalledTimes(1);
      expect(calls).toHaveLength(0);
    });
  });

  it('enabled but DatabaseService unwired throws, never silent Prisma', async () => {
    const svc = new WebhookAttemptService(
      {} as never, undefined, undefined, flagsOn,
    );
    await expect(
      inTenant(() => svc.getAttemptDetail('att-1')),
    ).rejects.toThrow(/DatabaseService is not wired/);
  });
});
