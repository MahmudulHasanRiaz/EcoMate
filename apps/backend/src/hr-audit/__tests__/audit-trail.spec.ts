import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { Test, TestingModule } from '@nestjs/testing';
import { PayrollService } from '../../payroll/payroll.service';
import { EmployeesService } from '../../employees/employees.service';
import { HrPaymentsService } from '../../hr-payments/hr-payments.service';
import { CommissionsService } from '../../commissions/commissions.service';
import { HrLeaveService } from '../../hr-leave/hr-leave.service';
import { HrAttendanceService } from '../../hr-attendance/hr-attendance.service';
import { PrismaService } from '../../prisma/prisma.service';
import { EncryptionService } from '../../common/utils/encryption';
import { AttendanceDevicesService } from '../../attendance-devices/attendance-devices.service';

function makePrismaMock() {
  return {
    // Identity collapse: EmployeesService.update → attachIdentity →
    // loadIdentityParts reads UserProfile displays + the override
    // table; both default empty here.
    userProfile: { findMany: jest.fn().mockResolvedValue([]) },
    userPermissionOverride: { findMany: jest.fn().mockResolvedValue([]) },
    employee: {
      findFirst: jest.fn().mockResolvedValue({ id: 'emp1', joiningDate: new Date('2024-01-01'), status: 'active' }),
      update: jest.fn().mockResolvedValue({}),
    },
    salaryStructure: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn().mockResolvedValue({ id: 'ss1' }),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    employmentHistory: {
      createMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    payslip: {
      findFirst: jest.fn().mockResolvedValue({ id: 'ps1', status: 'approved', netPay: 50000 }),
      update: jest.fn().mockResolvedValue({}),
    },
    payrollPayment: {
      create: jest.fn().mockResolvedValue({ id: 'pay1' }),
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
      update: jest.fn().mockResolvedValue({ id: 'pay1', voidedAt: new Date(), voidedById: 'actor1', voidReason: 'test' }),
      findFirst: jest.fn().mockResolvedValue({ id: 'pay1', payslipId: 'ps1', voidedAt: null }),
    },
    commissionEarning: {
      findFirst: jest.fn().mockResolvedValue({ id: 'ce1', status: 'approved', amount: 1000, orderId: 'ord1' }),
    },
    commissionReversal: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'cr1' }),
    },
    order: {
      findFirst: jest.fn().mockResolvedValue({ id: 'ord1', total: 10000 }),
    },
    orderStatus: {
      findFirst: jest.fn().mockResolvedValue(null),
    },
    leaveRequest: {
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({ id: 'lr1' }),
      findFirst: jest.fn().mockResolvedValue({ id: 'lr1', status: 'pending', startDate: new Date('2025-01-01'), endDate: new Date('2025-01-03'), employeeId: null, createdById: 'u1' }),
      findUnique: jest.fn().mockResolvedValue(null),
    },
    leaveType: {
      findFirst: jest.fn().mockResolvedValue(null),
    },
    attendanceDay: {
      findFirst: jest.fn().mockResolvedValue({ id: 'ad1', status: 'present', workedMinutes: 480, breakMinutes: 60 }),
    },
    attendanceAdjustment: {
      create: jest.fn().mockResolvedValue({ id: 'aa1' }),
    },
    attendanceSession: { findFirst: jest.fn() },
    attendanceBreak: { findFirst: jest.fn() },
    $transaction: jest.fn(async (fn: any) => fn({
      salaryStructure: { updateMany: jest.fn().mockResolvedValue({ count: 0 }), create: jest.fn().mockResolvedValue({ id: 'ss1' }) },
      employee: { update: jest.fn().mockResolvedValue({}) },
      payrollPayment: { create: jest.fn().mockResolvedValue({ id: 'pay1' }), aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }), update: jest.fn().mockResolvedValue({}) },
      payslip: { update: jest.fn().mockResolvedValue({}) },
      attendanceAdjustment: { create: jest.fn().mockResolvedValue({ id: 'aa1' }) },
      attendanceDay: { update: jest.fn().mockResolvedValue({}) },
      employmentHistory: { createMany: jest.fn().mockResolvedValue({ count: 0 }) },
      leaveRequest: { update: jest.fn().mockResolvedValue({ id: 'lr1' }) },
    })),
  } as any;
}

describe('G-19/G-05/G-20 — HR audit trail (actor fields)', () => {
  let prisma: ReturnType<typeof makePrismaMock>;
  let payroll: PayrollService;
  let employees: EmployeesService;
  let payments: HrPaymentsService;
  let commissions: CommissionsService;
  let leave: HrLeaveService;
  let attendance: HrAttendanceService;

  beforeEach(() => {
    prisma = makePrismaMock();

    payroll = new PayrollService(attachSqlFake(prisma), undefined, attachSqlFake(prisma) as never);
    employees = new EmployeesService(attachSqlFake(prisma), {} as any, attachSqlFake(prisma) as never);
    payments = new HrPaymentsService(attachSqlFake(prisma), undefined, attachSqlFake(prisma) as never);
    commissions = new CommissionsService(attachSqlFake(prisma), undefined, attachSqlFake(prisma) as never);
    leave = new HrLeaveService(attachSqlFake(prisma), attachSqlFake(prisma) as never);
    attendance = new HrAttendanceService(attachSqlFake(prisma), undefined, attachSqlFake(prisma) as never);
  });

  it('PayrollService.setSalaryStructure passes createdById', async () => {
    prisma.employee.findFirst.mockResolvedValueOnce({ id: 'emp1', joiningDate: new Date('2024-01-01'), status: 'active' });
    await payroll.setSalaryStructure(
      { employeeId: 'emp1', basicSalary: 50000, effectiveFrom: '2025-06-01' },
      'actor-123',
    );

    const tx = await prisma.$transaction.mock.calls[0][0]({
      salaryStructure: prisma.salaryStructure,
      employee: prisma.employee,
    });
    expect(prisma.salaryStructure.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ createdById: 'actor-123' }),
      }),
    );
  });

  it('EmployeesService.update writes EmploymentHistory with changedById', async () => {
    prisma.employee.findFirst
      .mockResolvedValueOnce({
        id: 'emp1', status: 'active', employmentType: 'full_time',
        departmentId: 'd1', designationId: 'dg1', accessPresetId: null,
        reportingToId: null, joiningDate: new Date('2024-01-01'),
        exitDate: null, exitReason: null, confirmationDate: null,
        dateOfBirth: null, gender: null, nationality: null, nidNumber: null,
        presentAddress: null, permanentAddress: null, emergencyContactName: null,
        emergencyContactPhone: null, emergencyContactRelation: null,
        attendanceMethod: 'NONE', salary: 50000, bankAccountNo: null, bankName: null,
        department: { id: 'd1', name: 'Eng' }, designation: { id: 'dg1', name: 'SE' },
        reportingTo: null,
      })
      .mockResolvedValueOnce(null); // for any validation lookups

    // Capture the tx mock returned by $transaction
    let txMock: any;
    prisma.$transaction.mockImplementationOnce(async (fn: any) => {
      txMock = {
        employee: { update: jest.fn().mockResolvedValue({}) },
        employmentHistory: { createMany: jest.fn().mockResolvedValue({ count: 0 }) },
        leaveRequest: { update: jest.fn().mockResolvedValue({ id: 'lr1' }) },
      };
      return fn(txMock);
    });

    await employees.update('emp1', { status: 'on_leave' }, 'actor-456');

    expect(
      (prisma as any).__sqlCalls.some(
        (c: any) => c.sql.includes('EmploymentHistory') && c.params.includes('actor-456'),
      ),
    ).toBe(true);
  });

  it('HrPaymentsService.voidPayment records voidedById + voidReason', async () => {
    prisma.payslip.findFirst.mockResolvedValueOnce({ id: 'ps1', status: 'paid', netPay: 50000 });
    prisma.payrollPayment.findFirst.mockResolvedValueOnce({ id: 'pay1', payslipId: 'ps1', voidedAt: null, amount: 10000 });
    prisma.payrollPayment.aggregate.mockResolvedValueOnce({ _sum: { amount: 10000 } });
    const txMock = {
      payrollPayment: {
        update: jest.fn().mockResolvedValue({}),
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
      },
      payslip: { update: jest.fn().mockResolvedValue({}) },
    };
    prisma.$transaction.mockImplementationOnce(async (fn: any) => fn(txMock));

    await payments.voidPayment('ps1', 'pay1', 'Duplicate payment', 'actor-789');

    expect(txMock.payrollPayment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          voidedById: 'actor-789',
          voidReason: 'Duplicate payment',
        }),
      }),
    );
  });

  it('CommissionsService.reverseEarning records reversedById', async () => {
    prisma.commissionEarning.findFirst.mockResolvedValueOnce({
      id: 'ce1', status: 'approved', amount: 1000, orderId: 'ord1',
    });
    prisma.commissionReversal.findFirst.mockResolvedValueOnce(null);
    prisma.order.findFirst.mockResolvedValueOnce({ id: 'ord1', total: 10000 });

    await commissions.reverseEarning(
      'ce1',
      { reason: 'Order refunded', orderId: 'ord1' },
      'actor-abc',
    );

    expect(prisma.commissionReversal.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ reversedById: 'actor-abc' }),
      }),
    );
  });

  it('HrLeaveService.approveRequest records approvedById', async () => {
    prisma.leaveRequest.findFirst.mockImplementation(async (args: any) =>
      args?.where?.id === 'lr1'
        ? { id: 'lr1', status: 'pending', startDate: new Date('2025-01-01'), endDate: new Date('2025-01-03'), employeeId: null, createdById: 'u1' }
        : null,
    );

    await leave.approveRequest('lr1', { decisionNote: 'OK' }, 'actor-def');

    expect((prisma as any).__sqlCalls.some((c: any) => c.sql.includes('LeaveRequest') && c.params.includes('actor-def'))).toBe(true);
  });

  it('HrAttendanceService.adjust records adjustedById', async () => {
    prisma.employee.findFirst.mockResolvedValueOnce({ id: 'emp1' });
    prisma.attendanceDay.findFirst.mockResolvedValueOnce({
      id: 'ad1', status: 'present', workedMinutes: 480, breakMinutes: 60,
    });
    const txMock = {
      attendanceDay: { update: jest.fn().mockResolvedValue({}) },
      attendanceAdjustment: { create: jest.fn().mockResolvedValue({ id: 'aa1' }) },
    };
    prisma.$transaction.mockImplementationOnce(async (fn: any) => fn(txMock));

    await attendance.adjust('emp1', {
      field: 'workedMinutes',
      dayId: 'ad1',
      originalValue: '480',
      correctedValue: '500',
      reason: 'Forgot to log break',
    }, 'actor-ghi');

    expect(
      (prisma as any).__sqlCalls.some(
        (c: any) => c.sql.includes('AttendanceAdjustment') && c.params.includes('actor-ghi'),
      ),
    ).toBe(true);
  });
});
