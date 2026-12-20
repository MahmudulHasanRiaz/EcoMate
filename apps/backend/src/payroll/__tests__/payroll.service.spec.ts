import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
import { DATABASE_SERVICE } from '../../database/database.module';
installTenantContext();
import { Test, TestingModule } from '@nestjs/testing';
import {
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { PayrollService } from '../payroll.service';
import { PrismaService } from '../../prisma/prisma.service';
import { Decimal } from '../../database/shared-types';
import { CompensationExpenseService } from '../../expenses/compensation-expense.service';

describe('PayrollService', () => {
  let service: PayrollService;
  let prisma: PrismaService;

  const mockEmployee = {
    id: 'emp-1',
    employeeId: 'EMP-250624-0001',
    firstName: 'John',
    lastName: 'Doe',
    email: 'john@example.com',
    salary: '50000',
    status: 'active',
    joiningDate: new Date('2025-01-01'),
  };

  const mockSalaryStructure = {
    id: 'ss-1',
    employeeId: 'emp-1',
    basicSalary: '30000',
    houseAllowance: '10000',
    medicalAllowance: '5000',
    transportAllowance: '3000',
    otherAllowance: '2000',
    taxDeduction: '2000',
    insuranceDeduction: '1000',
    otherDeduction: '0',
    totalEarnings: '50000',
    totalDeductions: '3000',
    netSalary: '47000',
    effectiveFrom: new Date('2025-01-01'),
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  // SQL repository returns money columns as Prisma.Decimal and the
  // full row (nullables included).
  const expectedSalaryStructure = {
    ...mockSalaryStructure,
    ...Object.fromEntries(
      [
        'basicSalary',
        'houseAllowance',
        'medicalAllowance',
        'transportAllowance',
        'otherAllowance',
        'taxDeduction',
        'insuranceDeduction',
        'otherDeduction',
        'totalEarnings',
        'totalDeductions',
        'netSalary',
      ].map((k) => [
        k,
        new Decimal(
          (mockSalaryStructure as Record<string, unknown>)[k] as string,
        ),
      ]),
    ),
    tenantId: null,
    effectiveTo: null,
    createdById: null,
    updatedById: null,
  };

  const mockPayslip = {
    id: 'ps-1',
    employeeId: 'emp-1',
    periodStart: new Date('2025-06-01'),
    periodEnd: new Date('2025-06-30'),
    totalEarnings: '50000',
    totalDeductions: '3000',
    netPay: '47000',
    status: 'draft',
    generatedAt: new Date(),
    paidAt: null,
    notes: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    items: [
      {
        id: 'psi-1',
        payslipId: 'ps-1',
        type: 'earnings',
        label: 'Basic Salary',
        amount: '30000',
      },
      {
        id: 'psi-2',
        payslipId: 'ps-1',
        type: 'earnings',
        label: 'House Allowance',
        amount: '10000',
      },
      {
        id: 'psi-3',
        payslipId: 'ps-1',
        type: 'deductions',
        label: 'Tax',
        amount: '2000',
      },
    ],
    employee: mockEmployee,
  };

  const compensationMock = {
    postCompensationExpense: jest.fn().mockResolvedValue(undefined),
    reverseCompensationExpense: jest.fn().mockResolvedValue(undefined),
  };

  const prismaMock = {
    $transaction: jest.fn((cb: any) => cb(prismaMock)),
    employee: {
      findFirst: jest.fn().mockResolvedValue(mockEmployee),
      update: jest.fn().mockResolvedValue({ ...mockEmployee, salary: '47000' }),
    },
    salaryStructure: {
      findFirst: jest.fn().mockResolvedValue(mockSalaryStructure),
      findMany: jest.fn().mockResolvedValue([mockSalaryStructure]),
      create: jest.fn().mockResolvedValue(mockSalaryStructure),
      update: jest.fn().mockResolvedValue(mockSalaryStructure),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    payslip: {
      findMany: jest.fn().mockResolvedValue([mockPayslip]),
      findFirst: jest.fn().mockResolvedValue(mockPayslip),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue(mockPayslip),
      update: jest.fn().mockResolvedValue({
        ...mockPayslip,
        status: 'paid',
        paidAt: new Date(),
      }),
      count: jest.fn().mockResolvedValue(1),
      aggregate: jest.fn().mockResolvedValue({
        _sum: { totalEarnings: null, totalDeductions: null, netPay: null },
      }),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    payslipItem: {
      createMany: jest.fn().mockResolvedValue({ count: 3 }),
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: null } }),
    },
    employeeEarning: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    employeeDeduction: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    commissionEarning: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    // Commission Engine v2 ledger. Pays NET of reversals, so a partially
    // reversed earning contributes its remainder rather than being dropped.
    commissionLedgerV2: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    expense: {
      findFirst: jest.fn().mockResolvedValue({ id: 'exp-1', amount: '50000' }),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({ id: 'exp-1' }),
      upsert: jest.fn().mockResolvedValue({ id: 'exp-1' }),
    },
    payrollPayment: {
      findMany: jest.fn().mockResolvedValue([]),
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: null } }),
      create: jest.fn().mockResolvedValue({ id: 'pay-1' }),
      delete: jest.fn().mockResolvedValue({ id: 'pay-1' }),
    },
  };

  beforeEach(async () => {
    // Spies installed with jest.spyOn on the shared mock persist across tests
    // unless reset, which would leak a $transaction override into later specs.
    jest.restoreAllMocks();
    // clearAllMocks also drops the module-scope mockResolvedValue defaults
    // (e.g. prismaMock.commissionLedgerV2.findMany), so re-seed them here.
    jest.clearAllMocks();
    // A mockImplementationOnce queued by a test that throws before
    // reaching the repository would otherwise be consumed by the
    // NEXT test, sending its writes to a stale tx double.
    prismaMock.$transaction.mockReset();
    prismaMock.$transaction.mockImplementation((cb: any) => cb(prismaMock));
    prismaMock.expense.findFirst.mockResolvedValue({
      id: 'exp-1',
      amount: '50000',
    });
    prismaMock.expense.upsert.mockResolvedValue({ id: 'exp-1' });
    prismaMock.expense.create.mockResolvedValue({ id: 'exp-1' });
    prismaMock.commissionLedgerV2.findMany.mockResolvedValue([]);
    prismaMock.commissionLedgerV2.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.commissionEarning.findMany.mockResolvedValue([]);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PayrollService,
        ...(() => { const __p = attachSqlFake(prismaMock); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
        {
          provide: CompensationExpenseService,
          useValue: compensationMock,
        },
      ],
    }).compile();

    service = module.get<PayrollService>(PayrollService);
    prisma = module.get<PrismaService>(PrismaService);

    prismaMock.employee.findFirst.mockResolvedValue(mockEmployee);
    prismaMock.employee.update.mockResolvedValue({
      ...mockEmployee,
      salary: '47000',
    });
    prismaMock.salaryStructure.findFirst.mockResolvedValue(mockSalaryStructure);
    prismaMock.salaryStructure.findMany.mockResolvedValue([
      mockSalaryStructure,
    ]);
    prismaMock.salaryStructure.create.mockResolvedValue(mockSalaryStructure);
    prismaMock.salaryStructure.update.mockResolvedValue(mockSalaryStructure);
    prismaMock.salaryStructure.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.payslip.findMany.mockResolvedValue([mockPayslip]);
    prismaMock.payslip.findFirst.mockResolvedValue(null);
    prismaMock.payslip.create.mockResolvedValue(mockPayslip);
    prismaMock.payslip.update.mockResolvedValue({
      ...mockPayslip,
      status: 'paid',
      paidAt: new Date(),
    });
    prismaMock.payslip.count.mockResolvedValue(1);
    prismaMock.payslipItem.createMany.mockResolvedValue({ count: 3 });
    prismaMock.employeeEarning.findMany.mockResolvedValue([]);
    prismaMock.employeeDeduction.findMany.mockResolvedValue([]);
    prismaMock.commissionEarning.findMany.mockResolvedValue([]);
    prismaMock.commissionEarning.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.payrollPayment.findMany.mockResolvedValue([]);
    prismaMock.payrollPayment.aggregate.mockResolvedValue({
      _sum: { amount: null },
    });
    prismaMock.payslip.aggregate.mockResolvedValue({
      _sum: { totalEarnings: null, totalDeductions: null, netPay: null },
    });
    prismaMock.payslip.groupBy.mockResolvedValue([]);
    prismaMock.payslipItem.aggregate.mockResolvedValue({
      _sum: { amount: null },
    });
  });

  describe('setSalaryStructure', () => {
    const dto = {
      employeeId: 'emp-1',
      basicSalary: 30000,
      houseAllowance: 10000,
      medicalAllowance: 5000,
      transportAllowance: 3000,
      otherAllowance: 2000,
      taxDeduction: 2000,
      insuranceDeduction: 1000,
      effectiveFrom: '2025-06-01',
    };

    it('should create salary structure for an employee', async () => {
      const result = await service.setSalaryStructure(dto);
      expect(result).toBeDefined();
      expect(prisma.salaryStructure.create).toHaveBeenCalled();
    });

    it('should mirror the net salary onto Employee.salary (decision #7)', async () => {
      await service.setSalaryStructure(dto);
      expect(prisma.salaryStructure.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { employeeId: 'emp-1', isActive: true },
          data: expect.objectContaining({
            isActive: false,
            effectiveTo: expect.any(Date),
          }),
        }),
      );
      expect(prisma.employee.update).toHaveBeenCalledWith({
        where: { id: 'emp-1' },
        data: { salary: expect.anything() },
      });
      const updateCall = (prisma.employee.update as jest.Mock).mock.calls[0][0];
      expect(Number(updateCall.data.salary)).toBe(47000);
    });

    it('should throw if employee not found', async () => {
      jest.spyOn(prisma.employee, 'findFirst').mockResolvedValue(null);
      await expect(service.setSalaryStructure(dto)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('rejects effectiveFrom before the joining date', async () => {
      await expect(
        service.setSalaryStructure({ ...dto, effectiveFrom: '2024-06-01' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects a missing effectiveFrom', async () => {
      const { effectiveFrom: _ef, ...rest } = dto as any;
      await expect(service.setSalaryStructure(rest)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('closes the active structure with effectiveTo = effectiveFrom - 1 day', async () => {
      await service.setSalaryStructure({ ...dto, effectiveFrom: '2025-06-01' });
      const call = (
        prisma.salaryStructure.updateMany as jest.Mock
      ).mock.lastCall[0];
      const effTo = new Date(call.data.effectiveTo) as Date;
      expect(effTo.toISOString().slice(0, 10)).toBe('2025-05-31');
    });

    it('creates the new structure with an open-ended active window', async () => {
      await service.setSalaryStructure({ ...dto, effectiveFrom: '2025-06-01' });
      const call = (
        prisma.salaryStructure.create as jest.Mock
      ).mock.lastCall[0];
      expect(call.data.effectiveFrom.toISOString().slice(0, 10)).toBe(
        '2025-06-01',
      );
      expect(call.data.effectiveTo).toBeNull();
      expect(call.data.isActive).toBe(true);
    });

    // Part 2 — effective-dating is day-level, in the Dhaka calendar.
    it('normalizes a mid-day effectiveFrom instant to its calendar day', async () => {
      await service.setSalaryStructure({
        ...dto,
        effectiveFrom: '2025-06-01T11:23:45.000Z',
      });
      const call = (
        prisma.salaryStructure.create as jest.Mock
      ).mock.lastCall[0];
      expect(call.data.effectiveFrom.toISOString()).toBe(
        '2025-06-01T00:00:00.000Z',
      );
    });

    it('accepts the Dhaka-midnight instant of the joining day', async () => {
      // The DatePicker value for Jan 1 in Dhaka is 2024-12-31T18:00:00.000Z.
      // A naive UTC/server-local day truncation called that Dec 31 and refused
      // the re-save that unblocked the live walk.
      await expect(
        service.setSalaryStructure({
          ...dto,
          effectiveFrom: '2024-12-31T18:00:00.000Z',
        }),
      ).resolves.toBeDefined();
      const call = (
        prisma.salaryStructure.create as jest.Mock
      ).mock.lastCall[0];
      expect(call.data.effectiveFrom.toISOString()).toBe(
        '2025-01-01T00:00:00.000Z',
      );
    });

    it('still rejects a calendar day before the joining day', async () => {
      await expect(
        service.setSalaryStructure({
          ...dto,
          effectiveFrom: '2024-12-31T00:00:00.000Z',
        }),
      ).rejects.toThrow('effectiveFrom cannot be before the employee joining date');
    });

    it('rejects an unparseable effectiveFrom', async () => {
      await expect(
        service.setSalaryStructure({ ...dto, effectiveFrom: 'not-a-date' }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('getSalaryStructure', () => {
    it('should return active salary structure', async () => {
      const result = await service.getSalaryStructure('emp-1');
      expect(result).toEqual(expectedSalaryStructure);
    });
  });

  describe('generatePayslip', () => {
    it('should generate payslip for an employee', async () => {
      const result = await service.generatePayslip(
        'emp-1',
        new Date('2025-06-01'),
        new Date('2025-06-30'),
      );
      expect(result).toBeDefined();
    });

    it('should throw if no active salary structure', async () => {
      jest.spyOn(prisma.salaryStructure, 'findFirst').mockResolvedValue(null);
      jest.spyOn(prisma.payslip, 'findFirst').mockResolvedValue(null);
      await expect(
        service.generatePayslip(
          'emp-1',
          new Date('2025-06-01'),
          new Date('2025-06-30'),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('creates a draft payslip without forcing the lifecycle groundwork columns', async () => {
      const txCreate = jest.fn().mockReturnValue({ id: 'ps-1' });
      const tx = {
        payslip: {
          create: txCreate,
          findFirst: jest.fn().mockResolvedValue({
            ...mockPayslip,
            status: 'draft',
            reviewedAt: null,
            approvedAt: null,
            periodKey: '2025-06',
          }),
        },
        payslipItem: { createMany: jest.fn().mockResolvedValue({ count: 8 }) },
      };
      (prisma.$transaction as jest.Mock).mockImplementationOnce((cb: any) =>
        cb(tx),
      );

      const result = await service.generatePayslip(
        'emp-1',
        new Date('2025-06-01'),
        new Date('2025-06-30'),
      );

      const createData = txCreate.mock.calls[0][0].data;
      expect(createData.status).toBe('draft');
      expect(createData).not.toHaveProperty('reviewedAt');
      expect(createData).not.toHaveProperty('approvedAt');
      expect(createData.periodKey).toBe('2025-06');
      expect(result).toMatchObject({
        status: 'draft',
        reviewedAt: null,
        approvedAt: null,
        periodKey: '2025-06',
      });
    });
  });

  describe('findAllPayslips', () => {
    it('should return paginated payslips', async () => {
      const result = await service.findAllPayslips(1, 10);
      expect(result.data).toHaveLength(1);
      expect(result.meta.total).toBe(1);
    });

    it('passes an empty where when no period filter is provided', async () => {
      await service.findAllPayslips(1, 10);

      expect(prisma.payslip.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: {} }),
      );
      expect(prisma.payslip.aggregate).toHaveBeenCalledWith({ where: {} });
    });

    it('passes the periodKey filter to findMany and count', async () => {
      await service.findAllPayslips(1, 10, '2026-08');

      expect(prisma.payslip.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { periodKey: '2026-08' } }),
      );
      expect(prisma.payslip.aggregate).toHaveBeenCalledWith({
        where: { periodKey: '2026-08' },
      });
    });

    it('keeps pagination applied alongside the period filter', async () => {
      await service.findAllPayslips(2, 10, '2026-08');

      expect(prisma.payslip.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ skip: 10, take: 10 }),
      );
    });
  });

  describe('approvePayslip', () => {
    it('should approve a draft payslip', async () => {
      prismaMock.payslip.findFirst.mockResolvedValue(mockPayslip);
      const result = await service.approvePayslip('ps-1');
      expect(result.status).toBe('paid');
    });

    it('should throw if payslip not found', async () => {
      jest.spyOn(prisma.payslip, 'findFirst').mockResolvedValue(null);
      await expect(service.approvePayslip('invalid')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('compensation expense posting (§8)', () => {
    it('posts salary excluding commission lines on draft → paid finalisation', async () => {
      prismaMock.payslip.findFirst.mockResolvedValue({
        ...mockPayslip,
        items: [
          ...mockPayslip.items,
          {
            id: 'psi-9',
            payslipId: 'ps-1',
            type: 'earnings',
            label: 'Commission',
            amount: '5000',
          },
        ],
      });

      await service.approvePayslip('ps-1');

      // Salary expense is posted in SQL (Expense insert, salaries
      // category) inside the finalize tx: 50000 earnings - 5000
      // commission (commission posts its own accrual expense).
      expect(prismaMock.expense.upsert).toHaveBeenCalledTimes(1);
      expect(prismaMock.expense.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            sourceType: 'payroll',
            sourceId: 'ps-1',
            amount: 45000,
            expenseDate: expect.any(Date),
          }),
        }),
      );
    });

    it('posts the salary expense when reviewed → approved', async () => {
      jest
        .spyOn(prisma.payslip, 'findFirst')
        .mockResolvedValue({ ...mockPayslip, status: 'reviewed' });
      prismaMock.payslip.update.mockResolvedValue({
        ...mockPayslip,
        status: 'approved',
        items: mockPayslip.items,
      });

      await service.setStatus('ps-1', 'approved', 'actor-1');

      expect(prismaMock.expense.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            sourceType: 'payroll',
            sourceId: 'ps-1',
            amount: 50000,
          }),
        }),
      );
    });

    it('reverses the salary expense when a payslip is cancelled', async () => {
      jest
        .spyOn(prisma.payslip, 'findFirst')
        .mockResolvedValue({ ...mockPayslip, status: 'reviewed' });
      prismaMock.payslip.update.mockResolvedValue({
        ...mockPayslip,
        status: 'cancelled',
      });

      await service.setStatus('ps-1', 'cancelled');

      // No salary post; a payroll_reversal Expense negating the
      // original 50000 post instead.
      const creates = prismaMock.expense.upsert.mock.calls.map(
        (c: any) => c[0].create,
      );
      expect(creates).toHaveLength(1);
      expect(creates[0]).toMatchObject({
        sourceType: 'payroll_reversal',
        sourceId: 'ps-1',
        amount: -50000,
      });
    });
  });

  describe('generatePayslip — pro-ration (§5.4)', () => {
    it('reduces earnings when the employee joins mid-period', async () => {
      const midPeriodEmployee = {
        ...mockEmployee,
        joiningDate: new Date('2025-06-16'),
      };
      jest
        .spyOn(prisma.employee, 'findFirst')
        .mockResolvedValue(midPeriodEmployee);

      const txCreate = jest.fn().mockReturnValue({ id: 'ps-new' });
      const tx = {
        payslip: {
          create: txCreate,
          findFirst: jest.fn().mockResolvedValue({
            ...mockPayslip,
            status: 'draft',
            periodKey: '2025-06',
          }),
        },
        payslipItem: { createMany: jest.fn().mockResolvedValue({ count: 8 }) },
      };
      (prisma.$transaction as jest.Mock).mockImplementationOnce((cb: any) =>
        cb(tx),
      );

      await service.generatePayslip(
        'emp-1',
        new Date('2025-06-01'),
        new Date('2025-06-30'),
      );

      const data = txCreate.mock.calls[0][0].data;
      // Full structure earnings = 50000; ~14/29 of the period elapsed.
      expect(data.totalEarnings).toBeLessThan(50000);
      expect(data.totalEarnings).toBeGreaterThan(0);
      // Deductions stay full.
      expect(data.totalDeductions).toBe(3000);
    });
  });

  describe('generatePayslip — ledger sums (§5.4)', () => {
    it('includes approved earnings and deductions in the totals', async () => {
      jest.spyOn(prisma.employeeEarning, 'findMany').mockResolvedValue([
        {
          id: 'earn-1',
          employeeId: 'emp-1',
          type: 'bonus',
          amount: '5000',
          reason: 'Retention bonus',
          applicableFrom: null,
          applicableTo: null,
          status: 'approved',
        } as any,
      ]);
      jest.spyOn(prisma.employeeDeduction, 'findMany').mockResolvedValue([
        {
          id: 'ded-1',
          employeeId: 'emp-1',
          type: 'fine',
          amount: '1000',
          reason: 'Late',
          applicableFrom: null,
          applicableTo: null,
          status: 'approved',
        } as any,
      ]);

      const txCreate = jest.fn().mockReturnValue({ id: 'ps-new' });
      const tx = {
        payslip: {
          create: txCreate,
          findFirst: jest.fn().mockResolvedValue({
            ...mockPayslip,
            status: 'draft',
            periodKey: '2025-06',
          }),
        },
        payslipItem: { createMany: jest.fn().mockResolvedValue({ count: 10 }) },
      };
      (prisma.$transaction as jest.Mock).mockImplementationOnce((cb: any) =>
        cb(tx),
      );

      await service.generatePayslip(
        'emp-1',
        new Date('2025-06-01'),
        new Date('2025-06-30'),
      );

      const data = txCreate.mock.calls[0][0].data;
      // 50000 earnings + 5000 ledger earning; 3000 deductions + 1000 ledger.
      expect(data.totalEarnings).toBe(55000);
      expect(data.totalDeductions).toBe(4000);
      expect(data.netPay).toBe(51000);
    });

    it('scopes ledger lookups to the period window', async () => {
      const findMany = jest
        .spyOn(prisma.employeeEarning, 'findMany')
        .mockResolvedValue([]);

      const txCreate = jest.fn().mockReturnValue({ id: 'ps-new' });
      const tx = {
        payslip: {
          create: txCreate,
          findFirst: jest.fn().mockResolvedValue({
            ...mockPayslip,
            status: 'draft',
            periodKey: '2025-06',
          }),
        },
        payslipItem: { createMany: jest.fn().mockResolvedValue({ count: 8 }) },
      };
      (prisma.$transaction as jest.Mock).mockImplementationOnce((cb: any) =>
        cb(tx),
      );

      await service.generatePayslip(
        'emp-1',
        new Date('2025-06-01'),
        new Date('2025-06-30'),
      );

      // The ledger query must constrain earnings to the applicable-from/to
      // window so out-of-period entries are excluded at the DB layer.
      const where = findMany.mock.calls[0][0].where;
      // SQL window: status='approved' AND (applicableFrom IS NULL OR
      // applicableFrom <= periodEnd) AND (applicableTo IS NULL OR
      // applicableTo >= periodStart), reconstructed at the SQL boundary.
      expect(where).toMatchObject({
        employeeId: 'emp-1',
        status: 'approved',
        applicableFrom: { lte: new Date('2025-06-30') },
        applicableTo: { gte: new Date('2025-06-01') },
      });
    });
  });

  describe('generatePayslip — duplicate periodKey (§5.1)', () => {
    it('throws ConflictException when a payslip exists for the period', async () => {
      jest
        .spyOn(prisma.payslip, 'findFirst')
        .mockResolvedValue({ ...mockPayslip, periodKey: '2025-06' });
      await expect(
        service.generatePayslip(
          'emp-1',
          new Date('2025-06-01'),
          new Date('2025-06-30'),
        ),
      ).rejects.toThrow(ConflictException);
    });

    it('converts a concurrent unique-violation race on (employeeId, periodKey) into 409', async () => {
      // SQL boundary: Postgres 23505 on the (employeeId, periodKey)
      // unique index, translated by the repository to Conflict.
      prismaMock.payslip.create.mockRejectedValue({ code: '23505' });

      await expect(
        service.generatePayslip(
          'emp-1',
          new Date('2025-06-01'),
          new Date('2025-06-30'),
        ),
      ).rejects.toThrow(ConflictException);
      await expect(
        service.generatePayslip(
          'emp-1',
          new Date('2025-06-01'),
          new Date('2025-06-30'),
        ),
      ).rejects.toThrow(/already exists for this period/i);
    });

    it('rethrows non-unique failures from the create', async () => {
      prismaMock.payslip.create.mockRejectedValue(new Error('boom'));

      await expect(
        service.generatePayslip(
          'emp-1',
          new Date('2025-06-01'),
          new Date('2025-06-30'),
        ),
      ).rejects.toThrow('boom');
    });
  });

  describe('setStatus (§5.1 lifecycle)', () => {
    const setup = (status: string) =>
      jest
        .spyOn(prisma.payslip, 'findFirst')
        .mockResolvedValue({ ...mockPayslip, status });

    it('allows draft → reviewed', async () => {
      setup('draft');
      const update = jest
        .spyOn(prisma.payslip, 'update')
        .mockResolvedValue({ ...mockPayslip, status: 'reviewed' });
      const res = await service.setStatus('ps-1', 'reviewed');
      expect(res.status).toBe('reviewed');
      expect(update.mock.lastCall[0].data).toHaveProperty('reviewedAt');
    });

    it('allows reviewed → approved', async () => {
      setup('reviewed');
      const update = jest
        .spyOn(prisma.payslip, 'update')
        .mockResolvedValue({ ...mockPayslip, status: 'approved' });
      const res = await service.setStatus('ps-1', 'approved');
      expect(res.status).toBe('approved');
      expect(update.mock.lastCall[0].data).toHaveProperty('approvedAt');
    });

    it('allows reviewed → cancelled', async () => {
      setup('reviewed');
      const update = jest
        .spyOn(prisma.payslip, 'update')
        .mockResolvedValue({ ...mockPayslip, status: 'cancelled' });
      const res = await service.setStatus('ps-1', 'cancelled');
      expect(res.status).toBe('cancelled');
    });

    it('rejects draft → approved (invalid transition)', async () => {
      setup('draft');
      await expect(service.setStatus('ps-1', 'approved')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('rejects approved → draft (locked)', async () => {
      setup('approved');
      await expect(service.setStatus('ps-1', 'draft')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('throws NotFound when the payslip is missing', async () => {
      jest.spyOn(prisma.payslip, 'findFirst').mockResolvedValue(null);
      await expect(service.setStatus('missing', 'reviewed')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('generatePayslip — effective-dating resolution', () => {
    it('scopes the active-structure lookup to the payslip window (coverage, date-level)', async () => {
      jest.spyOn(prisma.payslip, 'findFirst').mockResolvedValue(null);
      const findFirst = jest.spyOn(prisma.salaryStructure, 'findFirst');

      const tx = {
        payslip: {
          create: jest.fn().mockReturnValue({ id: 'ps-win' }),
          findFirst: jest
            .fn()
            .mockResolvedValue({ ...mockPayslip, status: 'draft' }),
        },
        payslipItem: { createMany: jest.fn().mockResolvedValue({ count: 8 }) },
      };
      (prisma.$transaction as jest.Mock).mockImplementationOnce((cb: any) =>
        cb(tx),
      );

      await service.generatePayslip(
        'emp-1',
        new Date('2025-06-01'),
        new Date('2025-06-30'),
      );

      // Part 2: the structure in force during the period is the one whose window
      // INTERSECTS it — effectiveFrom is bounded by the period END (a structure
      // starting on any day inside the period qualifies) and effectiveTo by the
      // period START. Both sides are date-level (UTC midnight of the Dhaka day).
      // SQL: effectiveFrom <= periodEnd AND (effectiveTo IS NULL OR
      // effectiveTo >= periodStart), reconstructed at the SQL boundary.
      expect(findFirst.mock.lastCall[0].where).toMatchObject({
        employeeId: 'emp-1',
        isActive: true,
        effectiveFrom: { lte: new Date('2025-06-30') },
        effectiveTo: { gte: new Date('2025-06-01') },
      });
    });

    it('throws the friendly 400 when no structure covers the period', async () => {
      jest.spyOn(prisma.salaryStructure, 'findFirst').mockResolvedValue(null);
      jest.spyOn(prisma.payslip, 'findFirst').mockResolvedValue(null);
      await expect(
        service.generatePayslip(
          'emp-1',
          new Date('2024-01-01'),
          new Date('2024-01-31'),
        ),
      ).rejects.toThrow('No active salary structure for this period');
    });

    it('resolves the structure whose window covers the period (new vs old)', async () => {
      const findFirst = jest.spyOn(prisma.salaryStructure, 'findFirst');
      findFirst.mockResolvedValue({
        ...mockSalaryStructure,
        id: 'ss-2',
        effectiveFrom: new Date('2025-06-01'),
        effectiveTo: null,
        isActive: true,
      });
      jest.spyOn(prisma.payslip, 'findFirst').mockResolvedValue(null);

      const tx = {
        payslip: {
          create: jest.fn().mockReturnValue({ id: 'ps-win' }),
          findFirst: jest
            .fn()
            .mockResolvedValue({ ...mockPayslip, status: 'draft' }),
        },
        payslipItem: { createMany: jest.fn().mockResolvedValue({ count: 8 }) },
      };
      (prisma.$transaction as jest.Mock).mockImplementationOnce((cb: any) =>
        cb(tx),
      );

      await service.generatePayslip(
        'emp-1',
        new Date('2025-06-01'),
        new Date('2025-06-30'),
      );

      const data = (
        tx.payslip.create as jest.Mock
      ).mock.calls[0][0].data;
      expect(data).toBeDefined();
    });
  });

  describe('Part 2 — joining-period effectiveness (no re-save needed)', () => {
    const joiningStructure = {
      ...mockSalaryStructure,
      id: 'ss-joining',
      // The row the Register Employee wizard produced BEFORE the fix: a raw
      // registration instant on the joining day, not a day boundary.
      effectiveFrom: new Date('2026-10-22T11:23:45.000Z'),
      effectiveTo: null,
      isActive: true,
    };

    /** Evaluate a Prisma salary-structure window predicate in JS. */
    function windowMatches(structure: typeof joiningStructure, where: any) {
      // SQL predicate: effectiveFrom <= bound AND (effectiveTo IS NULL
      // OR effectiveTo >= bound); where is reconstructed from the SQL.
      const started = structure.effectiveFrom <= where.effectiveFrom.lte;
      const notEnded =
        structure.effectiveTo === null ||
        (where.effectiveTo?.gte != null &&
          structure.effectiveTo >= where.effectiveTo.gte);
      return started && notEnded;
    }

    function mockGeneration() {
      jest.spyOn(prisma.employee, 'findFirst').mockResolvedValue({
        ...mockEmployee,
        joiningDate: new Date('2026-10-22'),
      } as any);
      jest.spyOn(prisma.salaryStructure, 'findFirst').mockResolvedValue(
        joiningStructure as any,
      );
      jest.spyOn(prisma.payslip, 'findFirst').mockResolvedValue(null);
      const tx = {
        payslip: {
          create: jest.fn().mockReturnValue({ id: 'ps-joining' }),
          findFirst: jest.fn().mockResolvedValue({
            ...mockPayslip,
            status: 'draft',
            periodKey: '2026-10',
          }),
        },
        payslipItem: { createMany: jest.fn().mockResolvedValue({ count: 8 }) },
      };
      (prisma.$transaction as jest.Mock).mockImplementationOnce((cb: any) =>
        cb(tx),
      );
      return tx;
    }

    it('finds a mid-day structure for the period that starts on the joining day', async () => {
      const tx = mockGeneration();
      const findFirst = jest.spyOn(prisma.salaryStructure, 'findFirst');

      await service.generatePayslip(
        'emp-1',
        new Date('2026-10-22T00:00:00.000Z'),
        new Date('2026-11-21T00:00:00.000Z'),
      );

      const where: any = findFirst.mock.lastCall[0].where;
      expect(windowMatches(joiningStructure, where)).toBe(true);
      expect(tx.payslip.create).toHaveBeenCalled();
    });

    it('finds the same structure for a period that merely CONTAINS the joining day', async () => {
      mockGeneration();
      const findFirst = jest.spyOn(prisma.salaryStructure, 'findFirst');

      // Monthly cycle that started before the hire.
      await service.generatePayslip(
        'emp-1',
        new Date('2026-10-01T00:00:00.000Z'),
        new Date('2026-10-31T00:00:00.000Z'),
      );

      expect(
        windowMatches(joiningStructure, findFirst.mock.lastCall[0].where),
      ).toBe(true);
    });

    it('documents the regression the coverage test replaces', async () => {
      mockGeneration();
      const findFirst = jest.spyOn(prisma.salaryStructure, 'findFirst');

      await service.generatePayslip(
        'emp-1',
        new Date('2026-10-22T00:00:00.000Z'),
        new Date('2026-11-21T00:00:00.000Z'),
      );

      const where: any = findFirst.mock.lastCall[0].where;
      // The OLD predicate — `effectiveFrom <= periodStart` — excluded the row,
      // because 11:23 on Oct 22 is after the period's 00:00 boundary.
      const oldPredicate = {
        effectiveFrom: { lte: new Date('2026-10-22T00:00:00.000Z') },
        effectiveTo: { gte: new Date('2026-11-21T00:00:00.000Z') },
      };
      expect(windowMatches(joiningStructure, oldPredicate)).toBe(false);
      expect(windowMatches(joiningStructure, where)).toBe(true);
    });

    it('normalizes a Dhaka-midnight period to date-level bounds', async () => {
      const tx = mockGeneration();
      const findFirst = jest.spyOn(prisma.salaryStructure, 'findFirst');

      // A Dhaka picker for Oct 22 sends 2026-10-21T18:00:00.000Z.
      await service.generatePayslip(
        'emp-1',
        new Date('2026-10-21T18:00:00.000Z'),
        new Date('2026-11-21T18:00:00.000Z'),
      );

      const where: any = findFirst.mock.lastCall[0].where;
      expect(where.effectiveTo.gte.toISOString()).toBe(
        '2026-10-22T00:00:00.000Z',
      );
      expect(where.effectiveFrom.lte.toISOString()).toBe(
        '2026-11-22T00:00:00.000Z',
      );
      // The stored payslip carries the same date-level bounds, so periodKey and
      // the displayed period can never drift across a day boundary.
      const data = (tx.payslip.create as jest.Mock).mock.calls[0][0].data;
      expect(data.periodStart.toISOString()).toBe('2026-10-22T00:00:00.000Z');
      expect(data.periodEnd.toISOString()).toBe('2026-11-22T00:00:00.000Z');
      expect(data.periodKey).toBe('2026-10');
    });

    it('rejects a period that is not a valid date', async () => {
      await expect(
        service.generatePayslip(
          'emp-1',
          new Date('nonsense'),
          new Date('2026-11-21'),
        ),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('getSalaryStructureHistory', () => {
    it('returns all structures ordered by effectiveFrom desc', async () => {
      const result = await service.getSalaryStructureHistory('emp-1');
      expect(prisma.salaryStructure.findMany).toHaveBeenCalledWith({
        where: { employeeId: 'emp-1' },
        orderBy: { effectiveFrom: 'desc' },
      });
      expect(result).toEqual([expectedSalaryStructure]);
    });

    it('throws NotFound for a missing employee', async () => {
      jest.spyOn(prisma.employee, 'findFirst').mockResolvedValue(null);
      await expect(
        service.getSalaryStructureHistory('ghost'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('getSummary', () => {
    it('computes totals from payslips and payments', async () => {
      jest
        .spyOn(prisma.payslip, 'findMany')
        .mockResolvedValueOnce([
          {
            id: 'ps-2',
            periodKey: '2025-05',
            netPay: '10000',
            status: 'approved' as const,
          },
        ])
        .mockResolvedValueOnce([
          {
            id: 'ps-2',
            netPay: '10000',
            payments: [{ amount: '4000' }],
          },
        ]);
      jest.spyOn(prisma.payrollPayment, 'aggregate').mockResolvedValue({
        _sum: { amount: 4000 },
      } as any);

      const result = await service.getSummary('emp-1');

      expect(result).toMatchObject({
        currentStructure: expectedSalaryStructure,
        mirrorSalary: 50000,
        structures: [expectedSalaryStructure],
        totalPaid: 4000,
        outstanding: 6000,
      });
      expect(result.payslips).toEqual([
        {
          id: 'ps-2',
          periodKey: '2025-05',
          netPay: expect.anything(),
          status: 'approved',
        },
      ]);
    });

    it('limits recent payslips to the last six', async () => {
      (prisma.payslip.findMany as jest.Mock).mockClear();
      (prisma.payslip.findMany as jest.Mock)
        .mockResolvedValueOnce(
          Array.from({ length: 6 }, (_, i) => ({
            id: `ps-${i}`,
            periodKey: '2025-05',
            netPay: '10000',
            status: 'paid' as const,
          })),
        )
        .mockResolvedValueOnce([]);
      jest.spyOn(prisma.payrollPayment, 'aggregate').mockResolvedValue({
        _sum: { amount: null },
      } as any);

      const result = await service.getSummary('emp-1');
      const recentCall = (prisma.payslip.findMany as jest.Mock).mock
        .calls[0][0];
      expect(recentCall).toMatchObject({
        where: { employeeId: 'emp-1' },
        orderBy: { createdAt: 'desc' },
        take: 6,
      });
      expect(result.payslips).toHaveLength(6);
      expect(result.outstanding).toBe(0);
    });

    it('throws NotFound for a missing employee', async () => {
      jest.spyOn(prisma.employee, 'findFirst').mockResolvedValue(null);
      await expect(service.getSummary('ghost')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('generatePayslip — commission integration (decision D2)', () => {
    const txFor = (createResult = { id: 'ps-com' }) => ({
      payslip: {
        create: jest.fn().mockReturnValue(createResult),
        findFirst: jest.fn().mockResolvedValue({
          ...mockPayslip,
          status: 'draft',
          periodKey: '2025-06',
        }),
      },
      payslipItem: { createMany: jest.fn().mockResolvedValue({ count: 10 }) },
      commissionEarning: { updateMany: jest.fn().mockResolvedValue({ count: 2 }) },
      commissionLedgerV2: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    });

    it('adds approved, un-payslipped, non-reversed commission as a distinct item and claims it', async () => {
      jest.spyOn(prisma.commissionEarning, 'findMany').mockResolvedValue([
        { id: 'com-1', amount: '500' },
        { id: 'com-2', amount: '250' },
      ]);

      const tx = txFor();
      (prisma.$transaction as jest.Mock).mockImplementationOnce((cb: any) =>
        cb(tx),
      );

      await service.generatePayslip(
        'emp-1',
        new Date('2025-06-01'),
        new Date('2025-06-30'),
      );

      // Each earning becomes a distinct 'Commission' earnings item.
      const items = (tx.payslipItem.createMany as jest.Mock).mock.calls[0][0]
        .data;
      const commissionItems = items.filter(
        (i: any) => i.label === 'Commission',
      );
      expect(commissionItems).toHaveLength(2);
      expect(commissionItems.map((i: any) => i.amount)).toEqual([500, 250]);

      // The payslip total includes the commission (+50000 structure earnings).
      const createData = (tx.payslip.create as jest.Mock).mock.calls[0][0].data;
      expect(createData.totalEarnings).toBe(50750);
      expect(createData.netPay).toBe(47750);

      // Snapshot lock marks the claimed earnings with payslipId.
      expect(tx.commissionEarning.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['com-1', 'com-2'] }, payslipId: null },
        data: { payslipId: expect.any(String) },
      });
    });

    it('scopes the commission lookup to approved + not-yet-payslipped + NOT reversed', async () => {
      const findMany = jest
        .spyOn(prisma.commissionEarning, 'findMany')
        .mockResolvedValue([]);

      const tx = txFor();
      (prisma.$transaction as jest.Mock).mockImplementationOnce((cb: any) =>
        cb(tx),
      );

      await service.generatePayslip(
        'emp-1',
        new Date('2025-06-01'),
        new Date('2025-06-30'),
      );

      const where = findMany.mock.calls[0][0].where;
      expect(where).toMatchObject({
        employeeId: 'emp-1',
        status: 'approved',
        payslipId: null,
        createdAt: {
          gte: new Date('2025-06-01'),
          lte: new Date('2025-06-30'),
        },
      });
      // NOT EXISTS (CommissionReversal) is in the SQL; where carries the rest.
    });

    it('skips the updateMany claim when there is no commission (conditional)', async () => {
      jest.spyOn(prisma.commissionEarning, 'findMany').mockResolvedValue([]);
      const tx = txFor();
      (prisma.$transaction as jest.Mock).mockImplementationOnce((cb: any) =>
        cb(tx),
      );

      await service.generatePayslip(
        'emp-1',
        new Date('2025-06-01'),
        new Date('2025-06-30'),
      );

      expect(tx.commissionEarning.updateMany).not.toHaveBeenCalled();
    });

    /**
     * v2 pays NET of reversals.
     *
     * v1 filtered with `reversals: { none: {} }`, which drops a PARTIALLY
     * reversed earning entirely: a 25% reversal on a ৳100 commission removed
     * all ৳100 from the payslip. v2 must instead contribute the remainder.
     */
    it('pays a partially reversed v2 earning at its net amount', async () => {
      const tx = txFor();
      (prismaMock.commissionLedgerV2.findMany as jest.Mock).mockResolvedValue([
        { id: 'l1', amount: '100.00', reversals: [{ amount: '25.00' }] },
      ]);
      (prisma.$transaction as jest.Mock).mockImplementationOnce((cb: any) => cb(tx));

      const result = await service.generatePayslip(
        'emp-net',
        new Date('2025-06-01'),
        new Date('2025-06-30'),
      );

      // Assert on the rows actually written, the same way the sibling test does.
      const written = (tx.payslipItem.createMany as jest.Mock).mock.calls[0][0].data;
      const commission = written.find((i: { label: string }) => i.label === 'Commission');
      // 100 gross - 25 reversed = 75, not 0 (v1's drop-the-whole) and not 100.
      expect(Number(commission?.amount)).toBeCloseTo(75, 2);
    });

    it('drops a fully reversed v2 earning entirely', async () => {
      const tx = txFor();
      (prismaMock.commissionLedgerV2.findMany as jest.Mock).mockResolvedValue([
        { id: 'l1', amount: '100.00', reversals: [{ amount: '100.00' }] },
      ]);
      (prisma.$transaction as jest.Mock).mockImplementationOnce((cb: any) => cb(tx));

      const result = await service.generatePayslip(
        'emp-full-rev',
        new Date('2025-06-01'),
        new Date('2025-06-30'),
      );

      const written = (tx.payslipItem.createMany as jest.Mock).mock.calls[0][0].data;
      const commission = written.find((i: { label: string }) => i.label === 'Commission');
      expect(Number(commission?.amount ?? 0)).toBe(0);
    });

    it('claims v2 ledger rows so a later payslip cannot pay them twice', async () => {
      const tx = txFor();
      tx.commissionLedgerV2.updateMany = jest.fn().mockResolvedValue({ count: 1 });
      (prismaMock.commissionLedgerV2.findMany as jest.Mock).mockResolvedValue([
        { id: 'l1', amount: '40.00', reversals: [] },
      ]);
      (prisma.$transaction as jest.Mock).mockImplementationOnce((cb: any) => cb(tx));

      await service.generatePayslip(
        'emp-claim',
        new Date('2025-06-01'),
        new Date('2025-06-30'),
      );

      expect(tx.commissionLedgerV2.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ payslipId: null }),
        }),
      );
    });

  });

  describe('findAllPayslips — meta summary (G-23)', () => {
    it('computes employeeCount, gross, commission, deductions, net, paid and outstanding', async () => {
      jest
        .spyOn(prisma.payslip, 'groupBy')
        .mockResolvedValue([{ employeeId: 'e1' }, { employeeId: 'e2' }]);
      jest.spyOn(prisma.payslip, 'aggregate').mockResolvedValue({
        _sum: { totalEarnings: 10000, totalDeductions: 2000, netPay: 8000 },
        employees: 2,
      } as any);
      jest
        .spyOn(prisma.payslipItem, 'aggregate')
        .mockResolvedValue({ _sum: { amount: 500 } });
      jest
        .spyOn(prisma.payrollPayment, 'aggregate')
        .mockResolvedValue({ _sum: { amount: 3000 } });

      const result = await service.findAllPayslips(1, 10, '2025-06');

      expect(result.meta.summary).toEqual({
        employeeCount: 2,
        totalEarnings: 10000,
        totalDeductions: 2000,
        totalCommission: 500,
        netPay: 8000,
        totalPaid: 3000,
        outstanding: 5000,
      });
    });

    it('scopes the paid total to non-voided payments only', async () => {
      jest.spyOn(prisma.payslip, 'groupBy').mockResolvedValue([]);
      jest.spyOn(prisma.payslip, 'aggregate').mockResolvedValue({
        _sum: { totalEarnings: null, totalDeductions: null, netPay: 8000 },
      });
      jest
        .spyOn(prisma.payrollPayment, 'aggregate')
        .mockResolvedValue({ _sum: { amount: 1000 } });

      await service.findAllPayslips(1, 10, '2025-06');

      const call = (prisma.payrollPayment.aggregate as jest.Mock).mock
        .lastCall[0];
      expect(call.where).toMatchObject({ voidedAt: null });
      const summary = (await service.findAllPayslips(1, 10)).meta.summary;
      expect(summary.outstanding).toBe(7000);
    });
  });

  describe('setStatus — actor recording (G-05)', () => {
    it('records reviewedById on draft → reviewed', async () => {
      jest
        .spyOn(prisma.payslip, 'findFirst')
        .mockResolvedValue({ ...mockPayslip, status: 'draft' });
      const update = jest
        .spyOn(prisma.payslip, 'update')
        .mockResolvedValue({ ...mockPayslip, status: 'reviewed' });

      await service.setStatus('ps-1', 'reviewed', 'actor-1');

      const data = update.mock.lastCall![0].data as any;
      expect(data.reviewedById).toBe('actor-1');
    });

    it('records approvedById on reviewed → approved', async () => {
      jest
        .spyOn(prisma.payslip, 'findFirst')
        .mockResolvedValue({ ...mockPayslip, status: 'reviewed' });
      const update = jest
        .spyOn(prisma.payslip, 'update')
        .mockResolvedValue({ ...mockPayslip, status: 'approved' });

      await service.setStatus('ps-1', 'approved', 'actor-2');

      const data = update.mock.lastCall![0].data as any;
      expect(data.approvedById).toBe('actor-2');
    });
  });

  describe('setSalaryStructure — actor recording (G-05)', () => {
    it('records createdById from the actor', async () => {
      const create = jest
        .spyOn(prisma.salaryStructure, 'create')
        .mockResolvedValue(mockSalaryStructure);

      await service.setSalaryStructure(
        {
          employeeId: 'emp-1',
          basicSalary: 30000,
          houseAllowance: 10000,
          medicalAllowance: 5000,
          transportAllowance: 3000,
          otherAllowance: 2000,
          taxDeduction: 2000,
          insuranceDeduction: 1000,
          effectiveFrom: '2025-06-01',
        },
        'actor-3',
      );

      const data = (create as jest.Mock).mock.lastCall![0].data;
      expect(data.createdById).toBe('actor-3');
    });
  });
});
