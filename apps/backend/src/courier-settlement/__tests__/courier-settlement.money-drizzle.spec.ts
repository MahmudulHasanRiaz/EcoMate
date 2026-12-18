import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { money, moneyToString } from '../../common/finance/money';
import { CourierSettlementAdjustmentsService } from '../adjustments.service';
import { CourierSettlementFinalizeService } from '../courier-settlement-finalize.service';
import {
  buildCorrectionEntryExact,
  buildFinalizationEntryExact,
} from '../courier-settlement-money-drizzle.repository';

/**
 * Packet23-C courier-settlement money closures (flag OFF;
 * coordinator registers keys + env, all requiring
 * 'accounting.journal-posting'). Golden embedded-PG proof:
 * packet23c-pos-courier-money.golden.spec.ts. Import commit +
 * source-class adjustment create stay Prisma-pinned.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'accounting.journal-posting': { owner: 't', description: 't', expiry: 't' },
  'courier-settlement.adjustments': {
    owner: 't', description: 't', expiry: 't',
    requires: ['accounting.journal-posting'],
  },
  'courier-settlement.finalize': {
    owner: 't', description: 't', expiry: 't',
    requires: ['accounting.journal-posting'],
  },
  'courier-settlement.accounting-posting': {
    owner: 't', description: 't', expiry: 't',
    requires: ['accounting.journal-posting'],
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
const enabled = (key: string) =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: `${key},accounting.journal-posting`,
  });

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
  return { database: { withTenant }, withTenant, calls };
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

function adjustmentsSvc(prisma: unknown, database: unknown, flags: unknown) {
  return new CourierSettlementAdjustmentsService(
    prisma as never, {} as never, {} as never, {} as never,
    {} as never, {} as never, undefined,
    database as never, flags as never,
  );
}

describe('packet23-C courier-settlement money closures', () => {
  it('default off: reverse stays Prisma, db untouched', async () => {
    const prisma = {
      courierSettlementAdjustment: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
    const { database, withTenant } = makeDatabase(() => []);
    const svc = adjustmentsSvc(prisma, database, makeFlags({}));
    await expect(
      inTenant(() => svc.reverse('adj-1', 'why', 'u1')),
    ).rejects.toThrow('Adjustment not found');
    expect(prisma.courierSettlementAdjustment.findFirst).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('adjustments on: source-class create stays Prisma-pinned (rematch)', async () => {
    const prisma = {
      courierSettlementInvoice: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
    const { database, withTenant } = makeDatabase(() => []);
    const svc = adjustmentsSvc(
      prisma, database, enabled('courier-settlement.adjustments'),
    );
    await expect(
      inTenant(() =>
        svc.create({
          invoiceId: 'inv-1', adjustmentClass: 'source',
          field: 'consignmentId', adjustedValue: 'TRK-1',
        }),
      ),
    ).rejects.toThrow('Invoice not found');
    expect(prisma.courierSettlementInvoice.findFirst).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('adjustments on but journal-posting off: closure stays off (requires)', async () => {
    const prisma = {
      courierSettlementAdjustment: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
    const { database, withTenant } = makeDatabase(() => []);
    const flags = makeFlags({
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURES: 'courier-settlement.adjustments',
    });
    const svc = adjustmentsSvc(prisma, database, flags);
    await expect(
      inTenant(() => svc.reverse('adj-1', 'why', 'u1')),
    ).rejects.toThrow('Adjustment not found');
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('finalize on: discard locks + deletes in money tx; finalized refuses', async () => {
    const ok = makeDatabase((text) => {
      if (text.includes('FOR UPDATE')) return [{ state: 'READY_FOR_REVIEW' }];
      return [];
    });
    const svc = new CourierSettlementFinalizeService(
      {} as never, {} as never, {} as never, {} as never, {} as never,
      ok.database as never, enabled('courier-settlement.finalize'),
    );
    const out = await inTenant(() => svc.discard('inv-1'));
    expect(out).toEqual({ invoiceId: 'inv-1', deleted: true });
    expect(
      ok.calls.some((c) => c.text.includes('DELETE FROM "CourierSettlementInvoice"')),
    ).toBe(true);

    const fin = makeDatabase(() => [{ state: 'ACCOUNTING_POSTED' }]);
    const svc2 = new CourierSettlementFinalizeService(
      {} as never, {} as never, {} as never, {} as never, {} as never,
      fin.database as never, enabled('courier-settlement.finalize'),
    );
    await expect(inTenant(() => svc2.discard('inv-1'))).rejects.toThrow(
      'financially finalized',
    );
    expect(fin.calls.some((c) => c.text.includes('DELETE'))).toBe(false);
  });

  it('exact correction builder: 1.005-class delta + rejection message', () => {
    const entry = buildCorrectionEntryExact({
      deltaG: money('0'),
      deltaC: money('1.005'),
      deltaN: money('-1.005'),
      counterpart: 'net',
    });
    expect(entry.rejected).toBe(false);
    expect(entry.lines.map((l) => [l.account, moneyToString(l.debit), moneyToString(l.credit)])).toEqual([
      ['cash', '0', '1.01'],
      ['expense', '1.01', '0'],
    ]);
    const rejected = buildCorrectionEntryExact({
      deltaG: money('10'), deltaC: money('0'), deltaN: money('0'),
      counterpart: null,
    });
    expect(rejected.rejected).toBe(true);
    expect(rejected.rejectionReason).toContain('10.00');
  });

  it('exact finalization builder: residual to variance, balanced', () => {
    const entry = buildFinalizationEntryExact({
      gross: money('1000.005'), charges: money('100'), net: money('850'),
    });
    expect(entry.balanced).toBe(true);
    expect(moneyToString(entry.residual)).toBe('50.01');
    expect(entry.lines.map((l) => l.account)).toEqual([
      'cash', 'expense', 'variance', 'clearing',
    ]);
  });
});
