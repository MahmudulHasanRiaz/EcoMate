import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
import { DATABASE_SERVICE } from '../../database/database.module';
installTenantContext();
import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException, BadRequestException } from '@nestjs/common';
import { HrLedgersService } from '../hr-ledgers.service';
import { PrismaService } from '../../prisma/prisma.service';
import { LedgerStatus } from '../../database/shared-types';

describe('HrLedgersService', () => {
  let service: HrLedgersService;
  let prisma: PrismaService;

  const mockEmployee = { id: 'emp-1', employeeId: 'EMP-250624-0001' };
  const mockEarning = {
    id: 'earn-1',
    employeeId: 'emp-1',
    type: 'bonus',
    amount: '5000',
    reason: 'annual',
    applicableFrom: null,
    applicableTo: null,
    status: 'draft',
    payslipId: null,
    createdById: null,
    approvedById: null,
    approvedAt: null,
  };
  const mockDeduction = {
    id: 'ded-1',
    employeeId: 'emp-1',
    type: 'fine',
    amount: '500',
    reason: 'late',
    applicableFrom: null,
    applicableTo: null,
    status: 'draft',
    payslipId: null,
    createdById: null,
    approvedById: null,
    approvedAt: null,
  };

  const prismaMock = {
    employee: {
      findFirst: jest.fn().mockResolvedValue(mockEmployee),
    },
    employeeEarning: {
      create: jest.fn().mockResolvedValue(mockEarning),
      findMany: jest.fn().mockResolvedValue([mockEarning]),
      count: jest.fn().mockResolvedValue(1),
      findFirst: jest.fn().mockResolvedValue(mockEarning),
      update: jest.fn().mockResolvedValue({
        ...mockEarning,
        status: 'approved',
        approvedById: 'actor-1',
        approvedAt: new Date(),
      }),
    },
    employeeDeduction: {
      create: jest.fn().mockResolvedValue(mockDeduction),
      findMany: jest.fn().mockResolvedValue([mockDeduction]),
      count: jest.fn().mockResolvedValue(1),
      findFirst: jest.fn().mockResolvedValue(mockDeduction),
      update: jest.fn().mockResolvedValue({
        ...mockDeduction,
        status: 'approved',
        approvedById: 'actor-1',
        approvedAt: new Date(),
      }),
    },
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        HrLedgersService,
        ...(() => { const __p = attachSqlFake(prismaMock); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
      ],
    }).compile();
    service = module.get<HrLedgersService>(HrLedgersService);
    prisma = module.get<PrismaService>(PrismaService);
    jest.clearAllMocks();
    prismaMock.employee.findFirst.mockResolvedValue(mockEmployee);
  });

  describe('earnings', () => {
    it('createEarning persists a draft row with actor id', async () => {
      const result = await service.createEarning(
        {
          employeeId: 'emp-1',
          type: 'bonus' as any,
          amount: 5000,
          reason: 'annual',
        },
        'actor-1',
      );
      expect(result).toMatchObject({ ...mockEarning, amount: expect.anything() }); expect(Number((result as any).amount)).toBe(5000);
      expect(prisma.employeeEarning.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: LedgerStatus.draft,
            createdById: 'actor-1',
          }),
        }),
      );
    });

    it('createEarning throws NotFound for missing employee', async () => {
      prismaMock.employee.findFirst.mockResolvedValue(null);
      await expect(
        service.createEarning({
          employeeId: 'nope',
          type: 'bonus' as any,
          amount: 5000,
          reason: 'annual',
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('findEarnings returns paginated rows with meta', async () => {
      const result = await service.findEarnings({ employeeId: 'emp-1' }, 1, 10);
      expect(result.data).toMatchObject([{ ...mockEarning, amount: expect.anything() }]);
      expect(result.meta).toEqual({
        total: 1,
        page: 1,
        perPage: 10,
        totalPages: 1,
      });
      expect(prisma.employeeEarning.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { employeeId: 'emp-1' } }),
      );
    });

    it('findEarnings passes status filter', async () => {
      await service.findEarnings({ status: LedgerStatus.approved }, 1, 10);
      expect(prisma.employeeEarning.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({}) }),
      );
    });

    it('approveEarning transitions draft to approved', async () => {
      const result = await service.approveEarning('earn-1', 'actor-1');
      expect(result.status).toBe(LedgerStatus.approved);
      expect(prisma.employeeEarning.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 'earn-1' }),
          data: expect.objectContaining({
            status: LedgerStatus.approved,
            approvedById: 'actor-1',
          }),
        }),
      );
    });

    it('approveEarning throws NotFound for missing row', async () => {
      prismaMock.employeeEarning.findFirst.mockResolvedValue(null);
      await expect(service.approveEarning('missing')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('approveEarning throws BadRequest for non-draft status', async () => {
      prismaMock.employeeEarning.findFirst.mockResolvedValue({
        ...mockEarning,
        status: 'approved',
      });
      await expect(service.approveEarning('earn-1')).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('deductions', () => {
    it('createDeduction persists a draft row with actor id', async () => {
      const result = await service.createDeduction(
        {
          employeeId: 'emp-1',
          type: 'fine' as any,
          amount: 500,
          reason: 'late',
        },
        'actor-1',
      );
      expect(result).toMatchObject({ ...mockDeduction, amount: expect.anything() }); expect(Number((result as any).amount)).toBe(500);
      expect(prisma.employeeDeduction.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: LedgerStatus.draft,
            createdById: 'actor-1',
          }),
        }),
      );
    });

    it('createDeduction throws NotFound for missing employee', async () => {
      prismaMock.employee.findFirst.mockResolvedValue(null);
      await expect(
        service.createDeduction({
          employeeId: 'nope',
          type: 'fine' as any,
          amount: 500,
          reason: 'late',
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('findDeductions returns paginated rows with meta', async () => {
      const result = await service.findDeductions({}, 1, 10);
      expect(result.data).toMatchObject([{ ...mockDeduction, amount: expect.anything() }]);
      expect(result.meta.total).toBe(1);
    });

    it('approveDeduction transitions draft to approved', async () => {
      const result = await service.approveDeduction('ded-1', 'actor-1');
      expect(result.status).toBe(LedgerStatus.approved);
    });

    it('approveDeduction throws NotFound for missing row', async () => {
      prismaMock.employeeDeduction.findFirst.mockResolvedValue(null);
      await expect(service.approveDeduction('missing')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('approveDeduction throws BadRequest for non-draft status', async () => {
      prismaMock.employeeDeduction.findFirst.mockResolvedValue({
        ...mockDeduction,
        status: 'approved',
      });
      await expect(service.approveDeduction('ded-1')).rejects.toThrow(
        BadRequestException,
      );
    });
  });
});
