import { NotFoundException } from '@nestjs/common';
import { HrSelfServiceService } from '../hr-self-service.service';

/**
 * Packet20a census pin: hr-self-service has NO direct Prisma
 * write sites, so there is no 'hr-self-service.writes'
 * closure. Write endpoints delegate (leave ->
 * 'hr-leave.writes', attendance -> 'hr-attendance.writes')
 * and load via resolveEmployeePrisma (salaryStructures +
 * bankAccounts include = salary/bank pinned). These tests
 * fail if a direct write sneaks into this module.
 */
const USER = { betterAuthUserId: 'ba-1', userId: 'user-1' };
const EMP = {
  id: 'emp-1',
  employeeId: 'EMP-1',
  betterAuthUserId: 'ba-1',
  reportingTo: null,
  reports: [],
};

function makeSvc() {
  const prisma = {
    employee: { findFirst: jest.fn().mockResolvedValue(EMP) },
    userProfile: { findMany: jest.fn().mockResolvedValue([]) },
    leaveRequest: {
      findFirst: jest.fn().mockResolvedValue({ id: 'lr-1', employeeId: 'emp-1' }),
    },
  };
  const leave = {
    createRequest: jest.fn().mockResolvedValue({ id: 'lr-1' }),
    cancelRequest: jest.fn().mockResolvedValue({ id: 'lr-1' }),
  };
  const attendance = {
    checkIn: jest.fn().mockResolvedValue({ ok: true }),
    breakStart: jest.fn().mockResolvedValue({ ok: true }),
    breakEnd: jest.fn().mockResolvedValue({ ok: true }),
    checkOut: jest.fn().mockResolvedValue({ ok: true }),
  };
  const svc = new HrSelfServiceService(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    leave as never,
    {} as never,
    attendance as never,
  );
  return { svc, prisma, leave, attendance };
}

describe('hr-self-service writes census (packet20a, no closure)', () => {
  it('createLeaveRequest: Prisma-pinned load + delegate to hr-leave', async () => {
    const { svc, prisma, leave } = makeSvc();
    await svc.createLeaveRequest(USER, {
      typeId: 'lt-1',
      startDate: '2026-12-20',
      endDate: '2026-12-21',
      days: 2,
    } as never);
    const include = prisma.employee.findFirst.mock.calls[0][0].include;
    expect(include.salaryStructures).toBeDefined();
    expect(include.bankAccounts).toBe(true);
    expect(leave.createRequest).toHaveBeenCalledWith(
      expect.objectContaining({ employeeId: 'emp-1', typeId: 'lt-1' }),
      'user-1',
    );
  });

  it('cancelLeaveRequest: ownership check then delegate; foreign = 404', async () => {
    const { svc, prisma, leave } = makeSvc();
    await svc.cancelLeaveRequest(USER, 'lr-1');
    expect(leave.cancelRequest).toHaveBeenCalledWith('lr-1', 'user-1');
    prisma.leaveRequest.findFirst.mockResolvedValue({
      id: 'lr-2',
      employeeId: 'emp-other',
    });
    await expect(svc.cancelLeaveRequest(USER, 'lr-2')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('attendance actions delegate to hr-attendance with session employee', async () => {
    const { svc, attendance } = makeSvc();
    await svc.checkInSelf(USER, 'note');
    await svc.breakStartSelf(USER);
    await svc.breakEndSelf(USER);
    await svc.checkOutSelf(USER);
    expect(attendance.checkIn).toHaveBeenCalledWith('emp-1', {
      note: 'note',
      date: undefined,
    });
    expect(attendance.breakStart).toHaveBeenCalledWith('emp-1', {
      date: undefined,
    });
    expect(attendance.breakEnd).toHaveBeenCalledWith('emp-1', {
      date: undefined,
    });
    expect(attendance.checkOut).toHaveBeenCalledWith('emp-1', {
      note: undefined,
      date: undefined,
    });
  });
});
