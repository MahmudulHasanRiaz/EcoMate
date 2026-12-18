import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CourierSettlementActivityService } from '../activity.service';
import { CourierSettlementMappingService } from '../column-mapping.service';
import { CourierSettlementExceptionsService } from '../exceptions.service';
import { CourierSettlementReconciliationService } from '../reconciliation.service';
import {
  CourierManagerDrizzleRepository,
  selectCourierManagerWrites,
} from '../../courier-manager/courier-manager-drizzle.repository';

/**
 * Packet19-D 'courier-settlement.writes' + 'courier-manager.writes'
 * dual-path tests (flag OFF; coordinator registers closures).
 * Golden embedded-PG proof: test/golden/packet19d-courier-writes.
 * Money posting / import / finalize / adjustments / accounting /
 * dispatch exactly-once / credentials stay Prisma-pinned.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'courier-settlement.reads': { owner: 't', description: 't', expiry: 't' },
  'courier-settlement.writes': { owner: 't', description: 't', expiry: 't' },
  'courier-manager.reads': { owner: 't', description: 't', expiry: 't' },
  'courier-manager.writes': { owner: 't', description: 't', expiry: 't' },
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = (key: string) =>
  makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: key });
type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
    options.push(opts);
    return (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const aliasRow = {
  tenantId: TENANT_ID, id: 'alias-1', courier: 'pathao',
  sourceHeader: 'Consignment ID', normalizedHeader: 'consignment_id',
  field: 'consignmentId', confidence: '0.60', origin: 'MANUAL',
  ambiguityCount: 0, active: false, createdBy: 'u1', lastUsedAt: null,
  createdAt: new Date(), updatedAt: new Date(),
};
const activityRow = {
  tenantId: TENANT_ID, id: 'act-1', invoiceId: 'inv-1', action: 'MAPPED',
  actor: 'u1', timestamp: new Date(), detail: {}, dedupeKey: null,
};

describe('packet19-D courier-settlement.writes', () => {
  it('default off: propose + record stay Prisma, db untouched', async () => {
    const prisma = {
      courierSettlementColumnAlias: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockResolvedValue({ ...aliasRow, confidence: 0.6 }),
      },
      courierSettlementActivity: {
        create: jest.fn().mockResolvedValue(activityRow),
      },
    };
    const { database, withTenant } = makeDatabase(() => []);
    const flags = makeFlags({});
    const activity = new CourierSettlementActivityService(
      prisma as never, database as never, flags,
    );
    const mapping = new CourierSettlementMappingService(
      prisma as never, activity, database as never, flags,
    );
    const out = await inTenant(() =>
      mapping.propose(
        { courier: 'pathao', sourceHeader: 'Consignment ID', field: 'consignmentId' },
        'u1',
      ),
    );
    expect(out.id).toBe('alias-1');
    expect(prisma.courierSettlementColumnAlias.create).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled propose: one write tx, tenant_id=$1, no secret/money column', async () => {
    const handler: Handler = (text) =>
      text.startsWith('INSERT INTO "CourierSettlementColumnAlias"')
        ? [aliasRow]
        : [];
    const { database, calls, options } = makeDatabase(handler);
    const flags = enabled('courier-settlement.writes');
    const activity = new CourierSettlementActivityService(
      {} as never, database as never, flags,
    );
    const mapping = new CourierSettlementMappingService(
      {} as never, activity, database as never, flags,
    );
    const out = await inTenant(() =>
      mapping.propose(
        { courier: 'pathao', sourceHeader: 'Consignment ID', field: 'consignmentId' },
        'u1',
      ),
    );
    expect(out.confidence).toBe(0.6);
    expect(options[0]).toEqual({ accessMode: 'read-write', operationClass: 'write' });
    for (const c of calls) {
      expect(c.text).toMatch(/tenant_id = \$1|\(tenant_id,/); // predicate or INSERT $1
      expect(c.params?.[0]).toBe(TENANT_ID);
      expect(c.text).not.toMatch(/Enc|credentials|journal|effectiveTotals/);
    }
  });

  it('enabled acknowledge red exception: exact NotFound, no update', async () => {
    const exRow = {
      tenantId: TENANT_ID, id: 'ex-1', invoiceId: 'inv-1', rowId: null,
      orderId: null, dispatchId: null, ruleId: 'R1', severity: 'red',
      status: 'open', blocked: true, message: 'm', context: {},
      resolvedAt: null, resolvedBy: null,
      createdAt: new Date(), updatedAt: new Date(),
    };
    const { database, calls } = makeDatabase(() => [exRow]);
    const flags = enabled('courier-settlement.writes');
    const activity = new CourierSettlementActivityService(
      {} as never, database as never, flags,
    );
    const exceptions = new CourierSettlementExceptionsService(
      {} as never, activity, database as never, flags,
    );
    await expect(
      inTenant(() => exceptions.acknowledge('inv-1', 'ex-1', 'u1')),
    ).rejects.toThrow('Red exceptions cannot be acknowledged');
    expect(calls.some((c) => c.text.startsWith('UPDATE'))).toBe(false);
  });

  it('enabled activity dedupe 23505 -> null (P2002 parity)', async () => {
    const handler: Handler = () => {
      const e = new Error('dup') as Error & { code: string };
      e.code = '23505';
      throw e;
    };
    const { database } = makeDatabase(handler);
    const activity = new CourierSettlementActivityService(
      {} as never, database as never, enabled('courier-settlement.writes'),
    );
    await expect(
      inTenant(() =>
        activity.record({ invoiceId: 'inv-1', action: 'MAPPED' as never, dedupeKey: 'k' }),
      ),
    ).resolves.toBeNull();
  });

  it('approveFinanceRule: credentials probe stays Prisma even when writes on', async () => {
    const ruleRow = {
      tenantId: TENANT_ID, id: 'rule-1', courier: 'pathao', format: null,
      netRule: 'declared_field', chargeComponents: [],
      residualThreshold: '100.00', tolerance: '1.00', identifierOrder: [],
      isPrecedence: 0, version: 1, note: null, approved: true,
      approvedById: 'u1', approvedAt: new Date(),
      createdAt: new Date(), updatedAt: new Date(),
    };
    const handler: Handler = (text) =>
      text.startsWith('INSERT INTO "CourierSettlementFinanceRule"')
        ? [ruleRow]
        : [];
    const { database, calls } = makeDatabase(handler);
    const flags = enabled('courier-settlement.writes');
    const prisma = {
      courierCredentials: {
        findFirst: jest.fn().mockResolvedValue({ id: 'cred-1' }),
      },
      courierSettlementFinanceRule: { findFirst: jest.fn(), create: jest.fn() },
    };
    const activity = new CourierSettlementActivityService(
      prisma as never, database as never, flags,
    );
    const exceptions = new CourierSettlementExceptionsService(
      prisma as never, activity, database as never, flags,
    );
    const recon = new CourierSettlementReconciliationService(
      prisma as never, activity, exceptions, {} as never,
      database as never, flags,
    );
    const out = await inTenant(() =>
      recon.approveFinanceRule({ courier: 'pathao', netRule: 'declared_field', actor: 'u1' }),
    );
    expect(out.id).toBe('rule-1');
    expect(prisma.courierCredentials.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.courierSettlementFinanceRule.create).not.toHaveBeenCalled();
    expect(calls.every((c) => !/CourierCredentials|Enc/.test(c.text))).toBe(true);
  });
});

describe('packet19-D courier-manager.writes', () => {
  it('selector off by default; timeline append one write tx when on', async () => {
    const { database, calls, options } = makeDatabase((text) =>
      text.startsWith('SELECT timeline')
        ? [{ timeline: [{ type: 'created' }] }]
        : [{ id: 'ord-1' }],
    );
    const repo = new CourierManagerDrizzleRepository(database as never);
    expect(
      selectCourierManagerWrites(repo, makeFlags({})),
    ).toBeNull();
    const sel = await inTenant(async () =>
      selectCourierManagerWrites(repo, enabled('courier-manager.writes')),
    );
    expect(sel?.tenantId).toBe(TENANT_ID);
    await sel!.repository.appendOrderTimeline(TENANT_ID, 'ord-1', {
      type: 'courier', status: 'DISPATCH_FAILED', note: 'x',
    });
    expect(options[0]).toEqual({ accessMode: 'read-write', operationClass: 'write' });
    const update = calls.find((c) => c.text.startsWith('UPDATE "Order"'));
    expect(update?.text).toContain('tenant_id = $1');
    expect(update?.text).not.toMatch(/courierStatus|total|payment/);
    expect(JSON.parse(update!.params![2] as string)).toHaveLength(2);
  });

  it('timeline append missing order -> P2025 (warn-skip parity)', async () => {
    const { database } = makeDatabase(() => []);
    const repo = new CourierManagerDrizzleRepository(database as never);
    await expect(
      repo.appendOrderTimeline(TENANT_ID, 'nope', { type: 'courier' }),
    ).rejects.toMatchObject({ code: 'P2025' });
  });
});
