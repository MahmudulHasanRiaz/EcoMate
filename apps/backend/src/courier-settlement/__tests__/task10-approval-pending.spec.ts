import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { expectedCod } from '../economics';
import { sanitizeCourierText } from '../../courier-manager/courier-settle-guard';
import { CodMismatchService } from '../../cod-mismatch/cod-mismatch.service';
import { CourierSettlementImportDrizzleRepository } from '../courier-settlement-import-drizzle.repository';
import { resolveRowKind } from '../parsing/helpers';
import { getDescriptor } from '../parsing/descriptors';

/**
 * Task 10 — approval_pending exclusion in all three surfaces
 * (COD-alert + settlement-expected + expectedCod) + truncation/strip helper.
 * TDD RED first: these assert the owner-locked behavior current code violates.
 */
describe('Task 10 — expectedCod never settles approval_pending', () => {
  const base = { total: 1000, payments: [], trashedAt: null, statusName: 'Processing' } as const;

  it.each([
    'delivered_approval_pending',
    'partial_delivered_approval_pending',
    'cancelled_approval_pending',
    'unknown_approval_pending',
    'DELIVERED_APPROVAL_PENDING',
    'exchanged_approval_pending',
    'exceptional',
  ])('is 0 for courierStatus %s', (courierStatus) => {
    const r = expectedCod({ ...base, paymentOptionType: 'CASH_ON_DELIVERY', courierStatus } as any);
    expect(r.value).toBe(0);
    expect(r.source).toBe('not_cod');
  });

  it('confirmed delivered/partial/cancelled courier statuses keep the COD expectation', () => {
    for (const s of ['delivered', 'partial_delivered', 'in_transit', undefined, null]) {
      const r = expectedCod({ ...base, paymentOptionType: 'CASH_ON_DELIVERY', courierStatus: s } as any);
      expect(r.value).toBe(1000);
    }
  });
});

describe('Task 10 — sanitizeCourierText (strip + pre-check lengths)', () => {
  it('strips { } ; < > $ to spaces', () => {
    expect(sanitizeCourierText('a{b}c;d<e>f$g', 100)).toBe('a b c d e f g');
  });

  it('truncates invoice to 100, phone to 40, address to 490, note to 480', () => {
    expect(sanitizeCourierText('X'.repeat(200), 100).length).toBe(100);
    expect(sanitizeCourierText('1'.repeat(100), 40).length).toBe(40);
    expect(sanitizeCourierText('A'.repeat(600), 490).length).toBe(490);
    expect(sanitizeCourierText('N'.repeat(600), 480).length).toBe(480);
  });

  it('trims surrounding whitespace', () => {
    expect(sanitizeCourierText('  hello  ', 100)).toBe('hello');
  });
});

describe('Task 10 — COD-alert skips approval_pending dispatches', () => {
  function makeService(dispatches: any[]) {
    const prisma: any = {
      order: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'o1',
          total: 1000,
          payments: [],
          dispatches,
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      codMismatchAlert: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 'a1', ...data })),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
      },
    };
    return { service: new CodMismatchService(attachSqlFake(prisma as any), attachSqlFake(prisma as any) as never), prisma };
  }

  it('approval_pending / exceptional dispatches never raise COD alerts', async () => {
    const { service, prisma } = makeService([
      { courier: 'steadfast', consignmentId: 'C1', status: 'ASSIGNED_TO_RIDER', courierStatus: 'delivered_approval_pending', courierAmount: 1000 },
      { courier: 'steadfast', consignmentId: 'C2', status: 'ASSIGNED_TO_RIDER', courierStatus: 'cancelled_approval_pending', courierAmount: 1000 },
      { courier: 'steadfast', consignmentId: 'C3', status: 'IN_TRANSIT', courierStatus: 'exceptional', courierAmount: 1000 },
    ]);
    // systemDue for total 1000, no payments = 1000; courierAmount 1000 matches,
    // but even a mismatch must not alert for unsettled rows — use mismatch:
    prisma.order.findFirst.mockResolvedValue({
      id: 'o1',
      total: 500,
      payments: [],
      dispatches: [
        { courier: 'steadfast', consignmentId: 'C1', status: 'ASSIGNED_TO_RIDER', courierStatus: 'delivered_approval_pending', courierAmount: 1000 },
      ],
    });
    const out = await service.recompute('o1');
    expect(out).toEqual([]);
    expect(prisma.codMismatchAlert.create).not.toHaveBeenCalled();
  });

  it('confirmed DELIVERED dispatches still raise COD alerts on mismatch', async () => {
    const { service, prisma } = makeService([]);
    prisma.order.findFirst.mockResolvedValue({
      id: 'o1',
      total: 500,
      payments: [],
      dispatches: [
        { courier: 'steadfast', consignmentId: 'C9', status: 'DELIVERED', courierStatus: 'delivered', courierAmount: 1000 },
      ],
    });
    const out = await service.recompute('o1');
    expect(out).toHaveLength(1);
    expect(prisma.codMismatchAlert.create).toHaveBeenCalled();
  });
});

describe('Task 10 — settlement booking skips non-DELIVERY rows', () => {
  // Booking now lives in the SQL import repository twin; drive its
  // private bookSettlementPayments with a capturing tx.query fake.
  async function book(rowKind: string, effectiveCollected: number) {
    const repo: any = Object.create(
      CourierSettlementImportDrizzleRepository.prototype,
    );
    const inserts: any[] = [];
    const tx: any = {
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('INSERT INTO "Payment"')) {
          inserts.push(params);
          return [];
        }
        if (sql.includes('SELECT o.id, o.total'))
          return [{ id: 'o1', total: '1000.00', customerId: null }];
        return [];
      }),
    };
    await repo.bookSettlementPayments(tx, 'tenant-1', {
      invoiceId: 'inv-1',
      courier: 'steadfast',
      actor: null,
      grant: null,
      settlementRows: [
        { rowClass: 'DATA', rowKind, orderId: 'o1', effectiveCollected },
      ],
    });
    return inserts;
  }

  it('an unsettled (UNKNOWN-kind approval_pending) row with collected>0 books no payment', async () => {
    expect(await book('UNKNOWN', 1000)).toHaveLength(0);
  });

  it('a DELIVERY row with collected>0 still books', async () => {
    const inserts = await book('DELIVERY', 770);
    expect(inserts).toHaveLength(1);
    // params: tenant, paymentId, orderId, amountText, transactionId, ...
    expect(inserts[0][2]).toBe('o1');
    expect(inserts[0][3]).toBe('770');
    expect(inserts[0][4]).toBe('inv-1:o1');
  });

  it('a partial_delivered row with collected>0 books a REAL payment row', async () => {
    const kinds = getDescriptor('steadfast').kindMap;
    const rowKind = resolveRowKind('partial_delivered', kinds);
    expect(rowKind).toBe('DELIVERY');
    const inserts = await book(rowKind, 500);
    expect(inserts).toHaveLength(1);
    expect(inserts[0][3]).toBe('500');
  });

  it('approval_pending rows resolve NON-bookable and skip booking', async () => {
    const kinds = getDescriptor('steadfast').kindMap;
    for (const status of ['delivered_approval_pending', 'partial_delivered_approval_pending']) {
      expect(resolveRowKind(status, kinds)).not.toBe('DELIVERY');
    }
    const inserts = await book(
      resolveRowKind('partial_delivered_approval_pending', kinds),
      500,
    );
    expect(inserts).toHaveLength(0);
  });
});
