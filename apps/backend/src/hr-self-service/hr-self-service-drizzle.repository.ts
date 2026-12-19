import type { DatabaseService } from '../database/database.service';
import {
  mapEmployeeBankAccountRow,
  mapEmployeeRow,
  mapSalaryStructureRow,
} from '../employees/employees-drizzle.repository';
import type { ProfileDisplay } from '../common/identity/profile-display';

/**
 * Drizzle read path for hr-self-service (packet13-D, dual-path
 * flag-off, tags pattern). Covers only this module's DIRECT
 * Prisma reads: resolveEmployee (employee + includes + profile
 * displays), the getProfile/getPerformance UserProfile selects,
 * and the getPerformance aggregate inputs. Delegated reads
 * (payroll/ledgers/commissions/schedule/leave/attendance) stay
 * under their own modules' closures; writes
 * (create/cancelLeaveRequest, clock actions) stay on Prisma
 * pinned including their resolveEmployee load
 * (resolveEmployeePrisma in the service) — a write closure must
 * never split across pools.
 *
 * PII shape pinned, no widening: every select is exactly the
 * Prisma select/include it replaces (employee row incl. salary
 * Decimal via the employees mapper, bankAccounts, salary
 * structures, NID/address fields already in the profile shape;
 * performance inputs only the fields the aggregation reads).
 * Money inputs (order total, commission/earning amount, payslip
 * netPay) are pinned ::text and handed to the service's existing
 * Number(...) aggregation unchanged — identical float result to
 * Number(Prisma.Decimal), no new money arithmetic.
 *
 * Parameterized pure SQL on tx.query (SQL-first): $1 is the
 * tenant id in every query/join/subquery (explicit
 * tenant_id = $1 defence in depth on top of withTenant RLS),
 * timestamps AT TIME ZONE 'UTC' (Prisma TIMESTAMP(3)
 * wall-time-as-UTC on any host TZ). Enum columns are read
 * ::text; TaskStatus 'in progress' (DB value) is mapped back to
 * the Prisma enum name 'in_progress'.
 *
 * Ordering where Prisma leaves it unspecified (salaryStructures
 * take:1, bankAccounts, weeklyOffs, reports): deterministic
 * id ASC — it can only order rows Prisma's order leaves
 * unspecified. Lists with a Prisma order keep it plus an id ASC
 * tiebreaker.
 *
 * Failure contract: errors surface; no silent Prisma fallback.
 * Selection lives in HrSelfServiceService via ClosureFlagsService
 * ('hr-self-service.reads', registry entry lands in the
 * integration packet); this repository is flag-agnostic.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}
function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

/** Employee scalars, same column list as employees repository. */
const EMPLOYEE_COLUMNS = [
  'e.tenant_id AS "tenantId"',
  'e.id',
  'e."betterAuthUserId"',
  'e."employeeId"',
  'e."departmentId"',
  'e."designationId"',
  'e."accessPresetId"',
  'e."reportingToId"',
  'e."employmentType"::text AS "employmentType"',
  'e.status::text AS status',
  `(e."joiningDate" AT TIME ZONE 'UTC') AS "joiningDate"`,
  `(e."exitDate" AT TIME ZONE 'UTC') AS "exitDate"`,
  'e.salary::text AS salary',
  'e."bankAccountNo"',
  'e."bankName"',
  'e."profilePictureUrl"',
  'e.notes',
  `(e."dateOfBirth" AT TIME ZONE 'UTC') AS "dateOfBirth"`,
  'e.gender::text AS gender',
  'e.nationality',
  'e."nidNumber"',
  'e."presentAddress"',
  'e."permanentAddress"',
  'e."emergencyContactName"',
  'e."emergencyContactPhone"',
  'e."emergencyContactRelation"',
  `(e."confirmationDate" AT TIME ZONE 'UTC') AS "confirmationDate"`,
  'e."exitReason"',
  'e."attendanceMethod"::text AS "attendanceMethod"',
  `(e."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(e."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

const BANK_ACCOUNT_COLUMNS = [
  'tenant_id AS "tenantId"',
  'id',
  '"employeeId"',
  '"bankName"',
  '"branchName"',
  '"accountName"',
  '"accountNumber"',
  '"accountType"::text AS "accountType"',
  '"routingNumber"',
  '"isPrimary"',
  '"verificationStatus"::text AS "verificationStatus"',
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

export interface SelfEmployeeRead {
  employee: Record<string, unknown>;
  displays: Map<string, ProfileDisplay>;
}

export interface PerformanceInputs {
  // Audit P1: per-status DB aggregate + only the 10 recent rows,
  // never every assigned order.
  orderStatusGroups: Array<{
    statusName: string | null;
    count: number;
    totalSum: string | number;
  }>;
  recentOrders: Array<Record<string, any>>;
  assignedLeads: number;
  convertedLeads: number;
  tasks: Array<Record<string, any>>;
  attendanceDays: Array<{ status: string; workedMinutes: number | null }>;
  commissions: Array<{ amount: string; createdAt: Date }>;
  earnings: Array<{ amount: string }>;
  latestPayslip: {
    periodKey: string | null;
    netPay: string;
    status: string;
    paidAt: Date | null;
  } | null;
  pendingLeaveCount: number;
}

export class HrSelfServiceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * resolveEmployee read: employee by central link id with the
   * exact Prisma includes, plus profile displays for
   * self/manager/reports — one read-only tenant transaction.
   * Returns null when no employee is linked (service throws the
   * identical 404). Include key order matches Prisma:
   * department, designation, reportingTo, salaryStructures,
   * bankAccounts, weeklyOffs, reports.
   */
  async resolveEmployee(
    tenantId: string,
    linkId: string,
  ): Promise<SelfEmployeeRead | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${EMPLOYEE_COLUMNS}, ` +
            `d.id AS "dept__id", d.tenant_id AS "dept__tenantId", ` +
            `d.name AS "dept__name", d.slug AS "dept__slug", ` +
            `d.description AS "dept__description", ` +
            `d."isActive" AS "dept__isActive", ` +
            `(d."createdAt" AT TIME ZONE 'UTC') AS "dept__createdAt", ` +
            `(d."updatedAt" AT TIME ZONE 'UTC') AS "dept__updatedAt", ` +
            `g.id AS "desig__id", g.tenant_id AS "desig__tenantId", ` +
            `g.name AS "desig__name", g.slug AS "desig__slug", ` +
            `g.level AS "desig__level", g."isActive" AS "desig__isActive", ` +
            `(g."createdAt" AT TIME ZONE 'UTC') AS "desig__createdAt", ` +
            `(g."updatedAt" AT TIME ZONE 'UTC') AS "desig__updatedAt", ` +
            `r."employeeId" AS "mgr__employeeId", ` +
            `r."betterAuthUserId" AS "mgr__betterAuthUserId" ` +
            `FROM "Employee" e ` +
            `LEFT JOIN "Department" d ON d.id = e."departmentId" ` +
            `AND d.tenant_id = $1 ` +
            `LEFT JOIN "Designation" g ON g.id = e."designationId" ` +
            `AND g.tenant_id = $1 ` +
            `LEFT JOIN "Employee" r ON r.id = e."reportingToId" ` +
            `AND r.tenant_id = $1 ` +
            `WHERE e.tenant_id = $1 AND e."betterAuthUserId" = $2 LIMIT 1`,
          [tenantId, linkId],
        );
        if (rows.length === 0) return null;
        const row = rows[0];
        const employeeId = row.id as string;

        const salaryRows = await tx.query(
          `SELECT ${SALARY_STRUCTURE_COLUMNS} FROM "SalaryStructure" ` +
            `WHERE tenant_id = $1 AND "employeeId" = $2 AND "isActive" = $3 ` +
            `ORDER BY id ASC LIMIT 1`,
          [tenantId, employeeId, true],
        );
        const bankRows = await tx.query(
          `SELECT ${BANK_ACCOUNT_COLUMNS} FROM "EmployeeBankAccount" ` +
            `WHERE tenant_id = $1 AND "employeeId" = $2 ORDER BY id ASC`,
          [tenantId, employeeId],
        );
        const weeklyOffRows = await tx.query(
          `SELECT tenant_id AS "tenantId", id, "employeeId", "dayOfWeek", ` +
            `("effectiveFrom" AT TIME ZONE 'UTC') AS "effectiveFrom", ` +
            `("effectiveTo" AT TIME ZONE 'UTC') AS "effectiveTo", ` +
            `"createdById", note, ` +
            `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
            `FROM "WeeklyOff" WHERE tenant_id = $1 AND "employeeId" = $2 ` +
            `AND "effectiveTo" IS NULL ORDER BY id ASC`,
          [tenantId, employeeId],
        );
        const reportRows = await tx.query(
          `SELECT rep.id, rep."employeeId", rep.status::text AS status, ` +
            `rep."betterAuthUserId", g.name AS "desig__name", ` +
            `g.id AS "desig__id" ` +
            `FROM "Employee" rep ` +
            `LEFT JOIN "Designation" g ON g.id = rep."designationId" ` +
            `AND g.tenant_id = $1 ` +
            `WHERE rep.tenant_id = $1 AND rep."reportingToId" = $2 ` +
            `ORDER BY rep.id ASC`,
          [tenantId, employeeId],
        );

        const department =
          row.dept__id === null || row.dept__id === undefined
            ? null
            : {
                tenantId: row.dept__tenantId as string,
                id: row.dept__id as string,
                name: row.dept__name as string,
                slug: row.dept__slug as string,
                description: row.dept__description as string | null,
                isActive: row.dept__isActive as boolean,
                createdAt: toDate(row.dept__createdAt),
                updatedAt: toDate(row.dept__updatedAt),
              };
        const designation =
          row.desig__id === null || row.desig__id === undefined
            ? null
            : {
                tenantId: row.desig__tenantId as string,
                id: row.desig__id as string,
                name: row.desig__name as string,
                slug: row.desig__slug as string,
                level: row.desig__level as number,
                isActive: row.desig__isActive as boolean,
                createdAt: toDate(row.desig__createdAt),
                updatedAt: toDate(row.desig__updatedAt),
              };
        const reportingTo =
          row.mgr__employeeId === null || row.mgr__employeeId === undefined
            ? null
            : {
                employeeId: row.mgr__employeeId as string,
                betterAuthUserId: row.mgr__betterAuthUserId as string,
              };
        const reports = reportRows.map((rep) => ({
          id: rep.id as string,
          employeeId: rep.employeeId as string,
          status: rep.status as string,
          betterAuthUserId: rep.betterAuthUserId as string,
          designation:
            rep.desig__id === null || rep.desig__id === undefined
              ? null
              : { name: rep.desig__name as string },
        }));

        const centralIds = [
          ...new Set(
            [
              row.betterAuthUserId as string,
              reportingTo?.betterAuthUserId,
              ...reports.map((r) => r.betterAuthUserId),
            ].filter((v): v is string => !!v),
          ),
        ];
        const displays = new Map<string, ProfileDisplay>();
        if (centralIds.length > 0) {
          const profileRows = await tx.query(
            `SELECT "betterAuthUserId", "firstName", "lastName", email ` +
              `FROM "User" WHERE tenant_id = $1 ` +
              `AND "betterAuthUserId" = ANY($2::text[])`,
            [tenantId, centralIds],
          );
          for (const p of profileRows) {
            if (!p.betterAuthUserId) continue;
            displays.set(p.betterAuthUserId as string, {
              centralUserId: p.betterAuthUserId as string,
              name: `${p.firstName ?? ''} ${p.lastName ?? ''}`.trim(),
              email: (p.email as string) ?? '',
            });
          }
        }

        return {
          employee: {
            ...mapEmployeeRow(row),
            department,
            designation,
            reportingTo,
            salaryStructures: salaryRows.map(mapSalaryStructureRow),
            bankAccounts: bankRows.map(mapEmployeeBankAccountRow),
            weeklyOffs: weeklyOffRows.map((w) => ({
              tenantId: w.tenantId as string,
              id: w.id as string,
              employeeId: w.employeeId as string,
              dayOfWeek: w.dayOfWeek as number,
              effectiveFrom: toDate(w.effectiveFrom),
              effectiveTo: toDateOrNull(w.effectiveTo),
              createdById: w.createdById as string | null,
              note: w.note as string | null,
              createdAt: toDate(w.createdAt),
              updatedAt: toDate(w.updatedAt),
            })),
            reports,
          },
          displays,
        };
      },
      READ_OPTIONS,
    );
  }

  /** getProfile select: { id, username, phoneNumber } exactly. */
  async userProfileForProfile(
    tenantId: string,
    linkId: string,
  ): Promise<{ id: string; username: string; phoneNumber: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id, username, "phoneNumber" FROM "User" ` +
            `WHERE tenant_id = $1 AND "betterAuthUserId" = $2 LIMIT 1`,
          [tenantId, linkId],
        );
        return rows.length === 0
          ? null
          : {
              id: rows[0].id as string,
              username: rows[0].username as string,
              phoneNumber: rows[0].phoneNumber as string,
            };
      },
      READ_OPTIONS,
    );
  }

  /** getPerformance select: { id, username } exactly. */
  async userProfileForPerformance(
    tenantId: string,
    linkId: string,
  ): Promise<{ id: string; username: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id, username FROM "User" ` +
            `WHERE tenant_id = $1 AND "betterAuthUserId" = $2 LIMIT 1`,
          [tenantId, linkId],
        );
        return rows.length === 0
          ? null
          : {
              id: rows[0].id as string,
              username: rows[0].username as string,
            };
      },
      READ_OPTIONS,
    );
  }

  /**
   * getPerformance aggregate inputs in one read-only tx. Only the
   * fields the service aggregation reads; shapes mirror the
   * Prisma selects/includes (order status/customer nested,
   * money ::text for the existing Number() aggregation).
   * leaveBalances stays delegated to HrLeaveService (its own
   * closure) exactly as on the Prisma path.
   */
  async performanceInputs(
    tenantId: string,
    employeeId: string,
    userProfile: { id: string; username: string } | null,
    startOfMonth: Date,
  ): Promise<PerformanceInputs> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        let orderStatusGroups: PerformanceInputs['orderStatusGroups'] = [];
        let recentOrders: Array<Record<string, any>> = [];
        let assignedLeads = 0;
        let convertedLeads = 0;
        let tasks: Array<Record<string, any>> = [];
        if (userProfile) {
          const groupRows = await tx.query(
            `SELECT s.name AS "statusName", count(*)::text AS count, ` +
              `COALESCE(sum(o.total), 0)::text AS "totalSum" ` +
              `FROM "Order" o ` +
              `LEFT JOIN "OrderStatus" s ON s.id = o."statusId" ` +
              `AND s.tenant_id = $1 ` +
              `WHERE o.tenant_id = $1 AND o."assignedToId" = $2 ` +
              `AND o."trashedAt" IS NULL ` +
              `GROUP BY s.name`,
            [tenantId, userProfile.id],
          );
          orderStatusGroups = groupRows.map((g) => ({
            statusName: (g.statusName as string | null) ?? null,
            count: Number(g.count ?? 0),
            totalSum: g.totalSum as string,
          }));
          const orderRows = await tx.query(
            `SELECT o.id, o."displayId", o.total::text AS total, ` +
              `o."guestName", o."guestPhone", ` +
              `(o."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
              `s.id AS "status__id", s.name AS "status__name", ` +
              `s.color AS "status__color", ` +
              `c.id AS "customer__id", c.name AS "customer__name", ` +
              `c.phone AS "customer__phone" ` +
              `FROM "Order" o ` +
              `LEFT JOIN "OrderStatus" s ON s.id = o."statusId" ` +
              `AND s.tenant_id = $1 ` +
              `LEFT JOIN "CustomerProfile" c ON c.id = o."customerId" ` +
              `AND c.tenant_id = $1 ` +
              `WHERE o.tenant_id = $1 AND o."assignedToId" = $2 ` +
              `AND o."trashedAt" IS NULL ` +
              `ORDER BY o."createdAt" DESC, o.id ASC LIMIT 10`,
            [tenantId, userProfile.id],
          );
          recentOrders = orderRows.map((o) => ({
            id: o.id,
            displayId: o.displayId,
            total: o.total,
            guestName: o.guestName,
            guestPhone: o.guestPhone,
            createdAt: toDate(o.createdAt),
            status:
              o.status__id === null || o.status__id === undefined
                ? null
                : { id: o.status__id, name: o.status__name, color: o.status__color },
            customer:
              o.customer__id === null || o.customer__id === undefined
                ? null
                : { name: o.customer__name, phone: o.customer__phone },
          }));
          const leadRows = await tx.query(
            `SELECT ` +
              `(SELECT count(*)::text FROM "CheckoutLead" ` +
              `WHERE tenant_id = $1 AND "assignedToId" = $2) AS assigned, ` +
              `(SELECT count(*)::text FROM "CheckoutLead" ` +
              `WHERE tenant_id = $1 AND "convertedById" = $2) AS converted`,
            [tenantId, userProfile.id],
          );
          assignedLeads = Number(leadRows[0]?.assigned ?? 0);
          convertedLeads = Number(leadRows[0]?.converted ?? 0);

          const taskRows = await tx.query(
            `SELECT id, "displayId", title, status::text AS status, ` +
              `priority::text AS priority, ` +
              `("dueDate" AT TIME ZONE 'UTC') AS "dueDate", ` +
              `("createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
              `FROM "Task" WHERE tenant_id = $1 AND ` +
              `(assignee = $2 OR assignee = $3 OR "createdById" = $3) ` +
              `ORDER BY "createdAt" DESC, id ASC LIMIT 10`,
            [tenantId, userProfile.username, userProfile.id],
          );
          tasks = taskRows.map((t) => ({
            id: t.id,
            displayId: t.displayId,
            title: t.title,
            // DB enum value 'in progress' -> Prisma enum name.
            status: t.status === 'in progress' ? 'in_progress' : t.status,
            priority: t.priority,
            dueDate: toDateOrNull(t.dueDate),
            createdAt: toDate(t.createdAt),
          }));
        }

        const attendanceRows = await tx.query(
          `SELECT status::text AS status, "workedMinutes" ` +
            `FROM "AttendanceDay" WHERE tenant_id = $1 ` +
            `AND "employeeId" = $2 AND date >= $3::timestamp`,
          [tenantId, employeeId, startOfMonth.toISOString()],
        );
        const commissionRows = await tx.query(
          `SELECT amount::text AS amount, ` +
            `("createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
            `FROM "CommissionEarning" WHERE tenant_id = $1 ` +
            `AND "employeeId" = $2 AND status::text IN ($3, $4)`,
          [tenantId, employeeId, 'approved', 'paid'],
        );
        const earningRows = await tx.query(
          `SELECT amount::text AS amount FROM "EmployeeEarning" ` +
            `WHERE tenant_id = $1 AND "employeeId" = $2 ` +
            `AND status::text IN ($3, $4)`,
          [tenantId, employeeId, 'approved', 'paid'],
        );
        const payslipRows = await tx.query(
          `SELECT "periodKey", "netPay"::text AS "netPay", ` +
            `status::text AS status, ` +
            `("paidAt" AT TIME ZONE 'UTC') AS "paidAt" ` +
            `FROM "Payslip" WHERE tenant_id = $1 AND "employeeId" = $2 ` +
            `ORDER BY "periodStart" DESC, id ASC LIMIT 1`,
          [tenantId, employeeId],
        );
        const leaveRows = await tx.query(
          `SELECT count(*)::text AS total FROM "LeaveRequest" ` +
            `WHERE tenant_id = $1 AND "employeeId" = $2 ` +
            `AND status::text = $3`,
          [tenantId, employeeId, 'pending'],
        );

        return {
          orderStatusGroups,
          recentOrders,
          assignedLeads,
          convertedLeads,
          tasks,
          attendanceDays: attendanceRows.map((d) => ({
            status: d.status as string,
            workedMinutes: d.workedMinutes as number | null,
          })),
          commissions: commissionRows.map((c) => ({
            amount: c.amount as string,
            createdAt: toDate(c.createdAt),
          })),
          earnings: earningRows.map((e) => ({ amount: e.amount as string })),
          latestPayslip:
            payslipRows.length === 0
              ? null
              : {
                  periodKey: payslipRows[0].periodKey as string | null,
                  netPay: payslipRows[0].netPay as string,
                  status: payslipRows[0].status as string,
                  paidAt: toDateOrNull(payslipRows[0].paidAt),
                },
          pendingLeaveCount: Number(leaveRows[0]?.total ?? 0),
        };
      },
      READ_OPTIONS,
    );
  }
}
