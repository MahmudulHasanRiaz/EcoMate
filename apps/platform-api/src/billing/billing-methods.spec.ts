import {
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { BillingService } from './billing.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

const METHOD_ID = '44444444-4444-4444-8444-444444444444';

function makeService() {
  const method = {
    id: METHOD_ID,
    type: 'BKASH',
    name: 'bKash Personal',
    accountName: 'EcoMate',
    accountNumber: '01700000000',
    instructions: 'Send money, then submit the TrxID.',
    qrMediaUrl: null,
    isActive: true,
    visibility: 'PUBLIC',
    sortOrder: 0,
  };
  const prisma: any = {
    paymentMethod: {
      findMany: jest.fn().mockResolvedValue([method]),
      findUnique: jest.fn().mockResolvedValue(method),
      create: jest
        .fn()
        .mockImplementation(async ({ data }: any) => ({ id: METHOD_ID, ...data })),
      update: jest
        .fn()
        .mockImplementation(async ({ data }: any) => ({ ...method, ...data })),
      delete: jest.fn().mockResolvedValue(method),
    },
    paymentProof: { count: jest.fn().mockResolvedValue(0) },
    payment: { count: jest.fn().mockResolvedValue(0) },
  };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  return {
    prisma,
    audit,
    method,
    service: withActor(new BillingService(audit as any, undefined as any, undefined as any, undefined as any, undefined as any, undefined as any, undefined as any, undefined as any, undefined, attachSqlFake(prisma, audit) as any)),
  };
}

describe('BillingService payment methods', () => {
  it('lists methods ordered by sortOrder then name', async () => {
    const { service, prisma } = makeService();

    const result = await service.methods();

    const listCall = prisma.__sqlCalls.find((c: any) =>
      /FROM "PaymentMethod"/.test(c.sql),
    );
    expect(listCall.sql).toContain('ORDER BY "sortOrder" ASC, name ASC');
    expect(result).toHaveLength(1);
  });

  it('creates a method, trims fields and audits it', async () => {
    const { service, prisma, audit } = makeService();

    const result = await service.createMethod(
      {
        type: 'NAGAD',
        name: '  Nagad Personal  ',
        accountNumber: '01800000000',
        sortOrder: 2,
      } as any,
      'user-1',
    );

    expect(prisma.paymentMethod.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: 'NAGAD',
          name: 'Nagad Personal',
          accountNumber: '01800000000',
          sortOrder: 2,
        }),
      }),
    );
    expect(result.id).toEqual(expect.any(String));
    expect(result.id).not.toBe('');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: SQL_FAKE_ACTOR.id,
        action: 'billing.method.create',
        entity: 'PaymentMethod',
        entityId: result.id,
      }),
    );
  });

  it('updates only the provided fields and audits before/after', async () => {
    const { service, prisma, audit, method } = makeService();

    await service.updateMethod(
      METHOD_ID,
      { isActive: false, sortOrder: 5 } as any,
      'user-1',
    );

    expect(prisma.paymentMethod.update).toHaveBeenCalledWith({
      where: { id: METHOD_ID },
      data: { isActive: false, sortOrder: 5 },
    });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'billing.method.update',
        before: expect.objectContaining({ id: METHOD_ID }),
        after: expect.objectContaining({ isActive: false, sortOrder: 5 }),
      }),
    );
    expect(method.isActive).toBe(true); // the fixture itself is untouched
  });

  it('rejects updating an unknown method', async () => {
    const { service, prisma } = makeService();
    prisma.paymentMethod.findUnique.mockResolvedValue(null);
    prisma.paymentMethod.findMany.mockResolvedValue([]);

    await expect(
      service.updateMethod(METHOD_ID, { name: 'X' } as any, 'user-1'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('deletes an unreferenced method and audits it', async () => {
    const { service, prisma, audit } = makeService();

    const result = await service.deleteMethod(METHOD_ID, 'user-1');

    expect(prisma.paymentMethod.delete).toHaveBeenCalledWith({
      where: { id: METHOD_ID },
    });
    expect(result).toEqual({ id: METHOD_ID, deleted: true });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'billing.method.delete' }),
    );
  });

  it('refuses to delete a method referenced by proofs or payments', async () => {
    const { service, prisma } = makeService();
    prisma.paymentProof.count.mockResolvedValue(2);

    await expect(service.deleteMethod(METHOD_ID, 'user-1')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(prisma.paymentMethod.delete).not.toHaveBeenCalled();

    prisma.paymentProof.count.mockResolvedValue(0);
    prisma.payment.count.mockResolvedValue(1);
    await expect(service.deleteMethod(METHOD_ID, 'user-1')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(prisma.paymentMethod.delete).not.toHaveBeenCalled();
  });

  it('rejects deleting an unknown method', async () => {
    const { service, prisma } = makeService();
    prisma.paymentMethod.findUnique.mockResolvedValue(null);
    prisma.paymentMethod.findMany.mockResolvedValue([]);

    await expect(service.deleteMethod(METHOD_ID, 'user-1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
  it('creates an admin-only inactive method when asked', async () => {
    const { service, prisma } = makeService();

    await service.createMethod(
      {
        type: 'BANK',
        name: 'Office bank',
        isActive: false,
        visibility: 'ADMIN_ONLY',
      } as any,
      'user-1',
    );

    expect(prisma.paymentMethod.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          isActive: false,
          visibility: 'ADMIN_ONLY',
        }),
      }),
    );
  });

  it('defaults a new method to active + public', async () => {
    const { service, prisma } = makeService();

    await service.createMethod(
      { type: 'BKASH', name: 'bKash' } as any,
      'user-1',
    );

    expect(prisma.paymentMethod.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          isActive: true,
          visibility: 'PUBLIC',
        }),
      }),
    );
  });

  it('updates visibility without touching other fields', async () => {
    const { service, prisma } = makeService();

    await service.updateMethod(
      METHOD_ID,
      { visibility: 'ADMIN_ONLY' } as any,
      'user-1',
    );

    expect(prisma.paymentMethod.update).toHaveBeenCalledWith({
      where: { id: METHOD_ID },
      data: { visibility: 'ADMIN_ONLY' },
    });
  });

  it('rejects a tenant proof naming an admin-only method', async () => {
    const { service, prisma } = makeService();
    prisma.invoice = {
      findUnique: jest.fn().mockResolvedValue({
        id: 'inv-1',
        tenantId: 'tenant-1',
        status: 'OPEN',
        number: 'INV-1',
      }),
    };
    prisma.paymentMethod.findUnique.mockResolvedValue({
      id: METHOD_ID,
      isActive: true,
      name: 'Office bank',
      visibility: 'ADMIN_ONLY',
    });

    await expect(
      service.submitProof('tenant-1', {
        invoiceId: 'inv-1',
        methodId: METHOD_ID,
        amount: 100,
        transactionId: 'TXN1',
      } as any),
    ).rejects.toThrow('This payment method is not available');
  });
});
