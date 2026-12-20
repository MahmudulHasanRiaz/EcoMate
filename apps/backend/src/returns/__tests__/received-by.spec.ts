import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
import { DATABASE_SERVICE } from '../../database/database.module';
installTenantContext();
import { Test, TestingModule } from '@nestjs/testing';
import { ReturnsService } from '../returns.service';
import { PrismaService } from '../../prisma/prisma.service';
import { CancelReturnStockService } from '../../stock/cancel-return-stock.service';

/**
 * Who received a return (owner rule, 2026-10-21).
 *
 * Receiving is ALWAYS a manual act by an employee — the scanner "Process
 * return", the detail page's "Mark received", or any other manual path. No
 * automated flow, courier webhook or status sync may EVER mark a return
 * received, so the receiver is never "system".
 *
 * `Return.receivedById` mirrors `Refund.processedBy`: a plain id column plus a
 * relation to UserProfile, so the "Received by" log always names a person.
 */
describe('ReturnsService — who received the return', () => {
  let service: ReturnsService;
  let prisma: any;
  let cancelReturnStock: any;
  let tx: any;

  const storedRow = {
    id: 'ret-1',
    displayId: 'RTN-261021-0001',
    orderId: 'order-1',
    type: 'FULL',
    status: 'REQUESTED',
    items: [{ productId: 'p-1', variantId: null, quantity: 2 }],
    stockReconciled: false,
    receivedAt: null,
    receivedById: null,
    courierStatus: null,
  };

  beforeEach(async () => {
    tx = {
      return: {
        findFirst: jest.fn().mockResolvedValue({ ...storedRow }),
        update: jest.fn().mockImplementation(({ data }: any) =>
          Promise.resolve({ id: 'ret-1', ...data }),
        ),
      },
      orderItem: { findMany: jest.fn().mockResolvedValue([]) },
      // The staff actor resolves to a UserProfile id (like Refund.processedBy).
      userProfile: {
        findFirst: jest.fn().mockResolvedValue({ id: 'staff-profile-1' }),
      },
    };
    prisma = {
      return: {
        findFirst: jest.fn().mockResolvedValue({ ...storedRow }),
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockImplementation(({ data }: any) =>
          Promise.resolve({ id: 'ret-1', ...data }),
        ),
      },
      order: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'order-1',
          displayId: 'ORD-1',
          trashedAt: null,
          status: { id: 'st', name: 'Return Pending' },
          items: [],
        }),
      },
      dispatch: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      userProfile: {
        findFirst: jest.fn().mockResolvedValue({ id: 'staff-profile-1' }),
      },
      $transaction: jest.fn((cb: any) => cb(tx)),
    };
    cancelReturnStock = {
      restoreForReturnItems: jest.fn().mockResolvedValue({ restored: [] }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ReturnsService,
        ...(() => { const __p = attachSqlFake(prisma); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
        { provide: CancelReturnStockService, useValue: cancelReturnStock },
      ],
    }).compile();
    service = module.get<ReturnsService>(ReturnsService);
  });

  it('the staff receive stamps receivedById + receivedAt and moves the lifecycle status', async () => {
    await service.markReceived('ret-1', { performedBy: 'staff@ecomate.com' });

    // The final (RESTOCKED) write carries the receiver + the event date.
    const writes = tx.return.update.mock.calls.map((c: any[]) => c[0].data);
    const restocked = writes[writes.length - 1];
    expect(restocked.status).toBe('RESTOCKED');
    expect(restocked.receivedAt).toBeInstanceOf(Date);
    expect(restocked.receivedById).toBe('staff-profile-1');
    // The RECEIVED transition carries the same actor.
    expect(writes[0]).toMatchObject({
      status: 'RECEIVED',
      receivedById: 'staff-profile-1',
    });
  });

  it('an automated actor never becomes the receiver (null, never "system")', async () => {
    await service.markReceived('ret-1', { performedBy: 'system' });
    const writes = tx.return.update.mock.calls.map((c: any[]) => c[0].data);
    expect(writes[writes.length - 1].receivedById).toBeNull();
    // The automated actor is not even looked up as a staff profile.
    expect(tx.userProfile.findFirst).not.toHaveBeenCalled();
  });

  it('a staff member without a staff profile still receives (actor null, date kept)', async () => {
    tx.userProfile.findFirst.mockResolvedValue(null);
    prisma.userProfile.findFirst.mockResolvedValue(null);
    await service.markReceived('ret-1', { performedBy: 'unknown@ecomate.com' });
    const writes = tx.return.update.mock.calls.map((c: any[]) => c[0].data);
    expect(writes[writes.length - 1].receivedById).toBeNull();
    expect(writes[writes.length - 1].receivedAt).toBeInstanceOf(Date);
  });

  it('the courier parcel-back signal moves the STAGE to DELIVERED — never received, never an actor', async () => {
    await service.recordCourierParcelBack('ret-1', 'cancelled_return_received');

    expect(tx.return.update).toHaveBeenCalledTimes(1);
    const data = tx.return.update.mock.calls[0][0].data;
    // Sheet Rule 2: the courier delivered the return TO US — stage DELIVERED.
    expect(data).toEqual({
      courierStatus: 'cancelled_return_received',
      status: 'DELIVERED',
    });
    // NEVER a received state, never an actor, never a date.
    expect(data.receivedAt).toBeUndefined();
    expect(data.receivedById).toBeUndefined();
  });

  it('the parcel-back signal never regresses a staff-received Return', async () => {
    prisma.return.findFirst.mockResolvedValue({ ...storedRow, status: 'RESTOCKED' });
    tx.return.findFirst.mockResolvedValue({ ...storedRow, status: 'RESTOCKED' });
    await service.recordCourierParcelBack('ret-1', 'cancelled_return_received');
    const data = tx.return.update.mock.calls[0][0].data;
    expect(data).toEqual({ courierStatus: 'cancelled_return_received' });
    expect(data.status).toBeUndefined();
  });
});
