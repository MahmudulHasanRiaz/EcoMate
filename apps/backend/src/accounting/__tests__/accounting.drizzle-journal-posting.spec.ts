import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { AccountingService } from '../accounting.service';
import { PaymentJournalService } from '../payment-journal.service';

/**
 * Packet22-B money closure ('accounting.journal-posting',
 * flag-off): createEntry/deleteEntry + payment-journal posters,
 * exact bignumber rounding-once, anchor exactly-once.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'accounting.reads': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'accounting.journal-posting': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
const makeFlags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: 'accounting.journal-posting',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const periodRow = {
  tenantId: TENANT_ID,
  id: 'per-1',
  name: 'December 2026',
  startDate: new Date('2026-12-01T00:00:00.000Z'),
  endDate: new Date('2026-12-31T23:59:59.999Z'),
  isClosed: false,
  createdAt: new Date('2026-12-01T00:00:00.000Z'),
  updatedAt: new Date('2026-12-01T00:00:00.000Z'),
};
const accountRow = (id: string, code: string) => ({
  tenantId: TENANT_ID,
  id,
  code,
  name: code,
  type: 'asset',
  parentId: null,
  description: null,
  isActive: true,
  isGroup: false,
  isSystem: false,
  createdBy: null,
  updatedBy: null,
  createdAt: new Date('2026-12-01T00:00:00.000Z'),
  updatedAt: new Date('2026-12-01T00:00:00.000Z'),
});
const entryRow = {
  tenantId: TENANT_ID,
  id: 'je-1',
  entryNo: 'JE-261217-0001',
  periodId: 'per-1',
  entryDate: new Date('2026-12-17T00:00:00.000Z'),
  description: 'test',
  totalDebit: '100.00',
  totalCredit: '100.00',
  isOpening: false,
  referenceNo: null,
  createdBy: 'user-1',
  updatedBy: null,
  createdAt: new Date('2026-12-17T10:00:00.000Z'),
  updatedAt: new Date('2026-12-17T10:00:00.000Z'),
};

function makeHarness(on: boolean, anchorOver: Record<string, unknown> = {}) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    if (text.includes('FROM "Payment" a'))
      return [
        {
          id: 'pay-1',
          journalEntryId: null,
          status: 'PAID',
          gatewayCode: 'bkash',
          accountId: 'acc-1',
          amount: '100.00',
          recordedBy: 'staff:user-1',
          recordedAt: new Date('2026-12-17T10:00:00.000Z'),
          createdAt: new Date('2026-12-17T10:00:00.000Z'),
          order__displayId: 'ORD-1',
          order__paymentOptionType: 'FULL_PAYMENT',
          ...anchorOver,
        },
      ];
    if (text.includes('"SystemSetting"')) return [{ value: 'true' }];
    if (text.startsWith('INSERT INTO "Account"')) return [];
    if (text.includes('FROM "Account"') && text.includes('code = $2'))
      return [{ id: 'acc-contra' }];
    if (text.includes('FROM "FinancialPeriod" p')) return [periodRow];
    if (text.includes('FROM "FinancialPeriod"') && text.includes('startDate'))
      return [{ id: 'per-1', name: 'December 2026', isClosed: false }];
    if (text.includes('FROM "Account" a'))
      return [
        accountRow('acc-1', 'bkash'),
        accountRow('acc-contra', 'courier-cod-clearing'),
      ];
    if (text.includes('"OrderCounter"')) return [{ date: '261217', seq: 1 }];
    if (text.startsWith('INSERT INTO "JournalEntry"')) return [entryRow];
    if (text.startsWith('INSERT INTO "JournalEntryLine"'))
      return [
        {
          tenantId: TENANT_ID,
          id: `line-${calls.length}`,
          entryId: 'je-1',
          accountId: params?.[2],
          debit: params?.[3],
          credit: params?.[4],
          description: params?.[5],
          createdAt: new Date('2026-12-17T10:00:00.000Z'),
          updatedAt: new Date('2026-12-17T10:00:00.000Z'),
        },
      ];
    if (text.startsWith('UPDATE "Payment"')) return [{ id: 'pay-1' }];
    if (text.includes('FROM "JournalEntry" e') && text.includes('FOR UPDATE'))
      return [entryRow];
    if (text.includes('FROM "Expense"')) return [];
    if (text.startsWith('DELETE FROM "JournalEntry"')) return [entryRow];
    return [];
  });
  const database = {
    withTenant: jest.fn(async (_t: string, fn: never) =>
      (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
    ),
  };
  const prisma = {
    payment: { findFirst: jest.fn().mockResolvedValue(null) },
    journalEntry: { findFirst: jest.fn().mockResolvedValue(null) },
    $transaction: jest.fn(),
  };
  const accounting = new AccountingService(
    prisma as never,
    database as never,
    makeFlags(on),
  );
  const journal = new PaymentJournalService(
    prisma as never,
    accounting,
    {} as never,
    database as never,
    makeFlags(on),
  );
  return { accounting, journal, prisma, calls };
}

const entryDto = {
  periodId: 'per-1',
  entryDate: '2026-12-17T00:00:00.000Z',
  description: 'test',
  lines: [
    { accountId: 'acc-1', debit: 100, credit: 0 },
    { accountId: 'acc-contra', debit: 0, credit: 100 },
  ],
} as never;

describe('accounting.journal-posting dual-path (packet22-B)', () => {
  it('flag on: createEntry exact totals, counter entryNo, tenant $1', async () => {
    const { accounting, calls } = makeHarness(true);
    const out: any = await inTenant(() =>
      accounting.createEntry(entryDto, 'user-1'),
    );
    expect(out.entryNo).toBe('JE-261217-0001');
    expect(out.totalDebit.toString()).toBe('100');
    expect(out.lines).toHaveLength(2);
    const insert = calls.find((c) =>
      c.text.startsWith('INSERT INTO "JournalEntry"'),
    );
    expect(insert?.params?.[5]).toBe('100');
    expect(insert?.params?.[6]).toBe('100');
    for (const c of calls) expect(c.params?.[0]).toBe(TENANT_ID);
  });

  it('flag on: rounded-lines-unbalanced rejected (exact divergence)', async () => {
    const { accounting, calls } = makeHarness(true);
    const dto = {
      ...(entryDto as object),
      lines: [
        { accountId: 'acc-1', debit: 0.005, credit: 0 },
        { accountId: 'acc-1', debit: 0.005, credit: 0 },
        { accountId: 'acc-contra', debit: 0, credit: 0.01 },
      ],
    } as never;
    await expect(inTenant(() => accounting.createEntry(dto))).rejects.toThrow(
      'Total debit must equal total credit',
    );
    expect(calls).toHaveLength(0);
  });

  it('flag on: deleteEntry via Drizzle', async () => {
    const { accounting, prisma } = makeHarness(true);
    const out: any = await inTenant(() => accounting.deleteEntry('je-1'));
    expect(out.id).toBe('je-1');
    expect(prisma.journalEntry.findFirst).not.toHaveBeenCalled();
  });

  it('flag on: order payment posts once, anchor conditional stamp', async () => {
    const { journal, prisma, calls } = makeHarness(true);
    const out = await inTenant(() => journal.tryPostOrderPayment('pay-1'));
    expect(out).toEqual({ status: 'posted', journalEntryId: 'je-1' });
    expect(prisma.payment.findFirst).not.toHaveBeenCalled();
    const lock = calls[0];
    expect(lock.text).toContain('FOR UPDATE OF a');
    expect(lock.text).toContain('a.tenant_id = $1');
    const stamp = calls.find((c) => c.text.startsWith('UPDATE "Payment"'));
    expect(stamp?.text).toContain('"journalEntryId" IS NULL');
  });

  it('flag on: already-journaled payment adopted, no entry written', async () => {
    const { journal, calls } = makeHarness(true, { journalEntryId: 'je-9' });
    const out = await inTenant(() => journal.tryPostOrderPayment('pay-1'));
    expect(out).toEqual({ status: 'adopted', journalEntryId: 'je-9' });
    expect(
      calls.some((c) => c.text.startsWith('INSERT INTO "JournalEntry"')),
    ).toBe(false);
  });

  it('flag on: courier COD receipt skipped', async () => {
    const { journal } = makeHarness(true, {
      gatewayCode: 'cash',
      order__paymentOptionType: 'CASH_ON_DELIVERY',
    });
    const out = await inTenant(() => journal.tryPostOrderPayment('pay-1'));
    expect(out.status).toBe('skipped');
    expect(out.reason).toBe('cod_receipt_posted_by_settlement');
  });

  it('flag off: poster stays Prisma', async () => {
    const { journal, prisma, calls } = makeHarness(false);
    const out = await inTenant(() => journal.tryPostOrderPayment('pay-1'));
    expect(out).toEqual({
      status: 'skipped',
      journalEntryId: null,
      reason: 'payment_not_found',
    });
    expect(prisma.payment.findFirst).toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });
});
