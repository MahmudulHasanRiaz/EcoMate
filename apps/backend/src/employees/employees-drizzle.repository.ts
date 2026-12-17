import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import type { DatabaseService } from '../database/database.service';
import type {
  EmployeeAccessPresetSummary,
  EmployeeBankAccountRow,
  EmployeeDepartmentSummary,
  EmployeeDesignationSummary,
  EmployeeDetailRow,
  EmployeeListRow,
  EmployeeReportingToSummary,
  EmployeeRow,
  SalaryStructureRow,
} from '../database/schema/employee';

/**
 * Drizzle read path for employees (dual-path, flag-off, designations
 * pattern). Covers findAll + findOne row/include reads only.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle query
 * builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3 §1.5) —
 * $1-placeholder SQL is the shared truth a future Rust/SQLx service
 * reuses verbatim, and it gives exact control over the shape traps
 * in these tables: the tenant_id -> tenantId alias, TIMESTAMP(3)
 * without time zone (pg would otherwise parse in the process time
 * zone; `AT TIME ZONE 'UTC'` reproduces Prisma's wall-time-as-UTC
 * reading on any host TZ), enum columns, the TEXT[] permissions
 * array, and DECIMAL money (below). The pgTables in
 * database/schema/employee.ts remain the typed schema description.
 *
 * DECIMAL / MONEY — prep-only, NOT finalised, golden proof owed:
 * Employee.salary and all eleven SalaryStructure amounts are
 * DECIMAL(10,2). Categories/reviews set no precedent (no Decimal
 * column there; reviews.rating is INTEGER). node-pg returns numeric
 * as a scale-preserving string ("50000.00"); returning that string
 * would change the API (Prisma serialises its Decimal as "50000"),
 * and Number() would route money through a float. So each numeric
 * is pinned with ::text in SQL and mapped through
 * `new Prisma.Decimal(value)` — the identical class Prisma itself
 * returns, with identical JSON (scale normalised), toString and
 * arithmetic surface, built from the exact decimal string, never a
 * float. Unit tests prove that mapping/JSON equivalence locally;
 * they do NOT prove wire equivalence against a real DB (pg numeric
 * parsing, Prisma's own Decimal construction from the same column).
 * That golden/equivalence proof (DEC-22) must pass on staging
 * before 'employees.reads' is enabled anywhere, and money handling
 * must not be treated as finalised until it does. Flag-off is the
 * containment until then; flipping it off is the rollback.
 *
 * Packet14 expansion (same closure, flag still OFF): identity
 * parts (UserProfile displays + UserPermissionOverride rows for
 * attachIdentity/attachIdentities), listBankAccounts
 * (existence + list), and searchBaUsers employed-id exclusion.
 * Central-auth role resolution stays in the service; every
 * write and write-internal read (create/update/remove, bank
 * account mutations, delete guards) stays Prisma.
 *
 * Scope boundary: this repository returns the Employee row plus the
 * Prisma includes (department/designation/accessPreset/reportingTo,
 * and for findOne bankAccounts/salaryStructures). The
 * `betterAuthUser` compatibility shape is still assembled by
 * EmployeesService.attachIdentity/attachIdentities (UserProfile +
 * UserPermissionOverride via Prisma, role via central auth) on BOTH
 * paths, unchanged — this closure does not make the read
 * Prisma-free, it moves the Employee-table read. Writes stay on
 * Prisma; remove() only inherits the flipped findOne.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the tx-local
 * app.tenant_id GUC (RLS FORCE + tenant_isolation policy) AND every
 * query — main, joins, search subqueries, count, nested includes —
 * carries an explicit tenant_id = $1 predicate, so a cross-tenant
 * FK target can never surface through an include. The tenantId
 * argument must come from requireTenantId() (validated request
 * context), never from request input. Note the Prisma path has no
 * tenant filter in the query itself — it relies on RLS alone; the
 * explicit predicate here only narrows to the same rows.
 *
 * Failure contract: errors surface to the caller. There is no silent
 * fallback to Prisma on a Drizzle error — flipping the
 * 'employees.reads' closure flag off is the rollback. Selection
 * lives in EmployeesService via ClosureFlagsService; this
 * repository is flag-agnostic.
 */

/** findAll inputs after the service's page/perPage normalisation. */
export interface EmployeeListReadQuery {
  page: number;
  perPage: number;
  status?: string;
  departmentId?: string;
  designationId?: string;
  reportingToId?: string;
  attendanceMethod?: string;
  search?: string;
  sortBy?: 'createdAt' | 'joiningDate' | 'employeeId' | 'name';
  sortOrder?: 'asc' | 'desc';
}

/**
 * Employee scalar columns in Prisma model order, aliased to Prisma
 * field names so the mapped object (and its JSON key order) matches
 * a Prisma row exactly. salary is pinned ::text so the wire type is
 * the exact decimal string regardless of driver numeric parsing.
 */
const EMPLOYEE_COLUMNS = [
  'e.tenant_id AS "tenantId"',
  'e.id',
  'e."betterAuthUserId"',
  'e."employeeId"',
  'e."departmentId"',
  'e."designationId"',
  'e."accessPresetId"',
  'e."reportingToId"',
  'e."employmentType"',
  'e.status',
  `(e."joiningDate" AT TIME ZONE 'UTC') AS "joiningDate"`,
  `(e."exitDate" AT TIME ZONE 'UTC') AS "exitDate"`,
  'e.salary::text AS salary',
  'e."bankAccountNo"',
  'e."bankName"',
  'e."profilePictureUrl"',
  'e.notes',
  `(e."dateOfBirth" AT TIME ZONE 'UTC') AS "dateOfBirth"`,
  'e.gender',
  'e.nationality',
  'e."nidNumber"',
  'e."presentAddress"',
  'e."permanentAddress"',
  'e."emergencyContactName"',
  'e."emergencyContactPhone"',
  'e."emergencyContactRelation"',
  `(e."confirmationDate" AT TIME ZONE 'UTC') AS "confirmationDate"`,
  'e."exitReason"',
  'e."attendanceMethod"',
  `(e."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(e."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

/**
 * To-one include columns (Prisma selects), prefixed so the mapper
 * can split them back into nested objects / null. Every join also
 * carries tenant_id = $1 (see header).
 */
const INCLUDE_COLUMNS = [
  'd.id AS "department__id"',
  'd.name AS "department__name"',
  'd.slug AS "department__slug"',
  'g.id AS "designation__id"',
  'g.name AS "designation__name"',
  'g.slug AS "designation__slug"',
  'g.level AS "designation__level"',
  'a.id AS "accessPreset__id"',
  'a.name AS "accessPreset__name"',
  'a.permissions AS "accessPreset__permissions"',
  'r.id AS "reportingTo__id"',
  'r."employeeId" AS "reportingTo__employeeId"',
  'r."betterAuthUserId" AS "reportingTo__betterAuthUserId"',
].join(', ');

const INCLUDE_JOINS =
  `LEFT JOIN "Department" d ON d.id = e."departmentId" AND d.tenant_id = $1 ` +
  `LEFT JOIN "Designation" g ON g.id = e."designationId" AND g.tenant_id = $1 ` +
  `LEFT JOIN "AccessPreset" a ON a.id = e."accessPresetId" AND a.tenant_id = $1 ` +
  `LEFT JOIN "Employee" r ON r.id = e."reportingToId" AND r.tenant_id = $1`;

const BANK_ACCOUNT_COLUMNS = [
  'tenant_id AS "tenantId"',
  'id',
  '"employeeId"',
  '"bankName"',
  '"branchName"',
  '"accountName"',
  '"accountNumber"',
  '"accountType"',
  '"routingNumber"',
  '"isPrimary"',
  '"verificationStatus"',
  'notes',
  '"verificationNote"',
  '"createdById"',
  '"updatedById"',
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

const SALARY_STRUCTURE_COLUMNS = [
  'tenant_id AS "tenantId"',
  'id',
  '"employeeId"',
  '"basicSalary"::text AS "basicSalary"',
  '"houseAllowance"::text AS "houseAllowance"',
  '"medicalAllowance"::text AS "medicalAllowance"',
  '"transportAllowance"::text AS "transportAllowance"',
  '"otherAllowance"::text AS "otherAllowance"',
  '"taxDeduction"::text AS "taxDeduction"',
  '"insuranceDeduction"::text AS "insuranceDeduction"',
  '"otherDeduction"::text AS "otherDeduction"',
  '"totalEarnings"::text AS "totalEarnings"',
  '"totalDeductions"::text AS "totalDeductions"',
  '"netSalary"::text AS "netSalary"',
  `("effectiveFrom" AT TIME ZONE 'UTC') AS "effectiveFrom"`,
  `("effectiveTo" AT TIME ZONE 'UTC') AS "effectiveTo"`,
  '"isActive"',
  '"createdById"',
  '"updatedById"',
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from
  // a fake or a future driver change — normalise so callers always
  // get the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

/**
 * Exact decimal string -> Prisma.Decimal (see money note in the
 * header). A value that is already a Prisma.Decimal passes through;
 * anything else (number included) is a contract breach and throws
 * rather than silently routing money through a float.
 */
export function toPrismaDecimal(value: unknown): Prisma.Decimal {
  if (value instanceof Prisma.Decimal) return value;
  if (typeof value !== 'string') {
    throw new Error(
      `Expected DECIMAL wire value as string, got ${typeof value}; ` +
        'refusing to map money through a non-string value',
    );
  }
  return new Prisma.Decimal(value);
}

function toPrismaDecimalOrNull(value: unknown): Prisma.Decimal | null {
  return value === null || value === undefined
    ? null
    : toPrismaDecimal(value);
}

/** Map one raw tx.query row to the exact Prisma Employee row shape. */
export function mapEmployeeRow(row: Record<string, unknown>): EmployeeRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    betterAuthUserId: row.betterAuthUserId as string,
    employeeId: row.employeeId as string,
    departmentId: row.departmentId as string | null,
    designationId: row.designationId as string | null,
    accessPresetId: row.accessPresetId as string | null,
    reportingToId: row.reportingToId as string | null,
    employmentType: row.employmentType as EmployeeRow['employmentType'],
    status: row.status as EmployeeRow['status'],
    joiningDate: toDate(row.joiningDate),
    exitDate: toDateOrNull(row.exitDate),
    salary: toPrismaDecimalOrNull(row.salary),
    bankAccountNo: row.bankAccountNo as string | null,
    bankName: row.bankName as string | null,
    profilePictureUrl: row.profilePictureUrl as string | null,
    notes: row.notes as string | null,
    dateOfBirth: toDateOrNull(row.dateOfBirth),
    gender: row.gender as EmployeeRow['gender'],
    nationality: row.nationality as string | null,
    nidNumber: row.nidNumber as string | null,
    presentAddress: row.presentAddress as string | null,
    permanentAddress: row.permanentAddress as string | null,
    emergencyContactName: row.emergencyContactName as string | null,
    emergencyContactPhone: row.emergencyContactPhone as string | null,
    emergencyContactRelation: row.emergencyContactRelation as string | null,
    confirmationDate: toDateOrNull(row.confirmationDate),
    exitReason: row.exitReason as string | null,
    attendanceMethod: row.attendanceMethod as EmployeeRow['attendanceMethod'],
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/** Employee scalars + the four to-one includes, Prisma key order. */
export function mapEmployeeListRow(
  row: Record<string, unknown>,
): EmployeeListRow {
  const department: EmployeeDepartmentSummary | null =
    row.department__id === null || row.department__id === undefined
      ? null
      : {
          id: row.department__id as string,
          name: row.department__name as string,
          slug: row.department__slug as string,
        };
  const designation: EmployeeDesignationSummary | null =
    row.designation__id === null || row.designation__id === undefined
      ? null
      : {
          id: row.designation__id as string,
          name: row.designation__name as string,
          slug: row.designation__slug as string,
          level: row.designation__level as number,
        };
  const accessPreset: EmployeeAccessPresetSummary | null =
    row.accessPreset__id === null || row.accessPreset__id === undefined
      ? null
      : {
          id: row.accessPreset__id as string,
          name: row.accessPreset__name as string,
          // TEXT[]: pg returns a JS string array, as Prisma does.
          permissions: row.accessPreset__permissions as string[],
        };
  const reportingTo: EmployeeReportingToSummary | null =
    row.reportingTo__id === null || row.reportingTo__id === undefined
      ? null
      : {
          id: row.reportingTo__id as string,
          employeeId: row.reportingTo__employeeId as string,
          betterAuthUserId: row.reportingTo__betterAuthUserId as string,
        };
  return {
    ...mapEmployeeRow(row),
    department,
    designation,
    accessPreset,
    reportingTo,
  };
}

/** Map one raw row to the exact Prisma EmployeeBankAccount shape. */
export function mapEmployeeBankAccountRow(
  row: Record<string, unknown>,
): EmployeeBankAccountRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    employeeId: row.employeeId as string,
    bankName: row.bankName as string,
    branchName: row.branchName as string | null,
    accountName: row.accountName as string,
    accountNumber: row.accountNumber as string,
    accountType: row.accountType as EmployeeBankAccountRow['accountType'],
    routingNumber: row.routingNumber as string | null,
    isPrimary: row.isPrimary as boolean,
    verificationStatus:
      row.verificationStatus as EmployeeBankAccountRow['verificationStatus'],
    notes: row.notes as string | null,
    verificationNote: row.verificationNote as string | null,
    createdById: row.createdById as string | null,
    updatedById: row.updatedById as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/** Map one raw row to the exact Prisma SalaryStructure shape. */
export function mapSalaryStructureRow(
  row: Record<string, unknown>,
): SalaryStructureRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    employeeId: row.employeeId as string,
    basicSalary: toPrismaDecimal(row.basicSalary),
    houseAllowance: toPrismaDecimal(row.houseAllowance),
    medicalAllowance: toPrismaDecimal(row.medicalAllowance),
    transportAllowance: toPrismaDecimal(row.transportAllowance),
    otherAllowance: toPrismaDecimal(row.otherAllowance),
    taxDeduction: toPrismaDecimal(row.taxDeduction),
    insuranceDeduction: toPrismaDecimal(row.insuranceDeduction),
    otherDeduction: toPrismaDecimal(row.otherDeduction),
    totalEarnings: toPrismaDecimal(row.totalEarnings),
    totalDeductions: toPrismaDecimal(row.totalDeductions),
    netSalary: toPrismaDecimal(row.netSalary),
    effectiveFrom: toDate(row.effectiveFrom),
    effectiveTo: toDateOrNull(row.effectiveTo),
    isActive: row.isActive as boolean,
    createdById: row.createdById as string | null,
    updatedById: row.updatedById as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

function codedErrorEmp(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** 23505 -> P2002, 23503 -> P2003 (Prisma shapes); else raw. */
function rethrowMappedEmp(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === 'P2025') throw err;
  if (code === '23505') {
    throw codedErrorEmp('P2002', 'Unique constraint failed (Employee)', err);
  }
  if (code === '23503') {
    throw codedErrorEmp('P2003', 'Foreign key constraint failed (Employee)', err);
  }
  throw err;
}

// Coordinator registers 'employees.writes' + env companions in
// the packet19 integration packet (not touched here; cast goes
// away then) — until registered, production warns + fails to
// Prisma and dev/test throw on the unknown key.
const EMPLOYEES_WRITES_KEY = 'employees.writes' as ClosureKey;

export function employeesDrizzleWrite(
  repository: EmployeesDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): { repository: EmployeesDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled(EMPLOYEES_WRITES_KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "employees.writes" is enabled but DatabaseService ' +
        'is not wired into EmployeesModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export interface EmployeeHistoryRowInput {
  employeeId: string;
  field: string;
  oldValue: string | null;
  newValue: string | null;
  effectiveFrom: Date;
  changedById: string | null;
}

export type EmployeeShiftPlan =
  | { kind: 'preset'; shiftPresetId: string; days: number[] }
  | {
      kind: 'rotations';
      items: Array<{ dayOfWeek: number; shiftPresetId: string }>;
    };

const dateBind = (ph: string) => `(${ph}::timestamptz AT TIME ZONE 'UTC')`;
const plainBind = (ph: string) => ph;

/**
 * Whitelisted scalar update fields (packet19c). Salary, bank
 * account number/name and the identity link are deliberately
 * absent: a DTO carrying them is ineligible and stays Prisma.
 */
export const EMPLOYEE_UPDATE_FIELDS: Record<
  string,
  { column: string; bind: (ph: string) => string }
> = {
  departmentId: { column: '"departmentId"', bind: plainBind },
  designationId: { column: '"designationId"', bind: plainBind },
  accessPresetId: { column: '"accessPresetId"', bind: plainBind },
  reportingToId: { column: '"reportingToId"', bind: plainBind },
  employmentType: {
    column: '"employmentType"',
    bind: (ph) => `${ph}::"EmploymentType"`,
  },
  status: { column: 'status', bind: (ph) => `${ph}::"EmployeeStatus"` },
  joiningDate: { column: '"joiningDate"', bind: dateBind },
  exitDate: { column: '"exitDate"', bind: dateBind },
  profilePictureUrl: { column: '"profilePictureUrl"', bind: plainBind },
  notes: { column: 'notes', bind: plainBind },
  dateOfBirth: { column: '"dateOfBirth"', bind: dateBind },
  gender: { column: 'gender', bind: (ph) => `${ph}::"EmployeeGender"` },
  nationality: { column: 'nationality', bind: plainBind },
  nidNumber: { column: '"nidNumber"', bind: plainBind },
  presentAddress: { column: '"presentAddress"', bind: plainBind },
  permanentAddress: { column: '"permanentAddress"', bind: plainBind },
  emergencyContactName: { column: '"emergencyContactName"', bind: plainBind },
  emergencyContactPhone: {
    column: '"emergencyContactPhone"',
    bind: plainBind,
  },
  emergencyContactRelation: {
    column: '"emergencyContactRelation"',
    bind: plainBind,
  },
  confirmationDate: { column: '"confirmationDate"', bind: dateBind },
  exitReason: { column: '"exitReason"', bind: plainBind },
  attendanceMethod: {
    column: '"attendanceMethod"',
    bind: (ph) => `${ph}::"AttendanceMethod"`,
  },
};

/** remove() delete-guard tables (DELETE_GUARD_MODELS in service). */
const DELETE_GUARD_TABLES = [
  'Payslip',
  'SalaryStructure',
  'EmployeeEarning',
  'EmployeeDeduction',
  'CommissionRule',
  'CommissionEarning',
  'LeaveRequest',
  'AttendanceDay',
  'EmployeeBankAccount',
  'EmploymentHistory',
  'WeeklyOff',
] as const;

export class EmployeesDrizzleRepository {
  constructor(
    private readonly database: Pick<DatabaseService, 'withTenant'>,
  ) {}

  /**
   * Paginated list mirroring the Prisma findAll exactly: same
   * filters, same search semantics, same sort mapping (name falls
   * back to createdAt — identity collapse), same includes, same
   * { data, meta } shape (identity attach stays in the service).
   * Data + count run in one read-only tenant transaction (Prisma
   * runs them as two pooled queries; one snapshot can only be more
   * consistent). One deliberate deviation: `e.id ASC` tiebreaker
   * (skill: every list ordering gets a unique tiebreaker) — it only
   * orders rows whose sort key ties, where Prisma's order is
   * unspecified, and keeps pagination stable across pages.
   *
   * Search: Prisma resolves matching UserProfile central ids among
   * this tenant's employees, then ORs employeeId contains. Here it
   * is one predicate with the same set semantics. Contains is a
   * literal case-insensitive substring (strpos on lower()), so
   * %, _ and \ in the search text match literally, never as LIKE
   * wildcards.
   */
  async findAll(
    tenantId: string,
    query: EmployeeListReadQuery,
  ): Promise<{
    data: EmployeeListRow[];
    meta: { total: number; page: number; perPage: number; totalPages: number };
  }> {
    const { page, perPage } = query;
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['e.tenant_id = $1'];
        const bind = (value: unknown): string => {
          params.push(value);
          return `$${params.length}`;
        };
        if (query.status) {
          where.push(`e.status = ${bind(query.status)}::"EmployeeStatus"`);
        }
        if (query.departmentId) {
          where.push(`e."departmentId" = ${bind(query.departmentId)}`);
        }
        if (query.designationId) {
          where.push(`e."designationId" = ${bind(query.designationId)}`);
        }
        if (query.reportingToId) {
          where.push(`e."reportingToId" = ${bind(query.reportingToId)}`);
        }
        if (query.attendanceMethod) {
          where.push(
            `e."attendanceMethod" = ${bind(query.attendanceMethod)}::"AttendanceMethod"`,
          );
        }
        if (query.search) {
          const s = bind(query.search);
          where.push(
            `(strpos(lower(e."employeeId"), lower(${s})) > 0 OR ` +
              `e."betterAuthUserId" IN (` +
              `SELECT up."betterAuthUserId" FROM "User" up ` +
              `WHERE up.tenant_id = $1 AND up."betterAuthUserId" IN (` +
              `SELECT e2."betterAuthUserId" FROM "Employee" e2 ` +
              `WHERE e2.tenant_id = $1) AND (` +
              `strpos(lower(up."firstName"), lower(${s})) > 0 OR ` +
              `strpos(lower(up."lastName"), lower(${s})) > 0 OR ` +
              `strpos(lower(up.email), lower(${s})) > 0)))`,
          );
        }
        const whereSql = where.join(' AND ');

        const sortDir = query.sortOrder === 'asc' ? 'ASC' : 'DESC';
        const sortColumn =
          query.sortBy === 'joiningDate'
            ? 'e."joiningDate"'
            : query.sortBy === 'employeeId'
              ? 'e."employeeId"'
              : 'e."createdAt"'; // 'name' + default: createdAt (see header)
        const limit = bind(perPage);
        const offset = bind((page - 1) * perPage);

        const rows = await tx.query(
          `SELECT ${EMPLOYEE_COLUMNS}, ${INCLUDE_COLUMNS} ` +
            `FROM "Employee" e ${INCLUDE_JOINS} ` +
            `WHERE ${whereSql} ` +
            `ORDER BY ${sortColumn} ${sortDir}, e.id ASC ` +
            `LIMIT ${limit} OFFSET ${offset}`,
          params,
        );

        // count(*) is bigint; ::text pins the wire type and Number()
        // restores the JS number Prisma's count returns (exact to
        // 2^53, far beyond any employee count). LIMIT/OFFSET params
        // are not part of the count predicate.
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "Employee" e WHERE ${whereSql}`,
          params.slice(0, params.length - 2),
        );
        const total = Number(countRows[0]?.total ?? 0);

        return {
          data: rows.map(mapEmployeeListRow),
          meta: {
            total,
            page,
            perPage,
            totalPages: Math.ceil(total / perPage),
          },
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * Single employee by id within the tenant, with the detail
   * includes (bankAccounts isPrimary desc/createdAt asc,
   * salaryStructures effectiveFrom desc/createdAt desc; id ASC
   * tiebreakers inside previously-unspecified tie order), or null
   * (service throws the identical 404). Nested queries run only
   * when the employee exists, all in one read-only transaction.
   */
  async findOne(
    tenantId: string,
    id: string,
  ): Promise<EmployeeDetailRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${EMPLOYEE_COLUMNS}, ${INCLUDE_COLUMNS} ` +
            `FROM "Employee" e ${INCLUDE_JOINS} ` +
            `WHERE e.tenant_id = $1 AND e.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (rows.length === 0) return null;

        const bankRows = await tx.query(
          `SELECT ${BANK_ACCOUNT_COLUMNS} FROM "EmployeeBankAccount" ` +
            `WHERE tenant_id = $1 AND "employeeId" = $2 ` +
            `ORDER BY "isPrimary" DESC, "createdAt" ASC, id ASC`,
          [tenantId, id],
        );
        const salaryRows = await tx.query(
          `SELECT ${SALARY_STRUCTURE_COLUMNS} FROM "SalaryStructure" ` +
            `WHERE tenant_id = $1 AND "employeeId" = $2 ` +
            `ORDER BY "effectiveFrom" DESC, "createdAt" DESC, id ASC`,
          [tenantId, id],
        );

        return {
          ...mapEmployeeListRow(rows[0]),
          bankAccounts: bankRows.map(mapEmployeeBankAccountRow),
          salaryStructures: salaryRows.map(mapSalaryStructureRow),
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * Packet14 identity parts: profile displays + permission
   * overrides for central ids, in one read-only transaction.
   * Exact selects: profile (betterAuthUserId, firstName,
   * lastName, email — loadProfileDisplays shape), override full
   * row in Prisma model order. Empty ids skip both queries,
   * mirroring the Prisma path.
   */
  async identityParts(tenantId: string, centralIds: string[]) {
    const ids = [...new Set(centralIds.filter(Boolean))];
    return this.database.withTenant(tenantId, async (tx) => {
      const profileRows = await tx.query(
        'SELECT "betterAuthUserId", "firstName", "lastName", email ' +
          'FROM "User" WHERE tenant_id = $1 ' +
          'AND "betterAuthUserId" = ANY($2::text[])',
        [tenantId, ids],
      );
      const overrideRows = await tx.query(
        'SELECT tenant_id AS "tenantId", id, "betterAuthUserId", ' +
          'override_permissions AS "overridePermissions", ' +
          'denied_permissions AS "deniedPermissions", ' +
          `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
          `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
          'FROM "user_permission_overrides" WHERE tenant_id = $1 ' +
          'AND "betterAuthUserId" = ANY($2::text[])',
        [tenantId, centralIds],
      );
      return {
        profiles: profileRows.map((r) => ({
          betterAuthUserId: r.betterAuthUserId as string | null,
          firstName: r.firstName as string,
          lastName: r.lastName as string,
          email: r.email as string,
        })),
        overrides: overrideRows.map((r) => ({
          tenantId: r.tenantId as string,
          id: r.id as string,
          betterAuthUserId: r.betterAuthUserId as string,
          overridePermissions: r.overridePermissions as string[],
          deniedPermissions: r.deniedPermissions as string[],
          createdAt: toDate(r.createdAt),
          updatedAt: toDate(r.updatedAt),
        })),
      };
    }, READ_OPTIONS);
  }

  /**
   * listBankAccounts: null when the employee does not exist in
   * this tenant (service throws the identical 404), else the
   * bank-account rows in Prisma order (isPrimary desc,
   * createdAt asc; id asc tiebreaker inside unspecified ties).
   */
  async bankAccountsForEmployee(tenantId: string, employeeId: string) {
    return this.database.withTenant(tenantId, async (tx) => {
      const emp = await tx.query(
        'SELECT id FROM "Employee" WHERE tenant_id = $1 AND id = $2 LIMIT 1',
        [tenantId, employeeId],
      );
      if (emp.length === 0) return null;
      const rows = await tx.query(
        `SELECT ${BANK_ACCOUNT_COLUMNS} FROM "EmployeeBankAccount" ` +
          'WHERE tenant_id = $1 AND "employeeId" = $2 ' +
          'ORDER BY "isPrimary" DESC, "createdAt" ASC, id ASC',
        [tenantId, employeeId],
      );
      return rows.map(mapEmployeeBankAccountRow);
    }, READ_OPTIONS);
  }

  /** searchBaUsers: central ids already employed in this tenant. */
  async employedCentralIds(tenantId: string, centralIds: string[]) {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT "betterAuthUserId" FROM "Employee" ' +
          'WHERE tenant_id = $1 AND "betterAuthUserId" = ANY($2::text[])',
        [tenantId, centralIds],
      );
      return rows.map((r) => ({
        betterAuthUserId: r.betterAuthUserId as string,
      }));
    }, READ_OPTIONS);
  }

  // ── Writes (packet19c, 'employees.writes', flag-off) ─────────
  // Safe non-salary-money writes only: conditional update (no
  // salary / bankAccountNo / bankName / salaryStructure /
  // bankAccount / customAccess in the DTO — those stay Prisma,
  // see EmployeesService.update eligibility) incl. shift
  // assignments + employment history in ONE tx, and remove()
  // delete-guard + delete. PINNED to Prisma: create (salary
  // structure + bank + counter + central-auth identity),
  // salary/bank/custom-access update legs, all bank-account
  // mutations (financial identifiers + history snapshots).
  // Return shapes keep the existing includes (bankAccounts read
  // in-tx for shape parity; never written here). 23505 -> P2002,
  // 23503 -> P2003, missing-row update/delete -> P2025.

  /**
   * update() tx leg: employee scalar update (whitelisted fields
   * only) -> shift plan -> employment-history createMany, one
   * withTenant tx, Prisma order preserved. A bad shift preset
   * rolls the employee update back, as the Prisma tx did.
   */
  async updateEmployeeWrite(
    tenantId: string,
    id: string,
    updateData: Record<string, unknown>,
    historyRows: EmployeeHistoryRowInput[],
    shiftPlan: EmployeeShiftPlan | null,
    actorId?: string,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId, id];
        const sets: string[] = [];
        for (const [field, spec] of Object.entries(EMPLOYEE_UPDATE_FIELDS)) {
          if (updateData[field] !== undefined) {
            params.push(updateData[field]);
            sets.push(`${spec.column} = ${spec.bind(`$${params.length}`)}`);
          }
        }
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        let updated: Record<string, unknown>;
        try {
          const rows = await tx.query(
            `UPDATE "Employee" AS e SET ${sets.join(', ')} ` +
              `WHERE e.tenant_id = $1 AND e.id = $2 ` +
              `RETURNING ${EMPLOYEE_COLUMNS}`,
            params,
          );
          if (!rows.length) {
            throw codedErrorEmp(
              'P2025',
              'Record to update not found (Employee)',
            );
          }
          updated = rows[0];
        } catch (err) {
          rethrowMappedEmp(err);
        }

        const allHistory = [...historyRows];
        if (shiftPlan) {
          const now = new Date();
          const changedById = actorId ?? null;
          const items =
            shiftPlan.kind === 'preset'
              ? shiftPlan.days.map((dayOfWeek) => ({
                  dayOfWeek,
                  shiftPresetId: shiftPlan.shiftPresetId,
                }))
              : shiftPlan.items;
          // Prisma preset branch resolved the preset once, before
          // the day loop; rotations resolved per item after the
          // open-assignment read. Both orders preserved.
          let presetOnce: { id: string; name: string } | null = null;
          if (shiftPlan.kind === 'preset') {
            presetOnce = await this.shiftPresetOrThrow(
              tx,
              tenantId,
              shiftPlan.shiftPresetId,
            );
          }
          for (const item of items) {
            const openRows = await tx.query(
              `SELECT sa.id, sa."shiftPresetId", sa."dayOfWeek", ` +
                `sp.name AS "presetName" FROM "ShiftAssignment" sa ` +
                `LEFT JOIN "ShiftPreset" sp ON sp.tenant_id = $1 ` +
                `AND sp.id = sa."shiftPresetId" ` +
                `WHERE sa.tenant_id = $1 AND sa."employeeId" = $2 ` +
                `AND sa."dayOfWeek" = $3 AND sa."effectiveTo" IS NULL ` +
                `ORDER BY sa."createdAt" ASC, sa.id ASC LIMIT 1`,
              [tenantId, id, item.dayOfWeek],
            );
            const open = openRows.length
              ? {
                  id: openRows[0].id as string,
                  shiftPresetId: openRows[0].shiftPresetId as string,
                  dayOfWeek: openRows[0].dayOfWeek as number,
                  presetName: openRows[0].presetName as string | null,
                }
              : null;
            const preset =
              presetOnce ??
              (await this.shiftPresetOrThrow(tx, tenantId, item.shiftPresetId));
            if (open?.shiftPresetId !== item.shiftPresetId) {
              try {
                if (open) {
                  await tx.query(
                    `UPDATE "ShiftAssignment" AS sa ` +
                      `SET "effectiveTo" = ($3::timestamptz AT TIME ZONE 'UTC'), ` +
                      `"updatedAt" = ${NOW_UTC} ` +
                      `WHERE sa.tenant_id = $1 AND sa.id = $2 ` +
                      `RETURNING sa.id`,
                    [tenantId, open.id, now],
                  );
                }
                await tx.query(
                  `INSERT INTO "ShiftAssignment" AS sa ` +
                    `(tenant_id, id, "employeeId", "shiftPresetId", ` +
                    `"dayOfWeek", "effectiveFrom", "createdById", ` +
                    `"createdAt", "updatedAt") ` +
                    `VALUES ($1, $2, $3, $4, $5, ` +
                    `($6::timestamptz AT TIME ZONE 'UTC'), $7, ` +
                    `${NOW_UTC}, ${NOW_UTC}) RETURNING sa.id`,
                  [
                    tenantId,
                    randomUUID(),
                    id,
                    preset.id,
                    item.dayOfWeek,
                    now,
                    changedById,
                  ],
                );
              } catch (err) {
                rethrowMappedEmp(err);
              }
              allHistory.push({
                employeeId: id,
                field: 'shift',
                oldValue: open
                  ? `${open.dayOfWeek}:${open.presetName}`
                  : null,
                newValue: `${item.dayOfWeek}:${preset.name}`,
                effectiveFrom: now,
                changedById,
              });
            }
          }
        }

        if (allHistory.length > 0) {
          const histParams: unknown[] = [tenantId];
          const tuples: string[] = [];
          for (const row of allHistory) {
            const base = histParams.length;
            histParams.push(
              randomUUID(),
              row.employeeId,
              row.field,
              row.oldValue,
              row.newValue,
              row.effectiveFrom,
              row.changedById,
            );
            tuples.push(
              `($1, $${base + 1}, $${base + 2}, ` +
                `$${base + 3}::"EmploymentHistoryField", $${base + 4}, ` +
                `$${base + 5}, ($${base + 6}::timestamptz AT TIME ZONE 'UTC'), ` +
                `$${base + 7}, ${NOW_UTC})`,
            );
          }
          try {
            await tx.query(
              `INSERT INTO "EmploymentHistory" AS eh ` +
                `(tenant_id, id, "employeeId", field, "oldValue", ` +
                `"newValue", "effectiveFrom", "changedById", "createdAt") ` +
                `VALUES ${tuples.join(', ')} RETURNING eh.id`,
              histParams,
            );
          } catch (err) {
            rethrowMappedEmp(err);
          }
        }

        const includeRows = await tx.query(
          `SELECT ${INCLUDE_COLUMNS} FROM "Employee" e ${INCLUDE_JOINS} ` +
            `WHERE e.tenant_id = $1 AND e.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        const bankRows = await tx.query(
          `SELECT ${BANK_ACCOUNT_COLUMNS} FROM "EmployeeBankAccount" ` +
            `WHERE tenant_id = $1 AND "employeeId" = $2 ` +
            `ORDER BY "isPrimary" DESC, "createdAt" ASC, id ASC`,
          [tenantId, id],
        );
        const listRow = mapEmployeeListRow({
          ...updated,
          ...(includeRows[0] ?? {}),
        });
        const { reportingTo: _reportingTo, ...rest } = listRow;
        return {
          ...rest,
          bankAccounts: bankRows.map(mapEmployeeBankAccountRow),
        };
      },
      WRITE_OPTIONS,
    );
  }

  private async shiftPresetOrThrow(
    tx: { query: (t: string, p?: unknown[]) => Promise<Record<string, unknown>[]> },
    tenantId: string,
    shiftPresetId: string,
  ): Promise<{ id: string; name: string }> {
    const rows = await tx.query(
      `SELECT sp.id, sp.name, sp."isActive" FROM "ShiftPreset" sp ` +
        `WHERE sp.tenant_id = $1 AND sp.id = $2 LIMIT 1`,
      [tenantId, shiftPresetId],
    );
    if (!rows.length) {
      throw new BadRequestException(
        `Shift preset ${shiftPresetId} does not exist`,
      );
    }
    if (!rows[0].isActive) {
      throw new BadRequestException(
        'That shift preset is retired and cannot be assigned',
      );
    }
    return { id: rows[0].id as string, name: rows[0].name as string };
  }

  /** remove() pre-check: any delete-guard row for the employee. */
  async deleteGuardBlocked(tenantId: string, id: string): Promise<boolean> {
    return this.database.withTenant(
      tenantId,
      async (tx) => this.guardBlockedInTx(tx, tenantId, id),
      READ_OPTIONS,
    );
  }

  private async guardBlockedInTx(
    tx: { query: (t: string, p?: unknown[]) => Promise<Record<string, unknown>[]> },
    tenantId: string,
    id: string,
  ): Promise<boolean> {
    const exists = DELETE_GUARD_TABLES.map(
      (table) =>
        `EXISTS (SELECT 1 FROM "${table}" g ` +
        `WHERE g.tenant_id = $1 AND g."employeeId" = $2)`,
    ).join(' OR ');
    const rows = await tx.query(
      `SELECT (${exists}) AS blocked`,
      [tenantId, id],
    );
    return rows[0]?.blocked === true;
  }

  /**
   * remove() tx leg: guard re-check + DELETE, one tx. Blocked
   * throws the service's Conflict message; an FK firing at
   * delete time maps 23503 -> P2003 (service converts it to the
   * same Conflict, as on the Prisma path).
   */
  async deleteEmployeeWrite(tenantId: string, id: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        if (await this.guardBlockedInTx(tx, tenantId, id)) {
          throw new ConflictException(
            'Employee has financial/history records — archive instead of deleting.',
          );
        }
        try {
          const rows = await tx.query(
            `DELETE FROM "Employee" AS e ` +
              `WHERE e.tenant_id = $1 AND e.id = $2 ` +
              `RETURNING ${EMPLOYEE_COLUMNS}`,
            [tenantId, id],
          );
          if (!rows.length) {
            throw codedErrorEmp(
              'P2025',
              'Record to delete not found (Employee)',
            );
          }
          return mapEmployeeRow(rows[0]);
        } catch (err) {
          rethrowMappedEmp(err);
        }
      },
      WRITE_OPTIONS,
    );
  }
}
