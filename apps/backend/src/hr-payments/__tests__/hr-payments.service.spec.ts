import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
import { DATABASE_SERVICE } from '../../database/database.module';
installTenantContext();
import { Test, TestingModule } from '@nestjs/testing';
import {
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { HrPaymentsService } from '../hr-payments.service';
import { PrismaService } from '../../prisma/prisma.service';

describe('HrPaymentsService', () => {
  let service: HrPaymentsService;
  let prisma: PrismaService;

  const mockPayslip = (status: string, netPay = '47000') => ({
    id: 'ps-1',
    employeeId: 'emp-1',
    status,
    netPay,
  });

  const prismaMock = {
    $transaction: jest.fn((cb: any) => cb(prismaMock)),
    payslip: {
      findFirst: jest.fn(),
      update: jest.fn(),
    },
    payrollPayment: {
      aggregate: jest.fn(),
      create: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
    },
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        HrPaymentsService,
        ...(() => { const __p = attachSqlFake(prismaMock); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
      ],
    }).compile();

    service = module.get<HrPaymentsService>(HrPaymentsService);
    prisma = module.get<PrismaService>(PrismaService);

    prismaMock.payslip.findFirst.mockReset();
    prismaMock.payslip.update.mockReset();
    prismaMock.payrollPayment.aggregate.mockReset();
    prismaMock.payrollPayment.create.mockReset();
    prismaMock.payrollPayment.findMany.mockReset();
    prismaMock.payrollPayment.findFirst.mockReset();
    prismaMock.payrollPayment.update.mockReset();
    delete (prismaMock as any).paymentGateway;
    delete (prismaMock as any).account;
  });

  describe('createPayment', () => {
    it('rejects payment for a non-approved payslip', async () => {
      prismaMock.payslip.findFirst.mockResolvedValue(mockPayslip('draft'));
      await expect(
        service.createPayment(
          { payslipId: 'ps-1', amount: 1000 },
          'actor-1',
        ),
      ).rejects.toThrow('Payslip must be approved before payment');
    });

    it('rejects payment that exceeds net pay', async () => {
      prismaMock.payslip.findFirst.mockResolvedValue(mockPayslip('approved'));
      prismaMock.payrollPayment.aggregate.mockResolvedValue({
        _sum: { amount: '0' },
      });
      await expect(
        service.createPayment(
          { payslipId: 'ps-1', amount: 50000 },
          'actor-1',
        ),
      ).rejects.toThrow('Payment exceeds net pay');
    });

    it('marks the payslip paid when the full net pay is covered', async () => {
      prismaMock.payslip.findFirst.mockResolvedValue(mockPayslip('approved'));
      prismaMock.payrollPayment.aggregate.mockResolvedValue({
        _sum: { amount: '0' },
      });
      prismaMock.payrollPayment.create.mockResolvedValue({
        id: 'pay-1',
        amount: '47000',
      });
      const update = jest
        .spyOn(prismaMock.payslip, 'update')
        .mockResolvedValue(mockPayslip('paid'));
      await prismaMock.$transaction.mockImplementationOnce((cb: any) =>
        cb(prismaMock),
      );

      const res = await service.createPayment(
        { payslipId: 'ps-1', amount: 47000 },
        'actor-1',
      );
      expect(res.payslip.status).toBe('paid');
      expect(update.mock.calls[0][0].data).toHaveProperty('paidAt');
    });

    it('marks the payslip partially_paid for a partial payment', async () => {
      prismaMock.payslip.findFirst.mockResolvedValue(mockPayslip('approved'));
      prismaMock.payrollPayment.aggregate.mockResolvedValue({
        _sum: { amount: '0' },
      });
      prismaMock.payrollPayment.create.mockResolvedValue({
        id: 'pay-1',
        amount: '20000',
      });
      const update = jest
        .spyOn(prismaMock.payslip, 'update')
        .mockResolvedValue(mockPayslip('partially_paid'));
      await prismaMock.$transaction.mockImplementationOnce((cb: any) =>
        cb(prismaMock),
      );

      const res = await service.createPayment(
        { payslipId: 'ps-1', amount: 20000 },
        'actor-1',
      );
      expect(res.payslip.status).toBe('partially_paid');
      expect(update.mock.calls[0][0].data).not.toHaveProperty('paidAt');
    });

    it('throws NotFound when the payslip is missing', async () => {
      prismaMock.payslip.findFirst.mockResolvedValue(null);
      await expect(
        service.createPayment({ payslipId: 'ps-x', amount: 1000 }, 'a'),
      ).rejects.toThrow(NotFoundException);
    });

    it('excludes VOIDED payments from the paid-so-far sum', async () => {
      prismaMock.payslip.findFirst.mockResolvedValue(mockPayslip('approved'));
      prismaMock.payrollPayment.aggregate.mockResolvedValue({
        _sum: { amount: '10000' },
      });
      prismaMock.payrollPayment.create.mockResolvedValue({
        id: 'pay-2',
        amount: '5000',
      });
      jest
        .spyOn(prismaMock.payslip, 'update')
        .mockResolvedValue(mockPayslip('partially_paid'));

      await service.createPayment(
        { payslipId: 'ps-1', amount: 5000 },
        'actor-1',
      );

      expect(
        (prismaMock as any).__sqlCalls.some(
          (c: any) =>
            c.sql.includes('PayrollPayment') && c.sql.includes('"voidedAt" IS NULL'),
        ),
      ).toBe(true);
    });

    it('stamps the configured gateway mapping as accountId', async () => {
      (prismaMock as any).paymentGateway = {
        findFirst: jest.fn().mockResolvedValue({
          id: 'gw-bkash',
          code: 'bkash',
          name: 'bKash',
          enabled: true,
          type: 'manual',
          accountId: 'acc-bkash',
        }),
      };
      prismaMock.payslip.findFirst.mockResolvedValue(mockPayslip('approved'));
      prismaMock.payrollPayment.aggregate.mockResolvedValue({
        _sum: { amount: '0' },
      });
      prismaMock.payrollPayment.create.mockResolvedValue({ id: 'pay-1' });

      await service.createPayment(
        { payslipId: 'ps-1', amount: 1000, method: 'bkash' },
        'actor-1',
      );

      expect(prismaMock.payrollPayment.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            method: 'bkash',
            accountId: 'acc-bkash',
          }),
        }),
      );
    });

    it('rejects an unknown payroll gateway', async () => {
      (prismaMock as any).paymentGateway = {
        findFirst: jest.fn().mockResolvedValue(null),
      };
      prismaMock.payslip.findFirst.mockResolvedValue(mockPayslip('approved'));
      prismaMock.payrollPayment.aggregate.mockResolvedValue({
        _sum: { amount: '0' },
      });

      await expect(
        service.createPayment(
          { payslipId: 'ps-1', amount: 1000, method: 'made_up' },
          'actor-1',
        ),
      ).rejects.toThrow(/Unknown payment gateway/i);
      expect(prismaMock.payrollPayment.create).not.toHaveBeenCalled();
    });

    it('rejects a payroll account that is not an eligible asset leaf', async () => {
      (prismaMock as any).account = {
        findFirst: jest.fn().mockResolvedValue({
          id: 'acc-expense',
          code: '5001',
          name: 'Expense',
          type: 'expense',
          isGroup: false,
          isActive: true,
        }),
      };
      prismaMock.payslip.findFirst.mockResolvedValue(mockPayslip('approved'));
      prismaMock.payrollPayment.aggregate.mockResolvedValue({
        _sum: { amount: '0' },
      });

      await expect(
        service.createPayment(
          {
            payslipId: 'ps-1',
            amount: 1000,
            method: undefined,
            accountId: 'acc-expense',
          } as any,
          'actor-1',
        ),
      ).rejects.toThrow(/not an active, non-group Asset account/i);
      expect(prismaMock.payrollPayment.create).not.toHaveBeenCalled();
    });
  });

  describe('voidPayment (G-20)', () => {
    const payment = (overrides: any = {}) => ({
      id: 'pay-1',
      payslipId: 'ps-1',
      amount: '47000',
      voidedAt: null,
      voidedById: null,
      voidReason: null,
      ...overrides,
    });

    it('voids a payment and records reason + actor', async () => {
      prismaMock.payslip.findFirst.mockResolvedValue(mockPayslip('paid'));
      prismaMock.payrollPayment.findFirst.mockResolvedValue(payment());
      prismaMock.payrollPayment.update.mockResolvedValue({
        ...payment(),
        voidedAt: new Date(),
        voidedById: 'actor-9',
        voidReason: 'Duplicate entry',
      });
      prismaMock.payrollPayment.aggregate.mockResolvedValue({
        _sum: { amount: '0' },
      });
      const update = jest
        .spyOn(prismaMock.payslip, 'update')
        .mockResolvedValue(mockPayslip('approved'));

      const res = await service.voidPayment(
        'ps-1',
        'pay-1',
        'Duplicate entry',
        'actor-9',
      );

      expect(prismaMock.payrollPayment.update).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: 'pay-1' }),
        data: expect.objectContaining({
          voidedAt: expect.anything(),
          voidedById: 'actor-9',
          voidReason: 'Duplicate entry',
        }),
      });
      expect(res.payslip.status).toBe('approved');
      expect(update.mock.calls[0][0].data.paidAt).toBeNull();
    });

    it('downgrades paid → partially_paid when some valid payment remains', async () => {
      prismaMock.payslip.findFirst.mockResolvedValue(mockPayslip('paid'));
      prismaMock.payrollPayment.findFirst.mockResolvedValue(payment());
      prismaMock.payrollPayment.aggregate.mockResolvedValue({
        _sum: { amount: '20000' },
      });
      const update = jest
        .spyOn(prismaMock.payslip, 'update')
        .mockResolvedValue(mockPayslip('partially_paid'));

      const res = await service.voidPayment('ps-1', 'pay-1', 'Refund noted');

      expect(res.payslip.status).toBe('partially_paid');
      expect(update.mock.calls[0][0].data.status).toBe('partially_paid');
      expect(update.mock.calls[0][0].data.paidAt).toBeNull();
    });

    it('requires a reason (400)', async () => {
      prismaMock.payslip.findFirst.mockResolvedValue(mockPayslip('paid'));
      prismaMock.payrollPayment.findFirst.mockResolvedValue(payment());
      await expect(
        service.voidPayment('ps-1', 'pay-1', '  '),
      ).rejects.toThrow('reason is required to void a payment');
    });

    it('rejects a double void (400)', async () => {
      prismaMock.payslip.findFirst.mockResolvedValue(mockPayslip('paid'));
      prismaMock.payrollPayment.findFirst.mockResolvedValue(
        payment({ voidedAt: new Date() }),
      );
      await expect(
        service.voidPayment('ps-1', 'pay-1', 'again'),
      ).rejects.toThrow('Payment is already voided');
    });

    it('throws NotFound for a missing payslip or foreign payment', async () => {
      prismaMock.payslip.findFirst.mockResolvedValue(null);
      await expect(
        service.voidPayment('ps-x', 'pay-1', 'why'),
      ).rejects.toThrow(NotFoundException);

      prismaMock.payslip.findFirst.mockResolvedValue(mockPayslip('paid'));
      prismaMock.payrollPayment.findFirst.mockResolvedValue(null);
      await expect(
        service.voidPayment('ps-1', 'pay-nope', 'why'),
      ).rejects.toThrow(NotFoundException);
    });
  });
});
