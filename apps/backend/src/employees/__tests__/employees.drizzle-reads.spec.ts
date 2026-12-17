import {
  ForbiddenException,
  Global,
  Module,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { PrismaService } from '../../prisma/prisma.service';
import { CentralAuthClient } from '../../auth/central-auth.client';
import { EmployeesModule } from '../employees.module';
import {
  employee,
  employeeBankAccount,
  salaryStructure,
} from '../../database/schema/employee';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { EmployeesService } from '../employees.service';
import {
  mapEmployeeListRow,
  mapSalaryStructureRow,
  toPrismaDecimal,
} from '../employees-drizzle.repository';

/**
 * Dual-path read tests (designations pattern). Selection goes
 * through the closure-flag system only ('employees.reads'); these
 * tests build a real ClosureFlagsService from env objects so the
 * matrix below is the production selection logic, not a stub of it.
 *
 * 'employees.reads' is registered in the shipped registry (with env
 * companions); enabled-path tests pass an injected registry
 * containing the key, while the default-off tests use the real
 * shipped registry and prove fail-to-Prisma. Fakes only for
 * Prisma/DatabaseService/central-auth: these prove flag selection,
 * SQL/parameter shape and row mapping logic — they are NOT
 * golden/equivalence proof against a real DB (DEC-22), which must
 * pass on staging before the flag is turned on anywhere. That
 * includes Decimal salary/salary-structure wire equivalence: the
 * Decimal tests below prove the string -> Prisma.Decimal mapping
 * and its JSON form locally, not pg/Prisma behaviour on a live
 * column. Money handling is prep-only until then.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const rawRow: Record<string, unknown> = {
  tenantId: TENANT_ID,
  id: 'emp-1',
  betterAuthUserId: 'ba-user-1',
  employeeId: 'EMP-001',
  departmentId: 'dept-1',
  designationId: 'desig-1',
  accessPresetId: 'preset-1',
  reportingToId: 'emp-9',
  employmentType: 'full_time',
  status: 'active',
  joiningDate: new Date('2025-01-15T00:00:00.000Z'),
  exitDate: null,
  // DECIMAL(10,2) wire value: scale-preserving string from pg.
  salary: '50000.00',
  bankAccountNo: null,
  bankName: null,
  profilePictureUrl: null,
  notes: null,
  dateOfBirth: null,
  gender: 'MALE',
  nationality: null,
  nidNumber: null,
  presentAddress: null,
  permanentAddress: null,
  emergencyContactName: null,
  emergencyContactPhone: null,
  emergencyContactRelation: null,
  confirmationDate: null,
  exitReason: null,
  attendanceMethod: 'APP',
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
  department__id: 'dept-1',
  department__name: 'Operations',
  department__slug: 'operations',
  designation__id: 'desig-1',
  designation__name: 'Manager',
  designation__slug: 'manager',
  designation__level: 2,
  accessPreset__id: 'preset-1',
  accessPreset__name: 'Staff',
  accessPreset__permissions: ['view_hr'],
  reportingTo__id: 'emp-9',
  reportingTo__employeeId: 'EMP-009',
  reportingTo__betterAuthUserId: 'ba-user-9',
};

const rawBankRow: Record<string, unknown> = {
  tenantId: TENANT_ID,
  id: 'bank-1',
  employeeId: 'emp-1',
  bankName: 'BRAC Bank',
  branchName: null,
  accountName: 'John Doe',
  accountNumber: '123456',
  accountType: 'SAVINGS',
  routingNumber: null,
  isPrimary: true,
  verificationStatus: 'PENDING',
  notes: null,
  verificationNote: null,
  createdById: null,
  updatedById: null,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-01T10:00:00.000Z'),
};

const rawSalaryRow: Record<string, unknown> = {
  tenantId: TENANT_ID,
  id: 'sal-1',
  employeeId: 'emp-1',
  basicSalary: '40000.00',
  houseAllowance: '5000.50',
  medicalAllowance: '0.00',
  transportAllowance: '0.00',
  otherAllowance: '0.00',
  taxDeduction: '1000.00',
  insuranceDeduction: '0.00',
  otherDeduction: '0.00',
  totalEarnings: '45000.50',
  totalDeductions: '1000.00',
  netSalary: '44000.50',
  effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
  effectiveTo: null,
  isActive: true,
  createdById: null,
  updatedById: null,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-01T10:00:00.000Z'),
};

function makePrisma() {
  return {
    employee: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-row' }]),
      findFirst: jest.fn().mockResolvedValue({
        id: 'prisma-row',
        betterAuthUserId: 'ba-user-1',
      }),
      count: jest.fn().mockResolvedValue(1),
    },
    userProfile: {
      findMany: jest.fn().mockResolvedValue([
        {
          betterAuthUserId: 'ba-user-1',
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
      ]),
    },
    userPermissionOverride: {
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
}

function makeCentralAuth() {
  return {
    listOrganizationMembersInternal: jest.fn().mockResolvedValue([]),
    resolveTenantIdForOrg: jest.fn(() => TENANT_ID),
  };
}

/**
 * Fake DatabaseService: records withTenant args, dispatches canned
 * rows by SQL target (main / count / bank / salary).
 */
function makeDatabase(
  rows: Record<string, unknown>[] = [rawRow],
  total = '1',
) {
  const query = jest.fn(async (text: string, _params?: unknown[]) => {
    if (text.includes('FROM "user_permission_overrides"')) return [];
    if (text.includes('FROM "User"'))
      return [
        { betterAuthUserId: 'ba-user-1', firstName: 'John', lastName: 'Doe', email: 'john@example.com' },
        { betterAuthUserId: 'ba-user-9', firstName: 'Jane', lastName: 'Doe', email: 'jane@example.com' },
      ];
    if (text.includes('FROM "EmployeeBankAccount"')) return [rawBankRow];
    if (text.includes('FROM "SalaryStructure"')) return [rawSalaryRow];
    if (text.includes('count(*)')) return [{ total }];
    return rows;
  });
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

/** Injected registry containing the key (also in the shipped registry). */
const REGISTERED = {
  'employees.reads': {
    owner: 'drizzle-migration',
    description:
      'Employees module read slice served by Drizzle instead of Prisma.',
    expiry: 'Remove with the employees Prisma read path at L3.',
  },
};

function makeFlags(env: Record<string, string>): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}

/** Master on + closure enabled via the DRIZZLE_CLOSURES list. */
function listEnabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'employees.reads',
  });
}

function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
) {
  return new EmployeesService(
    prisma as never,
    makeCentralAuth() as never,
    database as never,
    flags,
  );
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('employee schema matches the live tables', () => {
  it('Employee table and column names are exact (baseline migration)', () => {
    const config = getTableConfig(employee);
    expect(config.name).toBe('Employee');
    expect(config.columns.map((c) => c.name)).toEqual([
      'tenant_id',
      'id',
      'betterAuthUserId',
      'employeeId',
      'departmentId',
      'designationId',
      'accessPresetId',
      'reportingToId',
      'employmentType',
      'status',
      'joiningDate',
      'exitDate',
      'salary',
      'bankAccountNo',
      'bankName',
      'profilePictureUrl',
      'notes',
      'dateOfBirth',
      'gender',
      'nationality',
      'nidNumber',
      'presentAddress',
      'permanentAddress',
      'emergencyContactName',
      'emergencyContactPhone',
      'emergencyContactRelation',
      'confirmationDate',
      'exitReason',
      'attendanceMethod',
      'createdAt',
      'updatedAt',
    ]);
  });

  it('nested include tables are exact', () => {
    expect(getTableConfig(employeeBankAccount).name).toBe(
      'EmployeeBankAccount',
    );
    expect(
      getTableConfig(employeeBankAccount).columns.map((c) => c.name),
    ).toEqual([
      'tenant_id',
      'id',
      'employeeId',
      'bankName',
      'branchName',
      'accountName',
      'accountNumber',
      'accountType',
      'routingNumber',
      'isPrimary',
      'verificationStatus',
      'notes',
      'verificationNote',
      'createdById',
      'updatedById',
      'createdAt',
      'updatedAt',
    ]);
    expect(getTableConfig(salaryStructure).name).toBe('SalaryStructure');
    expect(getTableConfig(salaryStructure).columns.map((c) => c.name)).toEqual(
      [
        'tenant_id',
        'id',
        'employeeId',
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
        'effectiveFrom',
        'effectiveTo',
        'isActive',
        'createdById',
        'updatedById',
        'createdAt',
        'updatedAt',
      ],
    );
  });
});

describe('Decimal mapping (prep-only, golden proof owed)', () => {
  it('salary string becomes the identical Prisma.Decimal, JSON scale-normalised', () => {
    const mapped = mapEmployeeListRow({ ...rawRow });
    expect(mapped.salary).toBeInstanceOf(Prisma.Decimal);
    expect(mapped.salary?.equals(new Prisma.Decimal('50000.00'))).toBe(true);
    // The API-visible form: Prisma serialises Decimal without the
    // stored scale — a raw pg string would have leaked "50000.00".
    expect(JSON.stringify({ salary: mapped.salary })).toBe(
      '{"salary":"50000"}',
    );
    expect(JSON.stringify({ salary: mapped.salary })).toBe(
      JSON.stringify({ salary: new Prisma.Decimal('50000.00') }),
    );
  });

  it('null salary stays null; fractional and max DECIMAL(10,2) stay exact', () => {
    expect(mapEmployeeListRow({ ...rawRow, salary: null }).salary).toBeNull();
    expect(toPrismaDecimal('1234.50').toString()).toBe('1234.5');
    expect(JSON.stringify({ v: toPrismaDecimal('99999999.99') })).toBe(
      '{"v":"99999999.99"}',
    );
    expect(toPrismaDecimal('0.00').toString()).toBe('0');
  });

  it('a numeric (float) wire value throws instead of mapping money through it', () => {
    expect(() => toPrismaDecimal(50000)).toThrow(/DECIMAL wire value/);
    expect(() => mapEmployeeListRow({ ...rawRow, salary: 50000 })).toThrow(
      /DECIMAL wire value/,
    );
  });

  it('every salary-structure amount is a Prisma.Decimal with Prisma JSON', () => {
    const mapped = mapSalaryStructureRow({ ...rawSalaryRow });
    for (const key of [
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
    ] as const) {
      expect(mapped[key]).toBeInstanceOf(Prisma.Decimal);
    }
    expect(JSON.stringify(mapped)).toContain('"basicSalary":"40000"');
    expect(JSON.stringify(mapped)).toContain('"houseAllowance":"5000.5"');
    expect(JSON.stringify(mapped)).toContain('"medicalAllowance":"0"');
    expect(JSON.stringify(mapped)).toContain('"netSalary":"44000.5"');
  });
});

describe('mapEmployeeListRow', () => {
  it('returns the Prisma shape: key order, nested includes, Date objects', () => {
    const mapped = mapEmployeeListRow({ ...rawRow });
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'betterAuthUserId',
      'employeeId',
      'departmentId',
      'designationId',
      'accessPresetId',
      'reportingToId',
      'employmentType',
      'status',
      'joiningDate',
      'exitDate',
      'salary',
      'bankAccountNo',
      'bankName',
      'profilePictureUrl',
      'notes',
      'dateOfBirth',
      'gender',
      'nationality',
      'nidNumber',
      'presentAddress',
      'permanentAddress',
      'emergencyContactName',
      'emergencyContactPhone',
      'emergencyContactRelation',
      'confirmationDate',
      'exitReason',
      'attendanceMethod',
      'createdAt',
      'updatedAt',
      'department',
      'designation',
      'accessPreset',
      'reportingTo',
    ]);
    expect(mapped.department).toEqual({
      id: 'dept-1',
      name: 'Operations',
      slug: 'operations',
    });
    expect(mapped.designation).toEqual({
      id: 'desig-1',
      name: 'Manager',
      slug: 'manager',
      level: 2,
    });
    expect(mapped.accessPreset).toEqual({
      id: 'preset-1',
      name: 'Staff',
      permissions: ['view_hr'],
    });
    expect(mapped.reportingTo).toEqual({
      id: 'emp-9',
      employeeId: 'EMP-009',
      betterAuthUserId: 'ba-user-9',
    });
    expect(mapped.joiningDate).toBeInstanceOf(Date);
    expect(mapped.exitDate).toBeNull();
  });

  it('null FK includes map to null, not hollow objects', () => {
    const mapped = mapEmployeeListRow({
      ...rawRow,
      department__id: null,
      department__name: null,
      department__slug: null,
      designation__id: null,
      accessPreset__id: null,
      reportingTo__id: null,
    });
    expect(mapped.department).toBeNull();
    expect(mapped.designation).toBeNull();
    expect(mapped.accessPreset).toBeNull();
    expect(mapped.reportingTo).toBeNull();
  });
});

describe('EmployeesService closure-flag read selection', () => {
  it('registered key (real shipped registry), default off: fails to Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const flags = new ClosureFlagsService({
      env: {} as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: () => {},
    });
    const service = makeService(prisma, database, flags);
    const list = await inTenant(() => service.findAll());
    expect(list.meta).toEqual({
      total: 1,
      page: 1,
      perPage: 20,
      totalPages: 1,
    });
    await expect(inTenant(() => service.findOne('emp-1'))).resolves.toMatchObject(
      { id: 'prisma-row' },
    );
    expect(prisma.employee.findMany).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('default off / flags unwired / master off: Prisma, database untouched', async () => {
    for (const flags of [
      makeFlags({}),
      undefined,
      makeFlags({ DRIZZLE_CLOSURES: 'employees.reads' }),
      makeFlags({ DRIZZLE_CLOSURE_EMPLOYEES_READS: 'true' }),
    ]) {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase();
      const service = makeService(prisma, database, flags);
      await expect(inTenant(() => service.findOne('emp-1'))).resolves.toMatchObject(
        { id: 'prisma-row' },
      );
      expect(withTenant).not.toHaveBeenCalled();
    }
  });

  it('list enable: findAll runs tenant-scoped pure SQL, shape + meta unchanged', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([rawRow], '41');
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() =>
      service.findAll({ page: 2, perPage: 20 }),
    );

    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "Employee" e');
    expect(sql).toContain('e.tenant_id AS "tenantId"');
    expect(sql).toContain('e.salary::text AS salary');
    expect(sql).toContain(`(e."createdAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain('LEFT JOIN "Department" d');
    expect(sql).toContain('LEFT JOIN "AccessPreset" a');
    expect(sql).toContain('WHERE e.tenant_id = $1');
    expect(sql).toContain('ORDER BY e."createdAt" DESC, e.id ASC');
    expect(sql).toContain('LIMIT $2 OFFSET $3');
    expect(params).toEqual([TENANT_ID, 20, 20]);

    const [countSql, countParams] = query.mock.calls[1];
    expect(countSql).toContain('count(*)::text');
    expect(countParams).toEqual([TENANT_ID]);

    expect(result.meta).toEqual({
      total: 41,
      page: 2,
      perPage: 20,
      totalPages: 3,
    });
    expect(result.data).toHaveLength(1);
    expect(result.data[0].salary).toBeInstanceOf(Prisma.Decimal);
    expect(JSON.stringify(result.data[0])).toContain('"salary":"50000"');
    // Identity assembly is unchanged on the Drizzle path.
    expect(result.data[0].betterAuthUser).toEqual({
      id: 'ba-user-1',
      name: 'John Doe',
      email: 'john@example.com',
      role: 'employee',
      override_permissions: [],
      denied_permissions: [],
    });
    expect(result.data[0].reportingTo.betterAuthUser).toEqual({
      name: 'Jane Doe',
    });
    expect(prisma.employee.findMany).not.toHaveBeenCalled();
    expect(prisma.employee.count).not.toHaveBeenCalled();
  });

  it('enabled: filters, search and sort are parameterized exactly', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([rawRow], '1');
    const service = makeService(prisma, database, listEnabledFlags());

    await inTenant(() =>
      service.findAll({
        status: 'active',
        departmentId: 'dept-1',
        designationId: 'desig-1',
        reportingToId: 'emp-9',
        attendanceMethod: 'APP',
        search: 'Jo%hn',
        sortBy: 'employeeId',
        sortOrder: 'asc',
      }),
    );

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('e.status = $2::"EmployeeStatus"');
    expect(sql).toContain('e."departmentId" = $3');
    expect(sql).toContain('e."designationId" = $4');
    expect(sql).toContain('e."reportingToId" = $5');
    expect(sql).toContain('e."attendanceMethod" = $6::"AttendanceMethod"');
    // Literal substring search (no LIKE wildcards), profile match
    // bounded to this tenant's employees, as on the Prisma path.
    expect(sql).toContain('strpos(lower(e."employeeId"), lower($7)) > 0');
    expect(sql).toContain('FROM "User" up');
    expect(sql).toContain('up.tenant_id = $1');
    expect(sql).toContain('strpos(lower(up."firstName"), lower($7)) > 0');
    expect(sql).toContain('ORDER BY e."employeeId" ASC, e.id ASC');
    expect(sql).not.toContain('Jo%hn');
    expect(params).toEqual([
      TENANT_ID,
      'active',
      'dept-1',
      'desig-1',
      'emp-9',
      'APP',
      'Jo%hn',
      20,
      0,
    ]);
    // Count carries the same predicate, without LIMIT/OFFSET params.
    expect(query.mock.calls[1][1]).toEqual(params.slice(0, 7));
  });

  it('enabled: perPage clamp and name-sort fallback match the Prisma path', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([], '0');
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() =>
      service.findAll({ perPage: 500, sortBy: 'name', sortOrder: 'asc' }),
    );
    expect(result.meta).toEqual({
      total: 0,
      page: 1,
      perPage: 100,
      totalPages: 0,
    });
    expect(query.mock.calls[0][0]).toContain(
      'ORDER BY e."createdAt" ASC, e.id ASC',
    );
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, 100, 0]);
  });

  it('override true (no list entry): findOne returns detail includes, Prisma row read untouched', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([rawRow]);
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURE_EMPLOYEES_READS: 'true',
      }),
    );

    const result = await inTenant(() => service.findOne('emp-1'));

    expect(query).toHaveBeenCalledTimes(5); // +identityParts (packet14)
    expect(query.mock.calls[0][0]).toContain(
      'WHERE e.tenant_id = $1 AND e.id = $2 LIMIT 1',
    );
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, 'emp-1']);
    expect(query.mock.calls[1][0]).toContain('FROM "EmployeeBankAccount"');
    expect(query.mock.calls[1][0]).toContain(
      'ORDER BY "isPrimary" DESC, "createdAt" ASC, id ASC',
    );
    expect(query.mock.calls[2][0]).toContain('FROM "SalaryStructure"');
    expect(query.mock.calls[2][0]).toContain('"netSalary"::text');
    expect(query.mock.calls[2][0]).toContain(
      'ORDER BY "effectiveFrom" DESC, "createdAt" DESC, id ASC',
    );

    expect(result.id).toBe('emp-1');
    expect(result.bankAccounts).toHaveLength(1);
    expect(result.bankAccounts[0].accountNumber).toBe('123456');
    expect(result.salaryStructures).toHaveLength(1);
    expect(result.salaryStructures[0].netSalary).toBeInstanceOf(
      Prisma.Decimal,
    );
    expect(JSON.stringify(result)).toContain('"salary":"50000"');
    expect(JSON.stringify(result)).toContain('"netSalary":"44000.5"');
    expect(result.betterAuthUser.name).toBe('John Doe');
    expect(prisma.employee.findFirst).not.toHaveBeenCalled();
  });

  it('override false beats list entry: Prisma path (rollback lever)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'employees.reads',
        DRIZZLE_CLOSURE_EMPLOYEES_READS: 'false',
      }),
    );
    await expect(inTenant(() => service.findOne('emp-1'))).resolves.toMatchObject(
      { id: 'prisma-row' },
    );
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort match reads via Drizzle; mismatch / no tenant stays on Prisma', async () => {
    const cohort = (tenants: string) =>
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'employees.reads',
        DRIZZLE_CLOSURE_EMPLOYEES_READS_TENANTS: tenants,
      });

    const prismaA = makePrisma();
    const a = makeDatabase([rawRow]);
    await expect(
      inTenant(() =>
        makeService(prismaA, a.database, cohort(`${OTHER_TENANT_ID},${TENANT_ID}`)).findOne(
          'emp-1',
        ),
      ),
    ).resolves.toMatchObject({ id: 'emp-1' });
    expect(a.withTenant).toHaveBeenCalled();

    const prismaB = makePrisma();
    const b = makeDatabase([rawRow]);
    await expect(
      inTenant(() =>
        makeService(prismaB, b.database, cohort(OTHER_TENANT_ID)).findOne('emp-1'),
      ),
    ).resolves.toMatchObject({ id: 'prisma-row' });
    expect(b.withTenant).not.toHaveBeenCalled();

    const prismaC = makePrisma();
    const c = makeDatabase([rawRow]);
    await expect(
      makeService(prismaC, c.database, cohort(TENANT_ID)).findOne('emp-1'),
    ).resolves.toMatchObject({ id: 'prisma-row' });
    expect(c.withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma, undefined, listEnabledFlags());
    await expect(inTenant(() => service.findAll())).rejects.toThrow(
      /not wired into EmployeesModule/,
    );
    await expect(inTenant(() => service.findOne('emp-1'))).rejects.toThrow(
      /not wired into EmployeesModule/,
    );
    expect(prisma.employee.findMany).not.toHaveBeenCalled();
    expect(prisma.employee.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: findOne missing row throws the identical 404, no nested queries', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([]);
    const service = makeService(prisma, database, listEnabledFlags());
    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      NotFoundException,
    );
    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      'Employee not found',
    );
    expect(query).toHaveBeenCalledTimes(2); // two attempts, main query only
    expect(prisma.employee.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom) };
    const service = makeService(prisma, database, listEnabledFlags());
    await expect(inTenant(() => service.findAll())).rejects.toBe(boom);
    await expect(inTenant(() => service.findOne('emp-1'))).rejects.toBe(boom);
    expect(prisma.employee.findMany).not.toHaveBeenCalled();
    expect(prisma.employee.findFirst).not.toHaveBeenCalled();
  });

  it('enabled without tenant context: fails before any query', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, listEnabledFlags());
    const err = await service.findAll().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: 'TENANT_CONTEXT_REQUIRED',
      message: 'Tenant context is required',
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.employee.findMany).not.toHaveBeenCalled();
  });

  describe('module wiring', () => {
    const savedEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...savedEnv };
    });

    function stubModule(prisma: ReturnType<typeof makePrisma>) {
      // PrismaModule + CentralAuthModule are @Global in the real app.
      @Global()
      @Module({
        providers: [
          { provide: PrismaService, useValue: prisma },
          { provide: CentralAuthClient, useValue: makeCentralAuth() },
        ],
        exports: [PrismaService, CentralAuthClient],
      })
      class StubModule {}
      return StubModule;
    }

    it('flag-off boot needs no DB URL and reads via Prisma', async () => {
      delete process.env.DATABASE_URL;
      delete process.env.TENANT_DATABASE_URL;
      delete process.env.DRIZZLE_DATABASE_ENABLED;
      delete process.env.DRIZZLE_CLOSURES;
      delete process.env.DRIZZLE_CLOSURE_EMPLOYEES_READS;
      const prisma = makePrisma();
      const moduleRef = await Test.createTestingModule({
        imports: [stubModule(prisma), EmployeesModule],
      })
        .overrideProvider(PrismaService)
        .useValue(prisma)
        .compile();
      try {
        const service = moduleRef.get(EmployeesService);
        await expect(service.findOne('emp-1')).resolves.toMatchObject({
          id: 'prisma-row',
        });
        expect(prisma.employee.findFirst).toHaveBeenCalledTimes(1);
      } finally {
        await moduleRef.close();
      }
    });

    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase([rawRow]);
      const moduleRef = await Test.createTestingModule({
        imports: [stubModule(prisma), EmployeesModule],
      })
        .overrideProvider(PrismaService)
        .useValue(prisma)
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const service = moduleRef.get(EmployeesService);
        await expect(
          inTenant(() => service.findOne('emp-1')),
        ).resolves.toMatchObject({ id: 'emp-1' });
        expect(withTenant).toHaveBeenCalledTimes(2); // +identityParts packet14
        expect(prisma.employee.findFirst).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
