import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
import { DATABASE_SERVICE } from '../../database/database.module';
installTenantContext();
import { Test, TestingModule } from '@nestjs/testing';
import {
  NotFoundException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { EmployeeStatus, EmploymentType } from '../../database/shared-types';
import { EmployeesService } from '../employees.service';
import { PrismaService } from '../../prisma/prisma.service';
import { CentralAuthClient } from '../../auth/central-auth.client';
import { CreateEmployeeDto } from '../dto/create-employee.dto';
import { dhakaDateParts } from '../../common/utils/dhaka-time';

  describe('EmployeesService', () => {
  let service: EmployeesService;
  let prisma: PrismaService;
  let centralAuth: any;

  // History rows are written one INSERT per row at the SQL boundary;
  // collect create + createMany mirror data uniformly.
  const parseHistoryValue = (v: any) =>
    typeof v === 'string' ? JSON.parse(v) : v;
  const historyRows = (): any[] => {
    const h = prisma.employmentHistory as any;
    return [
      ...h.create.mock.calls.map((c: any) => c[0].data),
      ...h.createMany.mock.calls.flatMap((c: any) => c[0].data),
    ];
  };

  const mockDepartment = {
    id: 'dept-1',
    name: 'Engineering',
    slug: 'engineering',
    description: null,
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const mockDesignation = {
    id: 'desig-1',
    name: 'Developer',
    slug: 'developer',
    level: 1,
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const mockEmployee = {
    id: 'emp-1',
    betterAuthUserId: 'ba-user-test',
    employeeId: 'EMP-250624-0001',
    firstName: 'John',
    lastName: 'Doe',
    email: 'john@example.com',
    phone: '+8801711111111',
    departmentId: 'dept-1',
    designationId: 'desig-1',
    employmentType: EmploymentType.full_time,
    status: EmployeeStatus.active,
    joiningDate: new Date('2025-01-15'),
    exitDate: null,
    salary: '50000',
    bankAccountNo: null,
    bankName: null,
    address: null,
    city: null,
    emergencyContact: null,
    notes: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    department: mockDepartment,
    designation: mockDesignation,
  };

  const {
    address: _address,
    city: _city,
    firstName: _firstName,
    lastName: _lastName,
    email: _email,
    phone: _phone,
    emergencyContact: _emergencyContact,
    department: _department,
    designation: _designation,
    ...mockEmployeeRow
  } = mockEmployee;
  const expectedEmployee = {
    ...mockEmployeeRow,
    salary: new Prisma.Decimal(mockEmployee.salary),
    department: {
      id: mockDepartment.id,
      name: mockDepartment.name,
      slug: mockDepartment.slug,
    },
    designation: {
      id: mockDesignation.id,
      name: mockDesignation.name,
      slug: mockDesignation.slug,
      level: mockDesignation.level,
    },
  };

  const mockBankAccount = {
    id: 'ba-1',
    employeeId: 'emp-1',
    bankName: 'DBBL',
    branchName: null,
    accountName: 'John Doe',
    accountNumber: '1234567890',
    accountType: 'SAVINGS',
    routingNumber: null,
    isPrimary: false,
    verificationStatus: 'PENDING',
    notes: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const mockSalaryStructure = {
    id: 'ss-1',
    employeeId: 'emp-1',
    basicSalary: '50000',
    houseAllowance: '5000',
    medicalAllowance: '2000',
    transportAllowance: '1000',
    otherAllowance: '0',
    taxDeduction: '3000',
    insuranceDeduction: '0',
    otherDeduction: '0',
    totalEarnings: '58000',
    totalDeductions: '3000',
    netSalary: '55000',
    effectiveFrom: new Date(),
    effectiveTo: null,
    isActive: true,
    createdById: null,
    updatedById: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(async () => {
    centralAuth = {
      getCentralUserById: jest.fn(),
      getMemberRoleInternal: jest.fn().mockResolvedValue(null),
      updateCentralUser: jest.fn().mockResolvedValue(undefined),
      searchCentralUsers: jest.fn().mockResolvedValue([]),
      listOrganizationMembersInternal: jest.fn().mockResolvedValue([]),
      resolveTenantIdForOrg: jest.fn(() => 'tenant-1'),
    };
    const prismaMock = {
      employee: {
        findMany: jest.fn().mockResolvedValue([mockEmployee]),
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn(),
        create: jest.fn().mockResolvedValue(mockEmployee),
        update: jest.fn().mockResolvedValue(mockEmployee),
        delete: jest.fn().mockResolvedValue(mockEmployee),
        count: jest.fn().mockResolvedValue(1),
      },
      department: {
        findFirst: jest.fn().mockResolvedValue(mockDepartment),
      },
      designation: {
        findFirst: jest.fn().mockResolvedValue(mockDesignation),
      },
      accessPreset: {
        findFirst: jest.fn(async ({ where }: any) =>
          where?.id === 'system-preset-manager'
            ? { id: 'system-preset-manager', name: 'Manager' }
            : { id: 'preset-1', name: 'Staff' },
        ),
      },
      employmentHistory: {
        create: jest.fn().mockResolvedValue({}),
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
        count: jest.fn().mockResolvedValue(0),
      },
      userProfile: {
        // Identity collapse: names/emails live on UserProfile, keyed by
        // the central user id. Resolve from a small table so the
        // reporting-manager history tests get Jane's name too.
        findMany: jest.fn(async ({ where }: any) => {
          const ids: string[] = where?.betterAuthUserId?.in ?? [];
          const table = [
            {
              betterAuthUserId: 'ba-user-test',
              firstName: 'John',
              lastName: 'Doe',
              email: 'john@example.com',
            },
            {
              betterAuthUserId: 'ba-user-9',
              firstName: 'Jane',
              lastName: 'Doe',
              email: 'jane@example.com',
            },
          ];
          return ids.length
            ? table.filter((r) => ids.includes(r.betterAuthUserId))
            : table;
        }),
      },
      userPermissionOverride: {
        findMany: jest.fn().mockResolvedValue([]),
        upsert: jest.fn().mockResolvedValue({}),
      },
      orderCounter: {
        upsert: jest.fn().mockResolvedValue({ date: '250624', seq: 1 }),
      },
      attendanceSettings: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'global', mode: 'BOTH' }),
      },
      employeeBankAccount: {
        count: jest.fn().mockResolvedValue(2),
        findMany: jest.fn().mockResolvedValue([mockBankAccount]),
        findFirst: jest.fn().mockResolvedValue(mockBankAccount),
        create: jest.fn().mockResolvedValue(mockBankAccount),
        update: jest.fn().mockResolvedValue(mockBankAccount),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        delete: jest.fn().mockResolvedValue(mockBankAccount),
      },
      salaryStructure: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue(mockSalaryStructure),
        count: jest.fn().mockResolvedValue(0),
      },
      payslip: { count: jest.fn().mockResolvedValue(0) },
      employeeEarning: { count: jest.fn().mockResolvedValue(0) },
      employeeDeduction: { count: jest.fn().mockResolvedValue(0) },
      commissionRule: { count: jest.fn().mockResolvedValue(0) },
      commissionEarning: { count: jest.fn().mockResolvedValue(0) },
      leaveRequest: { count: jest.fn().mockResolvedValue(0) },
      attendanceDay: { count: jest.fn().mockResolvedValue(0) },
      weeklyOff: { count: jest.fn().mockResolvedValue(0) },
      shiftPreset: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'sp-1',
          name: 'General',
          isActive: true,
        }),
      },
      shiftAssignment: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'sa-1' }),
        update: jest.fn().mockResolvedValue({ id: 'sa-1' }),
      },
      $transaction: jest.fn(),
    };
    prismaMock.$transaction.mockImplementation(
      async (cb: (tx: typeof prismaMock) => Promise<unknown>) => cb(prismaMock),
    );

    (centralAuth.getCentralUserById as jest.Mock).mockResolvedValue({
      id: 'ba-user-test',
      name: 'John Doe',
      email: 'john@example.com',
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EmployeesService,
        ...(() => { const __p = attachSqlFake(prismaMock); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
        {
          provide: CentralAuthClient,
          useValue: centralAuth,
        },
      ],
    }).compile();

    service = module.get<EmployeesService>(EmployeesService);
    prisma = module.get<PrismaService>(PrismaService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('create', () => {
    it('should create an employee', async () => {
      const dto: CreateEmployeeDto = {
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
        departmentId: 'dept-1',
        designationId: 'desig-1',
        employmentType: 'full_time',
      };
      const result = await service.create(dto);
      expect(result).toMatchObject({
        ...expectedEmployee,
        bankAccounts: [],
        salaryStructures: [],
        // Identity collapse: the `betterAuthUser` compatibility shape is
        // assembled from UserProfile + overrides + membership, not a BA row.
        betterAuthUser: {
          id: 'ba-user-test',
          name: 'John Doe',
          email: 'john@example.com',
          role: 'employee',
          override_permissions: [],
          denied_permissions: [],
        },
      });
      expect(prisma.employee.create).toHaveBeenCalled();
    });

    // ── Counter split + Dhaka day key (dashboard-counts audit §1c/§6 P1.4+P1.6) ──
    it("mints EMP numbers from the 'EMP' family keyed by the Dhaka day", async () => {
      const dto: CreateEmployeeDto = {
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
        departmentId: 'dept-1',
        designationId: 'desig-1',
        employmentType: 'full_time',
      };
      const { year, month, day } = dhakaDateParts();
      const dateStr = `${String(year).slice(2)}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`;

      await service.create(dto);

      expect(prisma.orderCounter.upsert).toHaveBeenCalledWith({
        where: { tenantId_date_family: expect.objectContaining({ date: dateStr, family: 'EMP' }) },
        create: { date: dateStr, family: 'EMP', seq: 1 },
        update: { seq: { increment: 1 } },
      });
      const data = (prisma.employee.create as jest.Mock).mock.calls[0][0]
        .data;
      expect(data.employeeId).toBe(`EMP-${dateStr}-0001`);
    });

    it('should throw if department not found', async () => {
      jest.spyOn(prisma.department, 'findFirst').mockResolvedValue(null);
      const dto: CreateEmployeeDto = {
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
        departmentId: 'invalid',
      };
      await expect(service.create(dto)).rejects.toThrow(NotFoundException);
    });

    it('should throw if user is already an employee', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      const dto: CreateEmployeeDto = {
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
      };
      await expect(service.create(dto)).rejects.toThrow(ConflictException);
    });

    it('converts a concurrent P2002 race on betterAuthUserId into 409', async () => {
      (prisma.employee.create as jest.Mock).mockRejectedValue({
        code: 'P2002',
        meta: { target: ['betterAuthUserId'] },
      });
      const dto: CreateEmployeeDto = {
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
      };
      await expect(service.create(dto)).rejects.toThrow(ConflictException);
      await expect(service.create(dto)).rejects.toThrow(
        /already an employee/i,
      );
    });

    it('rethrows non-unique failures from the create', async () => {
      (prisma.employee.create as jest.Mock).mockRejectedValue(
        new Error('boom'),
      );
      const dto: CreateEmployeeDto = {
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
      };
      await expect(service.create(dto)).rejects.toThrow('boom');
    });

    it('adds an org membership as employee when the hire has none (customer being hired)', async () => {
      // Identity collapse: the profile stores no role — the hire itself
      // adds the membership. The old test asserted a UserProfile role flip.
      (centralAuth.getMemberRoleInternal as jest.Mock).mockResolvedValue(null);
      const dto: CreateEmployeeDto = {
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
      };
      await service.create(dto);
      expect(centralAuth.updateCentralUser).toHaveBeenCalledWith(
        'ba-user-test',
        { organizationId: 'tenant-1', orgRole: 'employee' },
      );
    });

    it('does not demote an admin hire — admin rights come from the role, not the preset', async () => {
      (centralAuth.getMemberRoleInternal as jest.Mock).mockResolvedValue(
        'admin',
      );
      const dto: CreateEmployeeDto = {
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
      };
      await service.create(dto);
      // Membership re-asserted as-is (admin is exempt from hire demotion).
      expect(centralAuth.updateCentralUser).toHaveBeenCalledWith(
        'ba-user-test',
        { organizationId: 'tenant-1', orgRole: 'admin' },
      );
    });

    it('does not demote an already-employee hire', async () => {
      (centralAuth.getMemberRoleInternal as jest.Mock).mockResolvedValue(
        'employee',
      );
      const dto: CreateEmployeeDto = {
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
      };
      await service.create(dto);
      expect(centralAuth.updateCentralUser).toHaveBeenCalledWith(
        'ba-user-test',
        { organizationId: 'tenant-1', orgRole: 'employee' },
      );
    });

    it.each(['cashier', 'packing_assistant'])(
      'demotes a %s hired through HR to employee so the access preset governs them',
      async (orgRole) => {
        (centralAuth.getMemberRoleInternal as jest.Mock).mockResolvedValue(
          orgRole,
        );
        const dto: CreateEmployeeDto = {
          betterAuthUserId: 'ba-user-test',
          joiningDate: '2025-01-15',
        };
        await service.create(dto);
        expect(centralAuth.updateCentralUser).toHaveBeenCalledWith(
          'ba-user-test',
          { organizationId: 'tenant-1', orgRole: 'employee' },
        );
      },
    );

    it('fails closed on an unknown org role for the hire', async () => {
      (centralAuth.getMemberRoleInternal as jest.Mock).mockResolvedValue(
        'wizard',
      );
      const dto: CreateEmployeeDto = {
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
      };
      await expect(service.create(dto)).rejects.toThrow(
        'Unknown organization role',
      );
      expect(prisma.employee.create).not.toHaveBeenCalled();
    });

    it('throws when the central user does not exist', async () => {
      (centralAuth.getCentralUserById as jest.Mock).mockResolvedValue(null);
      const dto: CreateEmployeeDto = {
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
      };
      await expect(service.create(dto)).rejects.toThrow(
        'Better Auth user not found',
      );
    });

    it('assigns the seeded default preset when the hire omits accessPresetId', async () => {
      const dto: CreateEmployeeDto = {
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
      };
      await service.create(dto);
      // Without a preset an employee resolves to zero permissions, so a hire
      // created without one could sign in and see nothing.
      expect(prisma.accessPreset.findFirst).toHaveBeenCalled();
      expect(prisma.employee.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            accessPresetId: 'system-preset-manager',
          }),
        }),
      );
    });

    it('falls back to the tenant-scoped system Manager preset in SaaS', async () => {
      const dto: CreateEmployeeDto = {
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
      };
      (prisma.accessPreset.findFirst as jest.Mock).mockImplementation(
        async ({ where }: any) => {
          if (where?.id === 'system-preset-manager') return null;
          if (where?.isSystem === true && where?.name === 'Manager') {
            return { id: 'tenant-manager' };
          }
          return null;
        },
      );

      await service.create(dto);

      expect(prisma.employee.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ accessPresetId: 'tenant-manager' }),
        }),
      );
    });

    it('uses the explicitly chosen preset instead of the default', async () => {
      const dto: CreateEmployeeDto = {
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
        accessPresetId: 'preset-1',
      };
      await service.create(dto);
      expect(prisma.employee.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ accessPresetId: 'preset-1' }),
        }),
      );
    });

    it('should persist status and exitDate on create when provided', async () => {
      const dto: CreateEmployeeDto = {
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
        status: 'inactive',
        exitDate: '2025-06-01',
      };
      await service.create(dto);
      expect(prisma.employee.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'inactive',
            exitDate: expect.any(Date),
          }),
        }),
      );
    });

    it('should accept reportingToId on create', async () => {
      const dto: CreateEmployeeDto = {
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
        reportingToId: 'emp-9',
      };
      (prisma.employee.findFirst as jest.Mock)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'emp-9', employeeId: 'EMP-250624-0009' });
      await service.create(dto);
      expect(prisma.employee.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ reportingToId: 'emp-9' }),
        }),
      );
    });

    it('should throw when reporting manager does not exist on create', async () => {
      const dto: CreateEmployeeDto = {
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
        reportingToId: 'ghost',
      };
      (prisma.employee.findFirst as jest.Mock)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      await expect(service.create(dto)).rejects.toThrow(NotFoundException);
    });

    it('rejects a retired shift preset rather than creating the employee without a shift', async () => {
      // Previously `if (preset && preset.isActive)` fell through: the employee
      // row was created, no shift was assigned, and the admin saw a success
      // toast. A partial employee is worse than a clear error.
      const base: CreateEmployeeDto = {
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
        employmentType: 'full_time',
      };
      (prisma.shiftPreset.findFirst as jest.Mock).mockResolvedValue({
        id: 'sp-1',
        name: 'Old',
        isActive: false,
      });
      await expect(
        service.create({ ...base, shiftPresetId: 'sp-1' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a shift preset that does not exist on create', async () => {
      const base: CreateEmployeeDto = {
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
        employmentType: 'full_time',
      };
      (prisma.shiftPreset.findFirst as jest.Mock).mockResolvedValue(null);
      await expect(
        service.create({ ...base, shiftPresetId: 'ghost' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('honours an explicitly empty shiftDays as "no days chosen" on create', async () => {
      const base: CreateEmployeeDto = {
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
        employmentType: 'full_time',
      };
      await service.create({ ...base, shiftPresetId: 'sp-1', shiftDays: [] });
      expect(prisma.shiftAssignment.create).not.toHaveBeenCalled();
    });

    it('assigns the rotation items it was given, on the exact weekdays', async () => {
      const base: CreateEmployeeDto = {
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
        employmentType: 'full_time',
      };
      await service.create({
        ...base,
        shiftRotations: [
          { dayOfWeek: 1, shiftPresetId: 'sp-1' },
          { dayOfWeek: 3, shiftPresetId: 'sp-1' },
        ],
      });
      const days = (prisma.shiftAssignment.create as jest.Mock).mock.calls.map(
        (c: any) => c[0].data.dayOfWeek,
      );
      expect(days).toEqual([1, 3]);
    });
  });

  describe('findAll', () => {
    it('should return paginated employees', async () => {
      const result = await service.findAll({ page: 1, perPage: 10 });
      expect(result.data).toHaveLength(1);
      expect(result.meta.total).toBe(1);
    });
  });

  describe('findOne', () => {
    it('should return an employee', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      const result = await service.findOne('emp-1');
      // Identity collapse: the `betterAuthUser` compatibility shape rides
      // along (name/email from UserProfile, role from membership).
      expect(result).toMatchObject({
        ...expectedEmployee,
        betterAuthUser: {
          id: 'ba-user-test',
          name: 'John Doe',
          email: 'john@example.com',
          role: 'employee',
          override_permissions: [],
          denied_permissions: [],
        },
      });
    });

    it('should throw if not found', async () => {
      await expect(service.findOne('invalid')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('update', () => {
    it('should update an employee', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      const result = await service.update('emp-1', { departmentId: 'dept-2' });
      // Identity collapse: update returns the `betterAuthUser`
      // compatibility shape (name/email from UserProfile, role from
      // membership) alongside the row.
      expect(result).toMatchObject({
        ...expectedEmployee,
        betterAuthUser: {
          id: 'ba-user-test',
          name: 'John Doe',
          email: 'john@example.com',
          role: 'employee',
          override_permissions: [],
          denied_permissions: [],
        },
      });
      expect(prisma.employee.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'emp-1' } }),
      );
    });

    it('drops an explicit null joiningDate instead of writing it to a NOT NULL column', async () => {
      // Employee.joiningDate is NOT NULL. A client that sends null (an edit
      // dialog with the date picker blank) used to reach Prisma and throw,
      // failing the entire save.
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await service.update('emp-1', { joiningDate: null as any, notes: 'x' });
      const data = (prisma.employee.update as jest.Mock).mock.calls[0][0].data;
      expect(data).not.toHaveProperty('joiningDate');
      expect(data.notes).toBe('x');
    });

    it('never rewrites the identity link from an update payload', async () => {
      // PartialType used to inherit betterAuthUserId, so a PUT could silently
      // re-point an employee at a different login with no audit row.
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await service.update('emp-1', {
        betterAuthUserId: 'someone-else',
      } as any);
      const data = (prisma.employee.update as jest.Mock).mock.calls[0][0].data;
      expect(data).not.toHaveProperty('betterAuthUserId');
    });

    it('writes HR-only custom access to the tenant-local override table and never to the employee row', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await service.update(
        'emp-1',
        {
          customAccessAdds: ['view_orders', 'ghost_key'],
          customAccessRemoves: ['create_orders'],
        },
        'actor-1',
        ['view_orders', 'create_orders', 'manage_employees'],
      );
      const data = (prisma.employee.update as jest.Mock).mock.calls[0][0].data;
      expect(data).not.toHaveProperty('customAccessAdds');
      expect(data).not.toHaveProperty('customAccessRemoves');
      // Identity collapse: overrides live on UserPermissionOverride,
      // keyed by the central user id (the BA row is deleted).
      expect(prisma.userPermissionOverride.upsert).toHaveBeenCalledWith({
        where: {
          tenantId_betterAuthUserId: {
            tenantId: expect.anything(),
            betterAuthUserId: 'ba-user-test',
          },
        },
        create: expect.objectContaining({
          betterAuthUserId: 'ba-user-test',
          overridePermissions: ['view_orders'],
          deniedPermissions: ['create_orders'],
        }),
        update: {
          overridePermissions: ['view_orders'],
          deniedPermissions: ['create_orders'],
        },
      });
    });

    it('clearing custom access with empty arrays writes empty lists to the override table', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await service.update(
        'emp-1',
        { customAccessAdds: [], customAccessRemoves: [] },
        'actor-1',
        ['manage_employees'],
      );
      expect(prisma.userPermissionOverride.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: { overridePermissions: [], deniedPermissions: [] },
        }),
      );
    });

    it('leaves custom access untouched when neither list is provided', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await service.update('emp-1', { notes: 'x' });
      expect(prisma.userPermissionOverride.upsert).not.toHaveBeenCalled();
    });

    it('forbids assigning a preset broader than the actor holds', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      (prisma.accessPreset.findFirst as jest.Mock).mockResolvedValue({
        id: 'preset-1',
        name: 'Staff',
        permissions: ['view_orders', 'manage_presets'],
      });
      await expect(
        service.update('emp-1', { accessPresetId: 'preset-1' }, 'actor-1', [
          'view_orders',
          'manage_employees',
        ]),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('forbids custom additions broader than the actor holds', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await expect(
        service.update(
          'emp-1',
          { customAccessAdds: ['manage_presets'] },
          'actor-1',
          ['view_orders', 'manage_employees'],
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('never writes nested shift payloads as scalar columns', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await service.update('emp-1', {
        shiftPresetId: 'sp-1',
        shiftDays: [1, 2],
      } as any);
      const data = (prisma.employee.update as jest.Mock).mock.calls[0][0].data;
      expect(data).not.toHaveProperty('shiftPresetId');
      expect(data).not.toHaveProperty('shiftDays');
    });

    it('rejects assigning a retired shift preset instead of silently skipping it', async () => {
      // `if (preset && preset.isActive)` fell through with no error: the employee
      // saved, the shift was never assigned, and the admin saw success.
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      (prisma.shiftPreset.findFirst as jest.Mock).mockResolvedValue({
        id: 'sp-1',
        name: 'Old',
        isActive: false,
      });
      await expect(
        service.update('emp-1', { shiftPresetId: 'sp-1' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.shiftAssignment.create).not.toHaveBeenCalled();
    });

    it('rejects a shift preset that does not exist', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      (prisma.shiftPreset.findFirst as jest.Mock).mockResolvedValue(null);
      await expect(
        service.update('emp-1', { shiftPresetId: 'ghost' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('honours an explicitly empty shiftDays as "no days chosen"', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await service.update('emp-1', { shiftPresetId: 'sp-1', shiftDays: [] });
      expect(prisma.shiftAssignment.create).not.toHaveBeenCalled();
    });

    it('should throw if employee not found', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(null);
      await expect(
        service.update('nonexistent', { bankName: 'Test Bank' }),
      ).rejects.toThrow(NotFoundException);
    });

    it('should persist status on update', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await service.update('emp-1', { status: 'inactive' });
      expect(prisma.employee.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'inactive' }),
        }),
      );
    });

    it('should persist exitDate on update', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await service.update('emp-1', { exitDate: '2025-06-01' });
      expect(prisma.employee.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ exitDate: expect.any(Date) }),
        }),
      );
    });

    it('should allow active→inactive transition', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await service.update('emp-1', { status: 'inactive' });
      expect(prisma.employee.update).toHaveBeenCalled();
    });

    it('should allow inactive→active transition', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue({
        ...mockEmployee,
        status: EmployeeStatus.inactive,
      });
      await service.update('emp-1', { status: 'active' });
      expect(prisma.employee.update).toHaveBeenCalled();
    });

    it('should allow active→on_leave transition', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await service.update('emp-1', { status: 'on_leave' });
      expect(prisma.employee.update).toHaveBeenCalled();
    });

    it('should allow on_leave→suspended transition', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue({
        ...mockEmployee,
        status: EmployeeStatus.on_leave,
      });
      await service.update('emp-1', { status: 'suspended' });
      expect(prisma.employee.update).toHaveBeenCalled();
    });

    it('should allow suspended→active transition', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue({
        ...mockEmployee,
        status: EmployeeStatus.suspended,
      });
      await service.update('emp-1', { status: 'active' });
      expect(prisma.employee.update).toHaveBeenCalled();
    });

    it('should block inactive→on_leave→terminated chain from suspended', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue({
        ...mockEmployee,
        status: EmployeeStatus.suspended,
      });
      await expect(
        service.update('emp-1', { status: 'terminated' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('should allow active→terminated when exitDate is provided', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await service.update('emp-1', {
        status: 'terminated',
        exitDate: '2025-06-01',
      });
      expect(prisma.employee.update).toHaveBeenCalled();
    });

    it('should allow active→resigned when exitDate is provided', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await service.update('emp-1', {
        status: 'resigned',
        exitDate: '2025-06-01',
      });
      expect(prisma.employee.update).toHaveBeenCalled();
    });

    it('should skip transition check when status is unchanged', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await service.update('emp-1', { status: 'active' });
      expect(prisma.employee.update).toHaveBeenCalled();
    });

    it('should throw on invalid transition from terminated', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue({
        ...mockEmployee,
        status: EmployeeStatus.terminated,
      });
      await expect(
        service.update('emp-1', { status: 'active' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw on invalid transition from resigned', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue({
        ...mockEmployee,
        status: EmployeeStatus.resigned,
      });
      await expect(
        service.update('emp-1', { status: 'inactive' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw when terminated without exitDate', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await expect(
        service.update('emp-1', { status: 'terminated' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw when resigned without exitDate', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await expect(
        service.update('emp-1', { status: 'resigned' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw when department is not found', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      (prisma.department.findFirst as jest.Mock).mockResolvedValue(null);
      await expect(
        service.update('emp-1', { departmentId: 'unknown-dept' }),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw when designation is not found', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      (prisma.designation.findFirst as jest.Mock).mockResolvedValue(null);
      await expect(
        service.update('emp-1', { designationId: 'unknown-desig' }),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw when access preset is not found', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      (prisma.accessPreset.findFirst as jest.Mock).mockResolvedValue(null);
      await expect(
        service.update('emp-1', { accessPresetId: 'unknown-preset' }),
      ).rejects.toThrow(NotFoundException);
    });

    it('should write employment history when status changes', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await service.update('emp-1', { status: 'inactive' });
      expect(historyRows()).toEqual(
        expect.arrayContaining([
            expect.objectContaining({
              field: 'status',
              oldValue: 'active',
              newValue: 'inactive',
              changedById: null,
            }),
        ]),
      );
    });

    it('should record actor as changedById on history rows', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await service.update('emp-1', { status: 'inactive' }, 'actor-42');
      expect(historyRows()).toEqual(
        expect.arrayContaining([
            expect.objectContaining({ changedById: 'actor-42' }),
        ]),
      );
    });

    it('should not write employment history when nothing relevant changes', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await service.update('emp-1', { bankName: 'Test Bank' });
      expect(historyRows()).toHaveLength(0);
    });

    it('should not write employment history on same-status update', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await service.update('emp-1', { status: 'active' });
      expect(historyRows()).toHaveLength(0);
    });

    it('should write department history with resolved names', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      (prisma.department.findFirst as jest.Mock).mockImplementation(
        async ({ where }: any) =>
          where?.id === 'dept-2'
            ? { id: 'dept-2', name: 'Support', slug: 'support' }
            : mockDepartment,
      );
      await service.update('emp-1', { departmentId: 'dept-2' });
      expect(historyRows()).toEqual(
        expect.arrayContaining([
            expect.objectContaining({
              field: 'department',
              oldValue: 'Engineering',
              newValue: 'Support',
            }),
        ]),
      );
    });

    it('should write designation history with resolved names', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      (prisma.designation.findFirst as jest.Mock).mockImplementation(
        async ({ where }: any) =>
          where?.id === 'desig-2'
            ? { id: 'desig-2', name: 'Lead', slug: 'lead', level: 2 }
            : mockDesignation,
      );
      await service.update('emp-1', { designationId: 'desig-2' });
      expect(historyRows()).toEqual(
        expect.arrayContaining([
            expect.objectContaining({
              field: 'designation',
              oldValue: 'Developer',
              newValue: 'Lead',
            }),
        ]),
      );
    });

    it('should write employment_type history with raw values', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await service.update('emp-1', { employmentType: 'contract' });
      expect(historyRows()).toEqual(
        expect.arrayContaining([
            expect.objectContaining({
              field: 'employment_type',
              oldValue: 'full_time',
              newValue: 'contract',
            }),
        ]),
      );
    });

    it('should write reporting_manager history as employeeId and name', async () => {
      (prisma.employee.findFirst as jest.Mock)
        .mockResolvedValueOnce(mockEmployee)
        .mockResolvedValueOnce({
          id: 'emp-9',
          employeeId: 'EMP-250624-0009',
          // Identity collapse: the manager name resolves from UserProfile
          // by this central id (see the userProfile.findMany table above).
          betterAuthUserId: 'ba-user-9',
        });
      await service.update('emp-1', { reportingToId: 'emp-9' });
      expect(historyRows()).toEqual(
        expect.arrayContaining([
            expect.objectContaining({
              field: 'reporting_manager',
              oldValue: null,
              newValue: 'EMP-250624-0009 · Jane Doe',
            }),
        ]),
      );
    });

    it('should throw BadRequest when reporting to themselves', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await expect(
        service.update('emp-1', { reportingToId: 'emp-1' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw NotFound when reporting manager does not exist', async () => {
      (prisma.employee.findFirst as jest.Mock)
        .mockResolvedValueOnce(mockEmployee)
        .mockResolvedValueOnce(null);
      await expect(
        service.update('emp-1', { reportingToId: 'ghost' }),
      ).rejects.toThrow(NotFoundException);
    });

    it('should persist reportingToId on update', async () => {
      (prisma.employee.findFirst as jest.Mock)
        .mockResolvedValueOnce(mockEmployee)
        .mockResolvedValueOnce({
          id: 'emp-9',
          employeeId: 'EMP-250624-0009',
          betterAuthUserId: 'ba-user-9',
        });
      await service.update('emp-1', { reportingToId: 'emp-9' }, 'actor-1');
      expect(prisma.employee.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ reportingToId: 'emp-9' }),
        }),
      );
    });
  });

  describe('remove', () => {
    beforeEach(() => {
      (prisma.employeeBankAccount.count as jest.Mock).mockResolvedValue(0);
    });

    it('should delete an employee and remove the membership (employee role → customer)', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      (centralAuth.getMemberRoleInternal as jest.Mock).mockResolvedValue(
        'employee',
      );
      const result = await service.remove('emp-1');
      expect(result).toMatchObject({
        id: mockEmployee.id,
        employeeId: mockEmployee.employeeId,
        betterAuthUserId: mockEmployee.betterAuthUserId,
      });
      expect(prisma.employee.delete).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'emp-1' } }),
      );
      expect(centralAuth.updateCentralUser).toHaveBeenCalledWith(
        'ba-user-test',
        { organizationId: 'tenant-1', orgRole: null },
      );
    });

    it('removes the membership on remove when the employee held the employee role', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      (centralAuth.getMemberRoleInternal as jest.Mock).mockResolvedValue(
        'employee',
      );
      await service.remove('emp-1');
      // Symmetric with create(): removing the employment ends staff status
      // at the membership layer (the tenant profile stores no role and the
      // tenant BA row is deleted).
      expect(centralAuth.updateCentralUser).toHaveBeenCalledWith(
        'ba-user-test',
        { organizationId: 'tenant-1', orgRole: null },
      );
    });

    it('keeps a non-employee staff role on remove (an admin keeps the membership)', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      (centralAuth.getMemberRoleInternal as jest.Mock).mockResolvedValue(
        'admin',
      );
      await service.remove('emp-1');
      expect(centralAuth.updateCentralUser).toHaveBeenCalledWith(
        'ba-user-test',
        { organizationId: 'tenant-1', orgRole: 'admin' },
      );
    });
  });

  describe('create — HR personal fields', () => {
    it('persists all personal fields as strings / dates', async () => {
      const dto = {
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
        dateOfBirth: '1990-04-12',
        gender: 'FEMALE' as const,
        nationality: 'Bangladeshi',
        nidNumber: '1234567890',
        presentAddress: 'Dhaka',
        permanentAddress: 'Sylhet',
        emergencyContactName: 'Jane Doe',
        emergencyContactPhone: '+8801711111111',
        emergencyContactRelation: 'Spouse',
        confirmationDate: '2025-04-01',
        exitReason: 'Hygiene violation',
        attendanceMethod: 'APP' as const,
      };
      await service.create(dto);
      expect(prisma.employee.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            dateOfBirth: expect.any(Date),
            gender: 'FEMALE',
            nationality: 'Bangladeshi',
            nidNumber: '1234567890',
            presentAddress: 'Dhaka',
            permanentAddress: 'Sylhet',
            emergencyContactName: 'Jane Doe',
            emergencyContactPhone: '+8801711111111',
            emergencyContactRelation: 'Spouse',
            confirmationDate: expect.any(Date),
            exitReason: 'Hygiene violation',
            attendanceMethod: 'APP',
          }),
        }),
      );
    });

    it('stores NID as a plain string', async () => {
      const dto = {
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
        nidNumber: '1122334455667',
      };
      await service.create(dto);
      const call = (prisma.employee.create as jest.Mock).mock.lastCall[0];
      expect(typeof call.data.nidNumber).toBe('string');
      expect(call.data.nidNumber).toBe('1122334455667');
    });
  });

  describe('attendanceMethod validation against AttendanceSettings', () => {
    let createSeq = 0;
    async function createWith(
      method: 'APP' | 'MACHINE' | 'NONE',
      mode: 'APP' | 'MACHINE' | 'BOTH',
    ) {
      (prisma.attendanceSettings.findFirst as jest.Mock).mockResolvedValue({
        id: 'global',
        mode,
      });
      await service.create({
        betterAuthUserId: `ba-user-att-${++createSeq}`,
        joiningDate: '2025-01-15',
        attendanceMethod: method,
      });
    }

    it('rejects MACHINE on create when system mode is APP', async () => {
      await expect(createWith('MACHINE', 'APP')).rejects.toThrow(
        BadRequestException,
      );
      await expect(createWith('MACHINE', 'APP')).rejects.toThrow(
        /MACHINE method requires system mode MACHINE or BOTH/,
      );
    });

    it('rejects APP on create when system mode is MACHINE', async () => {
      await expect(createWith('APP', 'MACHINE')).rejects.toThrow(
        BadRequestException,
      );
      await expect(createWith('APP', 'MACHINE')).rejects.toThrow(
        /APP method requires system mode APP or BOTH/,
      );
    });

    it('allows APP / NONE under mode APP on create', async () => {
      await createWith('APP', 'APP');
      await createWith('NONE', 'APP');
      expect(prisma.employee.create).toHaveBeenCalledTimes(2);
    });

    it('allows MACHINE / NONE under mode MACHINE on create', async () => {
      await createWith('MACHINE', 'MACHINE');
      await createWith('NONE', 'MACHINE');
      expect(prisma.employee.create).toHaveBeenCalledTimes(2);
    });

    it('allows all three methods under mode BOTH on create', async () => {
      await createWith('APP', 'BOTH');
      await createWith('MACHINE', 'BOTH');
      await createWith('NONE', 'BOTH');
      expect(prisma.employee.create).toHaveBeenCalledTimes(3);
    });

    it('skips validation on create when attendanceMethod is not sent', async () => {
      (prisma.attendanceSettings.findFirst as jest.Mock).mockResolvedValue({
        id: 'global',
        mode: 'APP',
      });
      await service.create({
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
      });
      expect(prisma.employee.create).toHaveBeenCalledTimes(1);
    });

    it('rejects MACHINE on update when system mode is APP', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      (prisma.attendanceSettings.findFirst as jest.Mock).mockResolvedValue({
        id: 'global',
        mode: 'APP',
      });
      await expect(
        service.update('emp-1', { attendanceMethod: 'MACHINE' }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.employee.update).not.toHaveBeenCalled();
    });

    it('accepts compatible method on update under mode APP', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      (prisma.attendanceSettings.findFirst as jest.Mock).mockResolvedValue({
        id: 'global',
        mode: 'APP',
      });
      await service.update('emp-1', { attendanceMethod: 'NONE' });
      expect(prisma.employee.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ attendanceMethod: 'NONE' }),
        }),
      );
    });

    it('persists personal fields via update', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await service.update('emp-1', {
        dateOfBirth: '1991-02-03',
        nationality: 'Indian',
        confirmationDate: '2025-05-01',
      });
      expect(prisma.employee.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            dateOfBirth: expect.any(Date),
            nationality: 'Indian',
            confirmationDate: expect.any(Date),
          }),
        }),
      );
    });

    it('finds the employee with bankAccounts included', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await service.findOne('emp-1');
      expect(prisma.employee.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'emp-1' } }),
      );
      expect(prisma.employeeBankAccount.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { employeeId: 'emp-1' } }),
      );
    });
  });

  describe('bank accounts', () => {
    const employeeExists = () =>
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue({
        id: 'emp-1',
      });

    it('lists bank accounts for an employee, primary first', async () => {
      employeeExists();
      await service.listBankAccounts('emp-1');
      expect(prisma.employeeBankAccount.findMany).toHaveBeenCalledWith({
        where: { employeeId: 'emp-1' },
        orderBy: [
          { isPrimary: 'desc' },
          { createdAt: 'asc' },
        ],
      });
    });

    it('throws 404 listing bank accounts for a missing employee', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(null);
      await expect(service.listBankAccounts('ghost')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('creates an account marked primary and unmarks the previous one', async () => {
      employeeExists();
      await service.createBankAccount('emp-1', {
        bankName: 'DBBL',
        accountName: 'John Doe',
        accountNumber: '0987654321',
        isPrimary: true,
      });
      expect(prisma.employeeBankAccount.updateMany).toHaveBeenCalledWith({
        where: { employeeId: 'emp-1', isPrimary: true },
        data: { isPrimary: false },
      });
      const createCall = (
        prisma.employeeBankAccount.create as jest.Mock
      ).mock.lastCall[0];
      expect(createCall.data).toMatchObject({
        bankName: 'DBBL',
        accountName: 'John Doe',
        accountNumber: '0987654321',
        isPrimary: true,
      });
    });

    it('auto-primaries the first account even without isPrimary', async () => {
      employeeExists();
      (prisma.employeeBankAccount.updateMany as jest.Mock).mockClear();
      (prisma.employeeBankAccount.create as jest.Mock).mockClear();
      (prisma.employeeBankAccount.count as jest.Mock).mockResolvedValue(0);
      await service.createBankAccount('emp-1', {
        bankName: 'DBBL',
        accountName: 'John Doe',
        accountNumber: '0987654321',
      });
      expect(prisma.employeeBankAccount.updateMany).not.toHaveBeenCalled();
      const createCall = (
        prisma.employeeBankAccount.create as jest.Mock
      ).mock.lastCall[0];
      expect(createCall.data.isPrimary).toBe(true);
    });

    it('does not force primary for a second account without isPrimary', async () => {
      employeeExists();
      (prisma.employeeBankAccount.count as jest.Mock).mockResolvedValue(2);
      await service.createBankAccount('emp-1', {
        bankName: 'EBL',
        accountName: 'John Doe',
        accountNumber: '1111111111',
      });
      const createCall = (
        prisma.employeeBankAccount.create as jest.Mock
      ).mock.lastCall[0];
      expect(createCall.data.isPrimary).toBe(false);
    });

    it('throws 404 creating an account for a missing employee', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(null);
      await expect(
        service.createBankAccount('ghost', {
          bankName: 'DBBL',
          accountName: 'X',
          accountNumber: '1',
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('updates an account and swaps primary off the sibling', async () => {
      await service.updateBankAccount('ba-1', { isPrimary: true });
      expect(prisma.employeeBankAccount.updateMany).toHaveBeenCalledWith({
        where: {
          employeeId: 'emp-1',
          isPrimary: true,
          id: { not: 'ba-1' },
        },
        data: { isPrimary: false },
      });
      const updateCall = (
        prisma.employeeBankAccount.update as jest.Mock
      ).mock.lastCall[0];
      expect(updateCall.where).toEqual({ id: 'ba-1' });
      expect(updateCall.data.isPrimary).toBe(true);
    });

    it('updates non-primary fields without touching primary status', async () => {
      await service.updateBankAccount('ba-1', {
        branchName: 'Gulshan',
        verificationStatus: 'VERIFIED',
      } as any);
      const updateCall = (
        prisma.employeeBankAccount.update as jest.Mock
      ).mock.lastCall[0];
      expect(updateCall.data).toMatchObject({
        branchName: 'Gulshan',
        verificationStatus: 'VERIFIED',
        isPrimary: false,
      });
    });

    it('throws 404 when the account to update is missing', async () => {
      (prisma.employeeBankAccount.findFirst as jest.Mock).mockResolvedValue(
        null,
      );
      await expect(
        service.updateBankAccount('ghost', { branchName: 'X' }),
      ).rejects.toThrow(NotFoundException);
    });

    it('sets the account as primary and unmarks the others', async () => {
      await service.setPrimaryBankAccount('ba-1');
      expect(prisma.employeeBankAccount.updateMany).toHaveBeenCalledWith({
        where: {
          employeeId: 'emp-1',
          isPrimary: true,
          id: { not: 'ba-1' },
        },
        data: { isPrimary: false },
      });
      const updateCall = (
        prisma.employeeBankAccount.update as jest.Mock
      ).mock.lastCall[0];
      expect(updateCall.where).toEqual({ id: 'ba-1' });
      expect(updateCall.data).toMatchObject({ isPrimary: true });
    });

    it('throws 404 when the account to promote is missing', async () => {
      (prisma.employeeBankAccount.findFirst as jest.Mock).mockResolvedValue(
        null,
      );
      await expect(
        service.setPrimaryBankAccount('ghost'),
      ).rejects.toThrow(NotFoundException);
    });

    it('deletes a bank account', async () => {
      await service.deleteBankAccount('ba-1');
      expect(prisma.employeeBankAccount.delete).toHaveBeenCalledWith({
        where: { id: 'ba-1' },
      });
    });

    it('throws 404 when the account to delete is missing', async () => {
      (prisma.employeeBankAccount.findFirst as jest.Mock).mockResolvedValue(
        null,
      );
      await expect(service.deleteBankAccount('ghost')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('findAll — search / filters / sort (G-06)', () => {
    function lastFindMany() {
      return (prisma.employee.findMany as jest.Mock).mock.lastCall[0];
    }

    it('searches name, email and employeeId ILIKE-insensitively', async () => {
      await service.findAll({ search: 'JoHn' });
      const call = lastFindMany();
      // Identity collapse: names/emails live on UserProfile — the search
      // resolves matching central ids first (staff-bounded), then filters
      // the scalar betterAuthUserId. The old query filtered through the
      // deleted betterAuthUser relation.
      expect(call.where.OR).toEqual([
        { employeeId: { contains: 'JoHn', mode: 'insensitive' } },
        { firstName: { contains: 'JoHn', mode: 'insensitive' } },
        { lastName: { contains: 'JoHn', mode: 'insensitive' } },
        { email: { contains: 'JoHn', mode: 'insensitive' } },
      ]);
    });

    it('applies department / designation / reportingTo / attendanceMethod filters', async () => {
      await service.findAll({
        departmentId: 'dept-1',
        designationId: 'desig-9',
        reportingToId: 'emp-9',
        attendanceMethod: 'APP',
      });
      const call = lastFindMany();
      expect(call.where).toMatchObject({
        departmentId: 'dept-1',
        designationId: 'desig-9',
        reportingToId: 'emp-9',
        attendanceMethod: 'APP',
      });
    });

    it('combines search with status and a filter', async () => {
      await service.findAll({ search: 'jane', status: 'active', departmentId: 'dept-1' });
      const call = lastFindMany();
      expect(call.where.status).toBe('active');
      expect(call.where.departmentId).toBe('dept-1');
      expect(call.where.OR).toBeDefined();
    });

    it('defaults to createdAt desc', async () => {
      await service.findAll({});
      expect(lastFindMany().orderBy).toEqual({ createdAt: 'desc' });
    });

    it('sorts by employeeId / joiningDate with the requested order', async () => {
      await service.findAll({ sortBy: 'employeeId', sortOrder: 'asc' });
      expect(lastFindMany().orderBy).toEqual({ employeeId: 'asc' });
      await service.findAll({ sortBy: 'joiningDate', sortOrder: 'desc' });
      expect(lastFindMany().orderBy).toEqual({ joiningDate: 'desc' });
    });

    it('sort-by-name falls back to createdAt (name lives on UserProfile, not the Employee row)', async () => {
      await service.findAll({ sortBy: 'name', sortOrder: 'asc' });
      expect(lastFindMany().orderBy).toEqual({ createdAt: 'asc' });
    });

    it('keeps pagination working with the new filters', async () => {
      await service.findAll({ page: 3, perPage: 50, search: 'x' });
      const call = lastFindMany();
      expect(call.skip).toBe(100);
      expect(call.take).toBe(50);
      expect(prisma.employee.count).toHaveBeenCalledWith(
        expect.objectContaining({ where: call.where }),
      );
    });
  });

  describe('create — nested salary structure + bank account (G-15)', () => {
    it('creates employee, salary structure and bank account atomically', async () => {
      const result = await service.create(
        {
          betterAuthUserId: 'ba-user-test',
          joiningDate: '2025-01-15',
          salaryStructure: {
            basicSalary: 50000,
            houseAllowance: 5000,
            medicalAllowance: 2000,
            transportAllowance: 1000,
            taxDeduction: 3000,
          },
          bankAccount: {
            bankName: 'DBBL',
            accountNumber: '9876543210',
            accountType: 'SAVINGS',
          },
        },
        'actor-42',
      );

      // net = (50000 + 5000 + 2000 + 1000) - 3000 = 55000
      expect(prisma.salaryStructure.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            basicSalary: 50000,
            totalEarnings: 58000,
            totalDeductions: 3000,
            netSalary: 55000,
            isActive: true,
            createdById: 'actor-42',
            effectiveFrom: expect.any(Date),
          }),
        }),
      );
      // mirror salary onto the employee
      expect(prisma.employee.update).toHaveBeenCalledWith({
        where: { id: 'emp-1' },
        data: { salary: 55000 },
      });
      // first account is primary + actor recorded
      const bankCall = (prisma.employeeBankAccount.create as jest.Mock)
        .mock.lastCall[0];
      expect(bankCall.data).toMatchObject({
        bankName: 'DBBL',
        accountNumber: '9876543210',
        isPrimary: true,
        createdById: 'actor-42',
      });
      // returned employee carries bank + structures
      expect(result.bankAccounts).toEqual([
        expect.objectContaining(mockBankAccount),
      ]);
      expect(result.salaryStructures).toHaveLength(1);
      expect(result.salaryStructures[0]).toMatchObject({
        employeeId: 'emp-1',
        basicSalary: new Prisma.Decimal('50000'),
        totalEarnings: new Prisma.Decimal('58000'),
        totalDeductions: new Prisma.Decimal('3000'),
        netSalary: new Prisma.Decimal('55000'),
        isActive: true,
      });
      expect(result.salaryStructures[0].id).toBeDefined();
      expect(result.salaryStructures[0].effectiveFrom).toBeDefined();
    });

    it('creates without nested fields when none are sent', async () => {
      const result = await service.create({
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
      });
      expect(prisma.salaryStructure.create).not.toHaveBeenCalled();
      expect(prisma.employeeBankAccount.create).not.toHaveBeenCalled();
      expect(result.bankAccounts).toEqual([]);
      expect(result.salaryStructures).toEqual([]);
    });

    it('never persists the legacy flat salary/bank fields on the employee row', async () => {
      await service.create({
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
        salaryStructure: { basicSalary: 1000 },
        bankAccount: { bankName: 'DBBL', accountNumber: '1' },
      });
      const createCall = (prisma.employee.create as jest.Mock).mock.lastCall[0];
      expect(createCall.data.salary).toBeUndefined();
      expect(createCall.data.bankAccountNo).toBeUndefined();
      expect(createCall.data.bankName).toBeUndefined();
      expect(createCall.data.salaryStructure).toBeUndefined();
      expect(createCall.data.bankAccount).toBeUndefined();
    });

    it('defaults effectiveFrom to the joining day (not the registration instant)', async () => {
      await service.create({
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
        salaryStructure: { basicSalary: 1000 },
      });
      const structureCall = (prisma.salaryStructure.create as jest.Mock)
        .mock.lastCall[0];
      expect(structureCall.data.effectiveFrom).toBeInstanceOf(Date);
      // Part 2: the structure must be effective from the joining DATE so the
      // joining period's payslip generation finds it without a re-save.
      expect(structureCall.data.effectiveFrom.toISOString()).toBe(
        '2025-01-15T00:00:00.000Z',
      );
    });

    it('normalizes a mid-day effectiveFrom instant to its calendar day', async () => {
      await service.create({
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
        salaryStructure: {
          basicSalary: 1000,
          effectiveFrom: '2025-01-15T11:23:45.000Z',
        },
      });
      const structureCall = (prisma.salaryStructure.create as jest.Mock)
        .mock.lastCall[0];
      expect(structureCall.data.effectiveFrom.toISOString()).toBe(
        '2025-01-15T00:00:00.000Z',
      );
    });

    it('still rejects an unknown department with nested payloads', async () => {
      jest.spyOn(prisma.department, 'findFirst').mockResolvedValue(null);
      await expect(
        service.create({
          betterAuthUserId: 'ba-user-test',
          joiningDate: '2025-01-15',
          departmentId: 'unknown',
          salaryStructure: { basicSalary: 1000 },
        }),
      ).rejects.toThrow(NotFoundException);
      expect(prisma.salaryStructure.create).not.toHaveBeenCalled();
    });

    it('defaults accountName to the BA user name when not sent', async () => {
      await service.create({
        betterAuthUserId: 'ba-user-test',
        joiningDate: '2025-01-15',
        bankAccount: { bankName: 'EBL', accountNumber: '555' },
      });
      const bankCall = (prisma.employeeBankAccount.create as jest.Mock)
        .mock.lastCall[0];
      expect(bankCall.data.accountName).toBe('John Doe');
    });
  });

  describe('update — rehire + on_leave transitions (G-08)', () => {
    const terminalEmployee = {
      ...mockEmployee,
      status: EmployeeStatus.terminated,
      exitDate: new Date('2025-06-01'),
      exitReason: 'RIF',
    };

    it('rehires a terminated employee when joiningDate is provided', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(
        terminalEmployee,
      );
      await service.update(
        'emp-1',
        { status: 'active', joiningDate: '2026-08-01' },
        'actor-1',
      );
      expect(prisma.employee.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'active',
            joiningDate: expect.any(Date),
            exitDate: null,
            exitReason: null,
          }),
        }),
      );
    });

    it('writes rehire history: status terminated→active + employment window', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(
        terminalEmployee,
      );
      await service.update(
        'emp-1',
        { status: 'active', joiningDate: '2026-08-01' },
        'actor-1',
      );
      const rows = historyRows();
      const status = rows.find((r) => r.field === 'status');
      expect(status).toMatchObject({
        oldValue: 'terminated',
        newValue: 'active',
        changedById: 'actor-1',
      });
      const employment = rows.find((r) => r.field === 'employmentInformation');
      expect(employment).toBeDefined();
      const parsed = JSON.parse(employment.newValue as string);
      expect(parsed).toMatchObject({ rehire: true });
      expect(parsed.joiningDate).toBe('2026-08-01');
    });

    it('requires joiningDate to rehire from terminated', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(
        terminalEmployee,
      );
      await expect(
        service.update('emp-1', { status: 'active' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('requires joiningDate to rehire from resigned', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue({
        ...mockEmployee,
        status: EmployeeStatus.resigned,
        exitDate: new Date('2025-01-01'),
      });
      await expect(
        service.update('emp-1', { status: 'active' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('allows rehire from resigned with joiningDate', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue({
        ...mockEmployee,
        status: EmployeeStatus.resigned,
        exitDate: new Date('2025-01-01'),
      });
      await service.update(
        'emp-1',
        { status: 'active', joiningDate: '2026-09-01' },
        'actor-2',
      );
      expect(prisma.employee.update).toHaveBeenCalled();
    });

    it('allows on_leave → terminated with exitDate', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue({
        ...mockEmployee,
        status: EmployeeStatus.on_leave,
      });
      await service.update('emp-1', {
        status: 'terminated',
        exitDate: '2026-01-01',
      });
      expect(prisma.employee.update).toHaveBeenCalled();
    });

    it('allows on_leave → resigned with exitDate', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue({
        ...mockEmployee,
        status: EmployeeStatus.on_leave,
      });
      await service.update('emp-1', {
        status: 'resigned',
        exitDate: '2026-01-01',
      });
      expect(prisma.employee.update).toHaveBeenCalled();
    });

    it('still rejects on_leave → terminated without exitDate', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue({
        ...mockEmployee,
        status: EmployeeStatus.on_leave,
      });
      await expect(
        service.update('emp-1', { status: 'terminated' }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('remove — financial/history guard (G-07)', () => {
    beforeEach(() => {
      (prisma.employeeBankAccount.count as jest.Mock).mockResolvedValue(0);
    });

    it('deletes a clean employee (no records)', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      const result = await service.remove('emp-1');
      expect(result).toMatchObject({
        id: mockEmployee.id,
        employeeId: mockEmployee.employeeId,
        betterAuthUserId: mockEmployee.betterAuthUserId,
      });
      expect(prisma.employee.delete).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'emp-1' } }),
      );
    });

    it.each([
      ['payslip', 'payslip'],
      ['salaryStructure', 'salaryStructure'],
      ['employeeEarning', 'employeeEarning'],
      ['employeeDeduction', 'employeeDeduction'],
      ['commissionRule', 'commissionRule'],
      ['commissionEarning', 'commissionEarning'],
      ['leaveRequest', 'leaveRequest'],
      ['attendanceDay', 'attendanceDay'],
      ['bankAccount', 'employeeBankAccount'],
      ['employmentHistory', 'employmentHistory'],
      ['weeklyOff', 'weeklyOff'],
    ])(
      'refuses to delete when a %s exists',
      async       (_label, model) => {
        (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
        ((prisma as any)[model].count as jest.Mock).mockResolvedValue(1);
        await expect(service.remove('emp-1')).rejects.toThrow(ConflictException);
        await expect(service.remove('emp-1')).rejects.toThrow(
          /archive instead of deleting/,
        );
        expect(prisma.employee.delete).not.toHaveBeenCalled();
        // The guard refuses before the membership move, so central is
        // never touched on a refused delete.
        expect(centralAuth.updateCentralUser).not.toHaveBeenCalled();
      },
    );

    it('surfaces a FK violation as the archive 409', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      (prisma.employee.delete as jest.Mock).mockRejectedValue({
        code: 'P2003',
      });
      await expect(service.remove('emp-1')).rejects.toThrow(ConflictException);
      await expect(service.remove('emp-1')).rejects.toThrow(
        /archive instead of deleting/,
      );
    });
  });

  describe('updateBankAccount — verification workflow (G-16)', () => {
    it('records verificationStatus, verificationNote and the actor', async () => {
      await service.updateBankAccount(
        'ba-1',
        {
          verificationStatus: 'VERIFIED',
          verificationNote: 'Passport + bank statement verified',
        } as any,
        'actor-9',
      );
      const updateCall = (prisma.employeeBankAccount.update as jest.Mock)
        .mock.lastCall[0];
      expect(updateCall.data).toMatchObject({
        verificationStatus: 'VERIFIED',
        verificationNote: 'Passport + bank statement verified',
        updatedById: 'actor-9',
      });
    });

    it('leaves isPrimary untouched when only verifying', async () => {
      await service.updateBankAccount(
        'ba-1',
        { verificationStatus: 'VERIFIED' } as any,
      );
      const updateCall = (prisma.employeeBankAccount.update as jest.Mock)
        .mock.lastCall[0];
      expect(updateCall.data.isPrimary).toBe(false);
    });
  });

  describe('update — personal/employment audit rows (G-19)', () => {
    it('writes a personalInformation row with changed-field JSON', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await service.update(
        'emp-1',
        { dateOfBirth: '1990-04-12', nationality: 'Bangladeshi' },
        'actor-1',
      );
      const rows = historyRows();
      const row = rows.find((r) => r.field === 'personalInformation');
      expect(row).toBeDefined();
      expect(row.changedById).toBe('actor-1');
      expect(parseHistoryValue(row.oldValue)).toEqual({
        dateOfBirth: null,
        nationality: null,
      });
      expect(parseHistoryValue(row.newValue)).toEqual({
        dateOfBirth: '1990-04-12',
        nationality: 'Bangladeshi',
      });
    });

    it('writes an employmentInformation row when exitDate is cleared', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue({
        ...mockEmployee,
        exitDate: new Date('2025-06-01'),
      });
      await service.update('emp-1', { exitDate: null } as any, 'actor-3');
      const rows = historyRows();
      const row = rows.find((r) => r.field === 'employmentInformation');
      expect(row).toBeDefined();
      expect(parseHistoryValue(row.oldValue)).toEqual({ exitDate: '2025-06-01' });
      expect(parseHistoryValue(row.newValue)).toEqual({ exitDate: null });
    });

    it('does not write personal rows when nothing personal changed', async () => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue(mockEmployee);
      await service.update('emp-1', { departmentId: 'dept-2' } as any);
      const rows = (
        prisma.employmentHistory.createMany as jest.Mock
      ).mock.lastCall ?? null;
      if (rows) {
        const data = rows[0].data as any[];
        expect(data.some((r) => r.field === 'personalInformation')).toBe(false);
        expect(data.some((r) => r.field === 'employmentInformation')).toBe(
          false,
        );
      }
    });
  });

  describe('bank accounts — audit rows (G-19)', () => {
    beforeEach(() => {
      (prisma.employee.findFirst as jest.Mock).mockResolvedValue({
        id: 'emp-1',
      });
    });

    it('writes a bankAccount row on create', async () => {
      await service.createBankAccount(
        'emp-1',
        {
          bankName: 'DBBL',
          accountName: 'John Doe',
          accountNumber: '0987654321',
          isPrimary: true,
        },
        'actor-5',
      );
      const rows = historyRows();
      const row = rows.find((r) => r.field === 'bankAccount');
      expect(row).toBeDefined();
      expect(row.changedById).toBe('actor-5');
      expect(row.oldValue).toBeNull();
      expect(parseHistoryValue(row.newValue)).toMatchObject({
        bankName: 'DBBL',
        accountNumber: '0987654321',
        isPrimary: true,
      });
    });

    it('writes a bankAccount row on update with old → new JSON', async () => {
      await service.updateBankAccount(
        'ba-1',
        { branchName: 'Gulshan', verificationStatus: 'VERIFIED' } as any,
        'actor-6',
      );
      const rows = historyRows();
      const row = rows.find((r) => r.field === 'bankAccount');
      expect(row).toBeDefined();
      expect(parseHistoryValue(row.oldValue)).toMatchObject({ accountNumber: '1234567890' });
      expect(parseHistoryValue(row.newValue)).toMatchObject({
        branchName: 'Gulshan',
        verificationStatus: 'VERIFIED',
      });
    });

    it('writes a bankAccount row on delete with the removed account', async () => {
      await service.deleteBankAccount('ba-1', 'actor-7');
      const rows = historyRows();
      const row = rows.find((r) => r.field === 'bankAccount');
      expect(row).toBeDefined();
      expect(parseHistoryValue(row.oldValue)).toMatchObject({ accountNumber: '1234567890' });
      expect(row.newValue).toBeNull();
    });
  });

  describe('findAll — no results shape', () => {
    it('returns empty arrays for a nonexistent search', async () => {
      (prisma.employee.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.employee.count as jest.Mock).mockResolvedValue(0);
      const result = await service.findAll({ search: 'zzzz' });
      expect(result.data).toEqual([]);
      expect(result.meta.total).toBe(0);
    });
  });
});
