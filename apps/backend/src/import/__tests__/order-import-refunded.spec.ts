import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
/**
 * CSV import refunded → Returned (STATUS_MAP, Boss 2026-11-23 frozen):
 * the mapped order must carry paymentStatus REFUNDED (never UNPAID /
 * PAYMENT_PENDING — that reports a returned order as still due) and a
 * 'Returned' timeline entry so return reporting
 * (metric-contract resolveReturn) dates the return. No stock movement:
 * CSV import is historical and reserves/deducts nothing for any status.
 */
import { OrderImportService, STATUS_MAP } from '../order-import.service';

function build() {
  const created: any[] = [];
  const tx = {
    order: {
      create: jest.fn().mockImplementation(async (args: any) => {
        created.push(args.data);
        return { id: 'ord-imp-1', ...args.data };
      }),
    },
    orderItem: { createMany: jest.fn().mockResolvedValue({ count: 0 }) },
  };
  const prisma: any = {
    orderStatus: {
      findMany: jest.fn().mockResolvedValue(
        [...new Set(Object.values(STATUS_MAP))].map((name) => ({ id: `st-${name}`, name })),
      ),
      create: jest.fn(),
    },
    order: { findFirst: jest.fn().mockResolvedValue(null) },
    product: { findMany: jest.fn().mockResolvedValue([]) },
    productVariant: { findMany: jest.fn().mockResolvedValue([]) },
    userProfile: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
  };
  const customers: any = { findOrCreateCustomer: jest.fn() };
  return { svc: new OrderImportService(attachSqlFake(prisma), customers, undefined, attachSqlFake(prisma) as never), created };
}

const csv = (status: string, method: string) =>
  [
    'order_id,order_number,order_date,status,order_total,order_subtotal,shipping_total,payment_method,billing_first_name',
    `9,9,2026-09-24T14:00:00.000Z,${status},250,250,0,${method},Sara`,
  ].join('\n');

describe('CSV import refunded → Returned', () => {
  it.each(['cod', 'bkash'])(
    'refunded (%s) lands Returned + REFUNDED + Returned timeline entry',
    async (method) => {
      const { svc, created } = build();
      const { summary } = await svc.importFromCsv(csv('refunded', method));
      expect(summary.ordersImported).toBe(1);
      expect(created).toHaveLength(1);
      expect(created[0].statusId).toBe('st-Returned');
      expect(created[0].paymentStatus).toBe('REFUNDED');
      expect(created[0].timeline[0].status).toBe('Returned');
    },
  );

  it('cancelled still lands Cancelled + CANCELLED (unchanged)', async () => {
    const { svc, created } = build();
    await svc.importFromCsv(csv('cancelled', 'cod'));
    expect(created[0].statusId).toBe('st-Cancelled');
    expect(created[0].paymentStatus).toBe('CANCELLED');
    expect(created[0].timeline[0].status).toBe('CANCELLED');
  });
});
