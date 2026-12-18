import {
  getTenantContext,
  requireTenantId,
  tenantCompound,
} from '../tenancy/tenant-context';
import {
  Inject,
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  AttendanceMethod,
  AttendanceModeSetting,
  EmployeeStatus,
  Prisma,
  EmploymentHistoryField,
  UserPermissionOverride,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  CentralAuthClient,
  mapOrgRoleToUserRole,
  mapUserRoleToOrgRole,
} from '../auth/central-auth.client';
import { loadProfileDisplays } from '../common/identity/profile-display';
import { CreateEmployeeDto } from './dto/create-employee.dto';
import { UpdateEmployeeDto } from './dto/update-employee.dto';
import { CreateBankAccountDto } from './dto/create-bank-account.dto';
import { UpdateBankAccountDto } from './dto/update-bank-account.dto';
import { toDhakaDateOnly, dhakaDateParts } from '../common/utils/dhaka-time';
import { assertNoEscalation } from '../common/permissions/no-escalation';
import { sanitizePermissions } from '../common/permissions/effective-permissions';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import {
  EmployeesDrizzleRepository,
  employeesDrizzleWrite,
  EMPLOYEE_UPDATE_FIELDS,
  type EmployeeShiftPlan,
} from './employees-drizzle.repository';
import {
  EmployeesAttendanceMethodGateDrizzleRepository,
  selectEmployeesAttendanceMethodGate,
} from './employees-attendance-method-gate-drizzle.repository';
import {
  EmployeesEmployeeExistenceDrizzleRepository,
  selectEmployeesEmployeeExistence,
} from './employees-employee-existence-drizzle.repository';
import {
  EmployeesDefaultPresetResolutionDrizzleRepository,
  selectEmployeesDefaultPresetResolution,
} from './employees-default-preset-resolution-drizzle.repository';

const TERMINAL_STATUSES: EmployeeStatus[] = ['terminated', 'resigned'];

const EMPLOYEE_STATUS_TRANSITIONS: Record<EmployeeStatus, EmployeeStatus[]> = {
  active: ['inactive', 'on_leave', 'suspended', 'terminated', 'resigned'],
  inactive: ['active', 'on_leave', 'suspended', 'terminated', 'resigned'],
  on_leave: ['terminated', 'resigned', 'active', 'inactive', 'suspended'],
  suspended: ['active', 'on_leave'],
  terminated: ['active'],
  resigned: ['active'],
};

// G-19 audit grouping: personal fields (identity) and employment fields
// (tenure) that are NOT already covered by the dedicated status / department /
// designation / reporting_manager / employment_type rows.
const AUDIT_FIELD_GROUPS: {
  field: EmploymentHistoryField;
  keys: string[];
}[] = [
  {
    field: 'personalInformation',
    keys: [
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
    ],
  },
  {
    field: 'employmentInformation',
    keys: ['joiningDate', 'exitDate'],
  },
];

const AUDIT_KEYS = AUDIT_FIELD_GROUPS.flatMap((g) => g.keys);

const BANK_SNAPSHOT_KEYS = [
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
] as const;

// Models whose presence of any row for an employee blocks hard deletion
// (G-07): the employee must be archived instead.
const DELETE_GUARD_MODELS = [
  'payslip',
  'salaryStructure',
  'employeeEarning',
  'employeeDeduction',
  'commissionRule',
  'commissionEarning',
  'leaveRequest',
  'attendanceDay',
  'employeeBankAccount',
  'employmentHistory',
  'weeklyOff',
] as const;

function serializeScalar(v: unknown): string | null {
  if (v == null) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v);
}

function pickRecord(obj: Record<string, unknown>, keys: string[]) {
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    if (k in obj) out[k] = obj[k];
  }
  return out;
}

function bankSnapshot(obj: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of BANK_SNAPSHOT_KEYS) {
    if (obj[k] !== undefined) out[k] = obj[k];
  }
  return out;
}

export interface EmployeeListQuery {
  page?: number;
  perPage?: number;
  status?: string;
  departmentId?: string;
  designationId?: string;
  reportingToId?: string;
  attendanceMethod?: string;
  search?: string;
  sortBy?: 'createdAt' | 'joiningDate' | 'employeeId' | 'name';
  sortOrder?: 'asc' | 'desc';
}

const EMPLOYEE_DETAIL_INCLUDE: Prisma.EmployeeInclude = {
  department: { select: { id: true, name: true, slug: true } },
  designation: { select: { id: true, name: true, slug: true, level: true } },
  // Preset permissions + custom access ride along so the HR edit dialog can
  // render the effective access (preset + adds - removes) without a second
  // fetch. Custom access is HR-only data; this include serves findOne only.
  accessPreset: { select: { id: true, name: true, permissions: true } },
  reportingTo: {
    select: {
      id: true,
      employeeId: true,
      betterAuthUserId: true,
    },
  },
  bankAccounts: {
    orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
  },
  salaryStructures: {
    orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
  },
};

// The `betterAuthUser` key in employee responses is a COMPATIBILITY shape
// (the admin HR dialog / my-profile / commissions read .name/.email/.role
// and .override_permissions/.denied_permissions off it). Identity collapse
// (2026-12-07): the tenant Better Auth row is deleted, so the key is now
// assembled from the thin UserProfile (name/email) + UserPermissionOverride
// (custom access) + central org membership (role). `image` is gone —
// callers use Employee.profilePictureUrl for avatars.

/**
 * Id of the seeded system preset assigned to a hire when HR does not pick one.
 * Matches the row inserted by migration
 * 20261005120000_consolidate_manager_into_employee.
 */
export const DEFAULT_ACCESS_PRESET_ID = 'system-preset-manager';

@Injectable()
export class EmployeesService {
  private readonly drizzleReads?: EmployeesDrizzleRepository;
  private readonly attendanceMethodGateRepo?: EmployeesAttendanceMethodGateDrizzleRepository;
  private readonly employeeExistenceRepo?: EmployeesEmployeeExistenceDrizzleRepository;
  private readonly defaultPresetResolutionRepo?: EmployeesDefaultPresetResolutionDrizzleRepository;

  constructor(
    private prisma: PrismaService,
    // Central auth client (global module). @Optional so unit tests that
    // construct the service by hand keep working; in central-ba mode it
    // MUST be present (Nest injects it from CentralAuthModule).
    @Optional()
    private readonly centralAuth?: CentralAuthClient,
    // DatabaseService and ClosureFlagsService are optional so existing
    // tests and any boot without those modules keep working on the
    // Prisma path (fail-to-Prisma). EmployeesModule imports both;
    // construction never connects (lazy pool), so flag-off boot is
    // unchanged.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new EmployeesDrizzleRepository(database)
      : undefined;
    this.attendanceMethodGateRepo = database
      ? new EmployeesAttendanceMethodGateDrizzleRepository(database)
      : undefined;
    this.employeeExistenceRepo = database
      ? new EmployeesEmployeeExistenceDrizzleRepository(database)
      : undefined;
    this.defaultPresetResolutionRepo = database
      ? new EmployeesDefaultPresetResolutionDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (designations pattern): the closure-flag
   * system is the only enable path — 'employees.reads' via
   * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_EMPLOYEES_READS (+ optional
   * tenant cohort), gated by the DRIZZLE_DATABASE_ENABLED master
   * switch. Anything else — flags unwired, default off, master off,
   * cohort mismatch — is the Prisma path. Rollback is flipping the
   * closure flag off. The flag must stay OFF until the DEC-22
   * golden proof passes, including Decimal salary/salary-structure
   * equivalence (money handling is prep-only, not finalised — see
   * employees-drizzle.repository.ts).
   *
   * The cohort check uses the tenant from request context when one
   * is present (cohort configured + no tenant = off, per closure-flag
   * semantics); requireTenantId() runs only once Drizzle is selected,
   * for the query itself, so the Prisma path never gains a tenant-
   * context requirement it did not have. Enabled but no
   * DatabaseService wired is a misconfiguration and throws — silently
   * serving Prisma would mask it, and a Drizzle error likewise
   * surfaces instead of falling back. Only the Employee row/include
   * read flips: identity assembly (attachIdentity/attachIdentities)
   * and all writes stay exactly as they are; remove() only inherits
   * the flipped findOne.
   */
  private drizzleRead(): {
    repository: EmployeesDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('employees.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "employees.reads" is enabled but DatabaseService ' +
          'is not wired into EmployeesModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet19c): 'employees.writes'
   * only, safe non-salary-money writes (conditional update
   * without salary/bank/custom-access legs, remove guard +
   * delete). Create, salary/bank/custom-access and all
   * bank-account mutations stay Prisma even with the closure
   * enabled — see repository header. Registry entry + env
   * companions land in the packet19 integration packet;
   * defaults off (fail-to-Prisma) until then.
   */
  private drizzleWrite() {
    return employeesDrizzleWrite(this.drizzleReads, this.flags);
  }

  /** Central client or a fail-closed 503 (central mode without the client). */
  private requireCentralAuth(): CentralAuthClient {
    if (!this.centralAuth) {
      throw new ServiceUnavailableException(
        'Central auth client is not configured',
      );
    }
    return this.centralAuth;
  }

  /**
   * Bulk member roles (central user id → org role), fail-SOFT for display
   * purposes: a list/detail read must not 500 when the auth service is
   * briefly unreachable — the role degrades to the fallback below and
   * the guard (which fails closed) has already admitted the caller.
   * Access DECISIONS (hire demotion, removal) use the fail-closed
   * single-row lookup instead.
   */
  private async listMemberRolesSafe(): Promise<Map<string, string>> {
    try {
      const client = this.requireCentralAuth();
      const members = await client.listOrganizationMembersInternal(
        client.resolveTenantIdForOrg(),
      );
      return new Map(members.map((m) => [m.userId, m.role] as const));
    } catch {
      return new Map();
    }
  }

  /** One employee's identity parts, batched where the caller has many. */
  private async loadIdentityParts(centralIds: string[]) {
    // Packet14: profile displays + overrides dual-path under
    // 'employees.reads' (central role resolution unchanged).
    const drizzle = this.drizzleRead();
    const loadDb = async () => {
      if (drizzle) {
        const parts = await drizzle.repository.identityParts(
          drizzle.tenantId,
          centralIds,
        );
        const profiles = new Map<
          string,
          { centralUserId: string; name: string; email: string }
        >();
        for (const row of parts.profiles) {
          if (!row.betterAuthUserId) continue;
          profiles.set(row.betterAuthUserId, {
            centralUserId: row.betterAuthUserId,
            name: `${row.firstName ?? ''} ${row.lastName ?? ''}`.trim(),
            email: row.email ?? '',
          });
        }
        return {
          profiles,
          overrides: parts.overrides as UserPermissionOverride[],
        };
      }
      const [profiles, overrides] = await Promise.all([
        loadProfileDisplays(this.prisma, centralIds),
        centralIds.length
          ? this.prisma.userPermissionOverride.findMany({
              where: { betterAuthUserId: { in: centralIds } },
            })
          : Promise.resolve([] as UserPermissionOverride[]),
      ]);
      return { profiles, overrides };
    };
    const [{ profiles, overrides }, memberRoles] = await Promise.all([
      loadDb(),
      this.listMemberRolesSafe(),
    ]);
    return {
      profiles,
      overrideById: new Map(overrides.map((o) => [o.betterAuthUserId, o])),
      memberRoles,
    };
  }

  private identityShape(
    centralId: string,
    parts: Awaited<ReturnType<EmployeesService['loadIdentityParts']>>,
    fallback?: { name?: string; email?: string },
  ) {
    const profile = parts.profiles.get(centralId);
    const overrides = parts.overrideById.get(centralId);
    const orgRole = parts.memberRoles.get(centralId);
    return {
      id: centralId,
      name: profile?.name || fallback?.name || '',
      email: profile?.email || fallback?.email || '',
      // An Employee row proves employment; when the membership is
      // missing (revoked) the role degrades to 'employee', not
      // 'customer' — the row, not the membership, is the employment fact.
      role: (orgRole ? mapOrgRoleToUserRole(orgRole) : null) ?? 'employee',
      override_permissions: overrides?.overridePermissions ?? [],
      denied_permissions: overrides?.deniedPermissions ?? [],
    };
  }

  /** Attach the `betterAuthUser` compatibility shape to one employee row. */
  private async attachIdentity<T extends { betterAuthUserId: string }>(
    employee: T,
    fallback?: { name?: string; email?: string },
  ) {
    const parts = await this.loadIdentityParts([employee.betterAuthUserId]);
    const reportingTo: any = (employee as any).reportingTo;
    const reportingName = reportingTo
      ? (parts.profiles.get(reportingTo.betterAuthUserId)?.name ?? '')
      : '';
    return {
      ...employee,
      ...(reportingTo
        ? {
            reportingTo: {
              ...reportingTo,
              betterAuthUser: { name: reportingName },
            },
          }
        : {}),
      betterAuthUser: this.identityShape(
        employee.betterAuthUserId,
        parts,
        fallback,
      ),
    };
  }

  /** Attach the `betterAuthUser` compatibility shape to a page of rows. */
  private async attachIdentities<T extends { betterAuthUserId: string }>(
    employees: T[],
  ) {
    if (employees.length === 0) return employees as any[];
    const parts = await this.loadIdentityParts(
      employees.map((e) => e.betterAuthUserId),
    );
    return employees.map((employee) => {
      const reportingTo: any = (employee as any).reportingTo;
      const reportingName = reportingTo
        ? (parts.profiles.get(reportingTo.betterAuthUserId)?.name ?? '')
        : '';
      return {
        ...employee,
        ...(reportingTo
          ? {
              reportingTo: {
                ...reportingTo,
                betterAuthUser: { name: reportingName },
              },
            }
          : {}),
        betterAuthUser: this.identityShape(employee.betterAuthUserId, parts),
      };
    });
  }

  /**
   * The preset assigned to a hire when HR does not pick one.
   *
   * Prefers the seeded system "Manager" preset. Returns undefined when it is
   * absent — e.g. a database created before the migration ran — in which case
   * the employee is created exactly as before rather than failing.
   */
  private async resolveDefaultPresetId(): Promise<string | undefined> {
    // Packet61-B dual-path ('employees.default-preset-
    // resolution', flag OFF = exact Prisma legs below):
    // the two id-only probes only; every create leg it
    // feeds stays shared/Prisma on both paths.
    // Context-less stays Prisma; enabled-but-unwired
    // throws. See employees-default-preset-resolution-
    // drizzle.repository.ts.
    const drizzle = selectEmployeesDefaultPresetResolution(
      this.flags,
      this.defaultPresetResolutionRepo,
    );
    // Packet62-G shadow (OFF): id-only resolution dual-read
    // compare ({ id } snapshot, null = unresolved);
    // employee create legs never dual-executed.
    const prismaLeg = async (): Promise<{ id: string | null }> => {
      const legacy = await this.prisma.accessPreset.findFirst({
        where: { id: DEFAULT_ACCESS_PRESET_ID },
        select: { id: true },
      });
      if (legacy) return { id: legacy.id };
      // SaaS: the fixed id above only exists on single-tenant
      // installs, and a shared PK cannot repeat per tenant. New
      // tenants get their own system "Manager" row (auto id);
      // resolve it by name, RLS-scoped to the tenant.
      const manager = await this.prisma.accessPreset.findFirst({
        where: { isSystem: true, name: 'Manager' },
        select: { id: true },
      });
      return { id: manager?.id ?? null };
    };
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.defaultPresetResolutionRepo;
    const resolved = drizzle
      ? {
          id:
            (await drizzle.repository.resolveDefaultPresetId(
              drizzle.tenantId,
              DEFAULT_ACCESS_PRESET_ID,
            )) ?? null,
        }
      : ((await shadowReadOrNull(
          this.shadow,
          'employees.default-preset-resolution',
          tenantId,
          prismaLeg,
          repo && tenantId
            ? async () => ({
                id:
                  (await repo.resolveDefaultPresetId(
                    tenantId,
                    DEFAULT_ACCESS_PRESET_ID,
                  )) ?? null,
              })
            : null,
        )) ?? (await prismaLeg()));
    return resolved.id ?? undefined;
  }

  async findAll(query: EmployeeListQuery = {}) {
    const page = query.page ?? 1;
    const perPage = Math.min(
      100,
      Math.max(1, Math.floor(query.perPage ?? 20) || 20),
    );
    const drizzle = this.drizzleRead();
    if (drizzle) {
      const { data, meta } = await drizzle.repository.findAll(
        drizzle.tenantId,
        { ...query, page, perPage },
      );
      return { data: await this.attachIdentities(data), meta };
    }
    // Packet46-G shadow dual-read (employees.reads), OFF default;
    // compares pre-identity {data,meta}; salary/bank writes and
    // identity assembly are never shadowed/dual-executed.
    const prismaRead = async () => {
      const where: any = {};
      if (query.status) where.status = query.status;
      if (query.departmentId) where.departmentId = query.departmentId;
      if (query.designationId) where.designationId = query.designationId;
      if (query.reportingToId) where.reportingToId = query.reportingToId;
      if (query.attendanceMethod)
        where.attendanceMethod = query.attendanceMethod;
      if (query.search) {
        // Names/emails live on UserProfile now — resolve the matching
        // central ids among THIS tenant's employees first (staff-bounded),
        // then filter on the scalar. The old query filtered through the
        // deleted betterAuthUser relation.
        const staffIds = await this.prisma.employee.findMany({
          select: { betterAuthUserId: true },
        });
        const matching = await this.prisma.userProfile.findMany({
          where: {
            betterAuthUserId: {
              in: staffIds.map((e) => e.betterAuthUserId),
            },
            OR: [
              { firstName: { contains: query.search, mode: 'insensitive' } },
              { lastName: { contains: query.search, mode: 'insensitive' } },
              { email: { contains: query.search, mode: 'insensitive' } },
            ],
          },
          select: { betterAuthUserId: true },
        });
        where.OR = [
          { employeeId: { contains: query.search, mode: 'insensitive' } },
          {
            betterAuthUserId: {
              in: matching
                .map((m) => m.betterAuthUserId)
                .filter((v): v is string => !!v),
            },
          },
        ];
      }

      const sortDir =
        query.sortOrder === 'asc' ? ('asc' as const) : ('desc' as const);
      let orderBy: Prisma.EmployeeOrderByWithRelationInput;
      switch (query.sortBy) {
        case 'joiningDate':
          orderBy = { joiningDate: sortDir };
          break;
        case 'employeeId':
          orderBy = { employeeId: sortDir };
          break;
        // NOTE (identity collapse): name lives on UserProfile, not on the
        // Employee row — a DB sort by name is no longer possible. Fall
        // back to createdAt; the page still carries the resolved names.
        case 'name':
        default:
          orderBy = { createdAt: sortDir };
          break;
      }

      const [data, total] = await Promise.all([
        this.prisma.employee.findMany({
          where,
          skip: (page - 1) * perPage,
          take: perPage,
          orderBy,
          include: {
            department: { select: { id: true, name: true, slug: true } },
            designation: {
              select: { id: true, name: true, slug: true, level: true },
            },
            // Preset permissions + custom access ride along so the HR edit dialog can
            // render the effective access (preset + adds - removes) without a second
            // fetch. Custom access is HR-only data; this include serves findOne only.
            accessPreset: {
              select: { id: true, name: true, permissions: true },
            },
            reportingTo: {
              select: {
                id: true,
                employeeId: true,
                betterAuthUserId: true,
              },
            },
          },
        }),
        this.prisma.employee.count({ where }),
      ]);

      return {
        data,
        meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
      };
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const { data, meta } = await (shadowReadOrNull(
      this.shadow,
      'employees.reads',
      tenantId,
      prismaRead,
      repo && tenantId
        ? () => repo.findAll(tenantId, { ...query, page, perPage })
        : null,
    ) ?? prismaRead());
    return { data: await this.attachIdentities(data), meta };
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.employee.findFirst({
        where: { id },
        include: EMPLOYEE_DETAIL_INCLUDE,
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const employee = drizzle
      ? await drizzle.repository.findOne(drizzle.tenantId, id)
      : await (shadowReadOrNull(
          this.shadow,
          'employees.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findOne(tenantId, id) : null,
        ) ?? prismaRead());
    if (!employee) throw new NotFoundException('Employee not found');
    return this.attachIdentity(employee);
  }

  // AttendanceSettings (id='global') declares which attendanceMethod values
  // are allowed on employees. mode APP → {APP, NONE}; mode MACHINE →
  // {MACHINE, NONE}; mode BOTH → all three. Rows may not exist yet
  // (singleton not seeded) — treat as APP, the schema default.
  private async validateAttendanceMethod(method?: AttendanceMethod) {
    if (!method) return;
    // Packet53-B dual-path ('employees.attendance-method-gate',
    // flag OFF = exact Prisma leg below): the mode lookup only;
    // gate derivation/messages and every write it gates stay
    // shared/Prisma on both paths. Context-less stays Prisma;
    // enabled-but-unwired throws. See
    // employees-attendance-method-gate-drizzle.repository.ts.
    const drizzle = selectEmployeesAttendanceMethodGate(
      this.flags,
      this.attendanceMethodGateRepo,
    );
    // Packet56-G shadow (OFF): mode-only dual-read compare
    // (Prisma leg projected to {mode}); employee writes the
    // gate guards are never dual-executed.
    const prismaLeg = async (): Promise<{
      mode: 'APP' | 'MACHINE' | 'BOTH';
    } | null> => {
      const row = await this.prisma.attendanceSettings.findFirst({
        where: { id: 'global' },
      });
      return row ? { mode: row.mode } : null;
    };
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.attendanceMethodGateRepo;
    const settings = drizzle
      ? await drizzle.repository.findMode(drizzle.tenantId)
      : ((await shadowReadOrNull(
          this.shadow,
          'employees.attendance-method-gate',
          tenantId,
          prismaLeg,
          repo && tenantId ? () => repo.findMode(tenantId) : null,
        )) ?? (await prismaLeg()));
    const mode: AttendanceModeSetting = settings?.mode ?? 'APP';
    if (mode === 'APP' && method === 'MACHINE') {
      throw new BadRequestException(
        'MACHINE method requires system mode MACHINE or BOTH.',
      );
    }
    if (mode === 'MACHINE' && method === 'APP') {
      throw new BadRequestException(
        'APP method requires system mode APP or BOTH.',
      );
    }
  }

  private async ensureEmployeeExists(id: string) {
    // Packet54-B dual-path ('employees.employee-existence',
    // flag OFF = exact Prisma leg below): the id-only
    // existence read only; the 404 throw and every bank-
    // account leg it gates stay shared/Prisma on both paths.
    // Context-less stays Prisma; enabled-but-unwired throws.
    // See employees-employee-existence-drizzle.repository.ts.
    const drizzle = selectEmployeesEmployeeExistence(
      this.flags,
      this.employeeExistenceRepo,
    );
    // Packet55-G shadow (OFF): id-only existence dual-read
    // compare; employee/bank writes never dual-executed.
    const prismaLeg = () =>
      this.prisma.employee.findFirst({
        where: { id },
        select: { id: true },
      });
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.employeeExistenceRepo;
    const employee = drizzle
      ? await drizzle.repository.findEmployeeId(drizzle.tenantId, id)
      : ((await shadowReadOrNull(
          this.shadow,
          'employees.employee-existence',
          tenantId,
          prismaLeg,
          repo && tenantId ? () => repo.findEmployeeId(tenantId, id) : null,
        )) ?? (await prismaLeg()));
    if (!employee) throw new NotFoundException('Employee not found');
    return employee;
  }

  async create(
    dto: CreateEmployeeDto,
    actorId?: string,
    actorPermissions?: string[],
  ) {
    // The central-user existence check runs against the central service
    // (never the tenant BA rows — they are deleted). The user's name is
    // kept for the bank-account default below.
    const centralUser = await this.requireCentralAuth().getCentralUserById(
      dto.betterAuthUserId,
    );
    if (!centralUser) {
      throw new BadRequestException('Better Auth user not found');
    }
    const baUserName = centralUser.name;

    const existing = await this.prisma.employee.findFirst({
      where: { betterAuthUserId: dto.betterAuthUserId },
    });
    if (existing) throw new ConflictException('User is already an employee');

    await this.validateAttendanceMethod(dto.attendanceMethod);

    if (dto.departmentId) {
      const dept = await this.prisma.department.findFirst({
        where: { id: dto.departmentId },
      });
      if (!dept) throw new NotFoundException('Department not found');
    }
    if (dto.designationId) {
      const desig = await this.prisma.designation.findFirst({
        where: { id: dto.designationId },
      });
      if (!desig) throw new NotFoundException('Designation not found');
    }
    if (dto.accessPresetId) {
      const preset = await this.prisma.accessPreset.findFirst({
        where: { id: dto.accessPresetId },
      });
      if (!preset) throw new NotFoundException('Access preset not found');
      // Preset supremacy: an explicitly requested preset must fit inside
      // the actor's own access (the resolved DEFAULT preset is exempt — it
      // is the owner-approved hiring baseline, not an actor-chosen grant).
      assertNoEscalation(actorPermissions, preset.permissions, 'access preset');
    }
    if (dto.reportingToId) {
      const manager = await this.prisma.employee.findFirst({
        where: { id: dto.reportingToId },
      });
      if (!manager) throw new NotFoundException('Employee not found');
    }

    // An employee with no access preset resolves to ZERO permissions
    // (effective-permissions returns [] when employeeLink.accessPreset is
    // null), so a hire created without one could sign in and see nothing.
    // Fall back to the seeded "Manager" system preset instead, which HR can
    // narrow later — a new hire starts usable and auditable rather than
    // mysteriously powerless.
    const accessPresetId =
      dto.accessPresetId || (await this.resolveDefaultPresetId());

    // Hire demotion, resolved from the CURRENT org membership BEFORE
    // the tx, fail-closed: a cashier / packing_assistant hired as an
    // employee becomes `employee` so the preset governs them;
    // admin/superadmin are exempt (they hold their rights by role, not
    // by preset). A customer being hired has NO membership yet — the
    // hire itself adds it as `employee`. (The old code read the stored
    // profile role, which no longer exists, and skipped the demotion
    // entirely when the profile did not exist yet.)
    {
      const client = this.requireCentralAuth();
      const orgId = client.resolveTenantIdForOrg();
      const currentOrgRole = await client.getMemberRoleInternal(
        orgId,
        dto.betterAuthUserId,
      );
      const ROLE_EXEMPT_FROM_HIRE_DEMOTION = new Set(['admin', 'superadmin']);
      const currentRole = currentOrgRole
        ? mapOrgRoleToUserRole(currentOrgRole)
        : null;
      if (currentOrgRole && !currentRole) {
        throw new BadRequestException(
          'Unknown organization role for this tenant',
        );
      }
      const demote =
        currentRole === null ||
        (currentRole !== 'employee' &&
          !ROLE_EXEMPT_FROM_HIRE_DEMOTION.has(currentRole));
      const newRole = demote ? 'employee' : currentRole;
      const orgRole = mapUserRoleToOrgRole(newRole);
      if (orgRole) {
        await client.updateCentralUser(dto.betterAuthUserId, {
          organizationId: orgId,
          orgRole,
        });
      }
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const counter = await tx.orderCounter.upsert({
        where: {
          tenantId_date_family: tenantCompound({
            date: this.dateStr(),
            family: 'EMP',
          }),
        },
        create: { date: this.dateStr(), family: 'EMP', seq: 1 },
        update: { seq: { increment: 1 } },
      });

      const employeeId = `EMP-${this.dateStr()}-${String(counter.seq).padStart(4, '0')}`;

      // Race guard: two concurrent creates for the same BA user can both pass
      // the pre-check above; the unique betterAuthUserId constraint then fires
      // P2002 — surface as a friendly 409, not a raw Prisma error.
      let employee;
      try {
        employee = await tx.employee.create({
          data: {
            betterAuthUserId: dto.betterAuthUserId,
            employeeId,
            departmentId: dto.departmentId,
            designationId: dto.designationId,
            accessPresetId: accessPresetId,
            reportingToId: dto.reportingToId,
            employmentType: dto.employmentType || 'full_time',
            status: dto.status,
            joiningDate: new Date(dto.joiningDate),
            exitDate: dto.exitDate ? new Date(dto.exitDate) : undefined,
            profilePictureUrl: dto.profilePictureUrl,
            notes: dto.notes,
            dateOfBirth: dto.dateOfBirth
              ? new Date(dto.dateOfBirth)
              : undefined,
            gender: dto.gender,
            nationality: dto.nationality,
            nidNumber: dto.nidNumber,
            presentAddress: dto.presentAddress,
            permanentAddress: dto.permanentAddress,
            emergencyContactName: dto.emergencyContactName,
            emergencyContactPhone: dto.emergencyContactPhone,
            emergencyContactRelation: dto.emergencyContactRelation,
            confirmationDate: dto.confirmationDate
              ? new Date(dto.confirmationDate)
              : undefined,
            exitReason: dto.exitReason,
            attendanceMethod: dto.attendanceMethod,
          },
          include: {
            department: { select: { id: true, name: true, slug: true } },
            designation: {
              select: { id: true, name: true, slug: true, level: true },
            },
            // Preset permissions + custom access ride along so the HR edit dialog can
            // render the effective access (preset + adds - removes) without a second
            // fetch. Custom access is HR-only data; this include serves findOne only.
            accessPreset: {
              select: { id: true, name: true, permissions: true },
            },
          },
        });
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2002') {
          throw new ConflictException('User is already an employee');
        }
        throw err;
      }

      // G-15 nested salary structure: create it as the active window and mirror
      // netSalary onto Employee.salary (the payroll mirror contract).
      let createdStructure: unknown = null;
      if (dto.salaryStructure) {
        const { basicSalary } = dto.salaryStructure;
        const houseAllowance = dto.salaryStructure.houseAllowance ?? 0;
        const medicalAllowance = dto.salaryStructure.medicalAllowance ?? 0;
        const transportAllowance = dto.salaryStructure.transportAllowance ?? 0;
        const otherAllowance = dto.salaryStructure.otherAllowance ?? 0;
        const taxDeduction = dto.salaryStructure.taxDeduction ?? 0;
        const insuranceDeduction = dto.salaryStructure.insuranceDeduction ?? 0;
        const otherDeduction = dto.salaryStructure.otherDeduction ?? 0;
        const totalEarnings =
          basicSalary +
          houseAllowance +
          medicalAllowance +
          transportAllowance +
          otherAllowance;
        const totalDeductions =
          taxDeduction + insuranceDeduction + otherDeduction;
        const netSalary = totalEarnings - totalDeductions;
        // Part 2: the structure registered alongside a hire starts on the JOINING
        // day (not the moment the wizard happened to be submitted), stored at the
        // Dhaka calendar day so it is effective for the joining period. The old
        // `new Date()` default landed after the period's start-of-day boundary and
        // the first payslip failed with "No active salary structure for this period".
        const effectiveFrom = toDhakaDateOnly(
          dto.salaryStructure.effectiveFrom ?? employee.joiningDate,
        );

        createdStructure = await tx.salaryStructure.create({
          data: {
            employeeId: employee.id,
            basicSalary,
            houseAllowance,
            medicalAllowance,
            transportAllowance,
            otherAllowance,
            taxDeduction,
            insuranceDeduction,
            otherDeduction,
            totalEarnings,
            totalDeductions,
            netSalary,
            effectiveFrom,
            effectiveTo: null,
            isActive: true,
            createdById: actorId ?? null,
          },
        });

        await tx.employee.update({
          where: { id: employee.id },
          data: { salary: netSalary },
        });
      }

      // G-15 nested bank account: the first account is primary regardless of
      // the flag. accountName defaults to the BA user's name when not sent
      // (the DB column is NOT NULL).
      let createdBank: unknown = null;
      if (dto.bankAccount) {
        const bankData = {
          employeeId: employee.id,
          bankName: dto.bankAccount.bankName,
          branchName: dto.bankAccount.branchName ?? null,
          accountName: dto.bankAccount.accountName || baUserName || '',
          accountNumber: dto.bankAccount.accountNumber,
          accountType: dto.bankAccount.accountType ?? undefined,
          routingNumber: dto.bankAccount.routingNumber ?? null,
          isPrimary: true,
          verificationStatus: 'PENDING' as const,
          createdById: actorId ?? null,
        };
        createdBank = await tx.employeeBankAccount.create({ data: bankData });
      }

      // Shift assignment during creation
      if (
        dto.shiftPresetId ||
        (dto.shiftRotations && dto.shiftRotations.length > 0)
      ) {
        const now = new Date();
        if (dto.shiftPresetId) {
          // An explicit empty array means "no days chosen" — only an absent
          // shiftDays falls back to the Sun-Thu default.
          const days = Array.isArray(dto.shiftDays)
            ? dto.shiftDays
            : [0, 1, 2, 3, 4];
          const preset = await tx.shiftPreset.findFirst({
            where: { id: dto.shiftPresetId },
          });
          if (!preset) {
            throw new BadRequestException(
              `Shift preset ${dto.shiftPresetId} does not exist`,
            );
          }
          if (!preset.isActive) {
            throw new BadRequestException(
              'That shift preset is retired and cannot be assigned',
            );
          }
          for (const dayOfWeek of days) {
            await tx.shiftAssignment.create({
              data: {
                employeeId: employee.id,
                shiftPresetId: preset.id,
                dayOfWeek,
                effectiveFrom: now,
                createdById: actorId ?? null,
              },
            });
            await tx.employmentHistory.create({
              data: {
                employeeId: employee.id,
                field: 'shift',
                oldValue: null,
                newValue: `${dayOfWeek}:${preset.name}`,
                effectiveFrom: now,
                changedById: actorId ?? null,
              },
            });
          }
        } else if (dto.shiftRotations) {
          for (const item of dto.shiftRotations) {
            const preset = await tx.shiftPreset.findFirst({
              where: { id: item.shiftPresetId },
            });
            if (!preset) {
              throw new BadRequestException(
                `Shift preset ${item.shiftPresetId} does not exist`,
              );
            }
            if (!preset.isActive) {
              throw new BadRequestException(
                'That shift preset is retired and cannot be assigned',
              );
            }
            await tx.shiftAssignment.create({
              data: {
                employeeId: employee.id,
                shiftPresetId: preset.id,
                dayOfWeek: item.dayOfWeek,
                effectiveFrom: now,
                createdById: actorId ?? null,
              },
            });
            await tx.employmentHistory.create({
              data: {
                employeeId: employee.id,
                field: 'shift',
                oldValue: null,
                newValue: `${item.dayOfWeek}:${preset.name}`,
                effectiveFrom: now,
                changedById: actorId ?? null,
              },
            });
          }
        }
      }

      return {
        ...employee,
        bankAccounts: dto.bankAccount ? [createdBank] : [],
        salaryStructures: dto.salaryStructure ? [createdStructure] : [],
      } as any;
    });

    // Attach the `betterAuthUser` compatibility shape. The central
    // user is the name/email fallback: a hire before first sign-in has
    // no UserProfile yet, and the HR dialog still needs a name.
    return this.attachIdentity(created, {
      name: baUserName,
      email: centralUser.email,
    });
  }

  async update(
    id: string,
    dto: UpdateEmployeeDto,
    actorId?: string,
    actorPermissions?: string[],
  ) {
    const current = await this.prisma.employee.findFirst({
      where: { id },
      select: {
        id: true,
        betterAuthUserId: true,
        status: true,
        employmentType: true,
        departmentId: true,
        designationId: true,
        accessPresetId: true,
        reportingToId: true,
        joiningDate: true,
        exitDate: true,
        exitReason: true,
        confirmationDate: true,
        dateOfBirth: true,
        gender: true,
        nationality: true,
        nidNumber: true,
        presentAddress: true,
        permanentAddress: true,
        emergencyContactName: true,
        emergencyContactPhone: true,
        emergencyContactRelation: true,
        attendanceMethod: true,
        salary: true,
        bankAccountNo: true,
        bankName: true,
        department: { select: { id: true, name: true } },
        designation: { select: { id: true, name: true } },
        reportingTo: {
          select: {
            id: true,
            employeeId: true,
            betterAuthUserId: true,
          },
        },
      },
    });
    if (!current) throw new NotFoundException('Employee not found');

    if (dto.attendanceMethod !== undefined) {
      await this.validateAttendanceMethod(dto.attendanceMethod);
    }

    let newDepartment: { id: string; name: string } | null = null;
    if (
      dto.departmentId !== undefined &&
      dto.departmentId !== current.departmentId
    ) {
      newDepartment = await this.prisma.department.findFirst({
        where: { id: dto.departmentId },
      });
      if (!newDepartment) throw new NotFoundException('Department not found');
    }
    let newDesignation: { id: string; name: string } | null = null;
    if (
      dto.designationId !== undefined &&
      dto.designationId !== current.designationId
    ) {
      newDesignation = await this.prisma.designation.findFirst({
        where: { id: dto.designationId },
      });
      if (!newDesignation) throw new NotFoundException('Designation not found');
    }
    if (
      dto.accessPresetId !== undefined &&
      dto.accessPresetId !== current.accessPresetId
    ) {
      const preset = await this.prisma.accessPreset.findFirst({
        where: { id: dto.accessPresetId },
      });
      if (!preset) throw new NotFoundException('Access preset not found');
      assertNoEscalation(actorPermissions, preset.permissions, 'access preset');
    }
    let newManager: {
      id: string;
      employeeId: string;
      betterAuthUserId: string;
    } | null = null;
    if (
      dto.reportingToId !== undefined &&
      dto.reportingToId !== current.reportingToId
    ) {
      if (dto.reportingToId === current.id) {
        throw new BadRequestException('Employee cannot report to themselves');
      }
      newManager = await this.prisma.employee.findFirst({
        where: { id: dto.reportingToId },
        select: {
          id: true,
          employeeId: true,
          betterAuthUserId: true,
        },
      });
      if (!newManager) throw new NotFoundException('Employee not found');
    }

    // Manager display names live on UserProfile now — resolve them in
    // one batch for the history rows below.
    const managerProfiles = await loadProfileDisplays(
      this.prisma,
      [
        current.reportingTo?.betterAuthUserId,
        newManager?.betterAuthUserId,
      ].filter((v): v is string => !!v),
    );

    // G-08: rehire = a terminal employee returning to active with a NEW
    // employment start. Requires joiningDate and clears the previous exit data.
    const rehire =
      dto.status === 'active' &&
      (current.status === 'terminated' || current.status === 'resigned');

    if (dto.status && dto.status !== current.status) {
      const allowed = EMPLOYEE_STATUS_TRANSITIONS[current.status] ?? [];
      if (!allowed.includes(dto.status)) {
        throw new BadRequestException(
          `Invalid status transition from ${current.status} to ${dto.status}`,
        );
      }
      if (rehire && !dto.joiningDate) {
        throw new BadRequestException(
          `joiningDate is required to rehire a ${current.status} employee.`,
        );
      }
      if (TERMINAL_STATUSES.includes(dto.status) && !dto.exitDate) {
        throw new BadRequestException(
          `exitDate is required when status is ${dto.status}`,
        );
      }
    }

    const changedById = actorId ?? null;
    const historyRows: {
      employeeId: string;
      field: EmploymentHistoryField;
      oldValue: string | null;
      newValue: string | null;
      effectiveFrom: Date;
      changedById: string | null;
    }[] = [];

    if (dto.status !== undefined && dto.status !== current.status) {
      historyRows.push({
        employeeId: id,
        field: 'status',
        oldValue: current.status,
        newValue: dto.status,
        effectiveFrom: new Date(),
        changedById,
      });
    }
    if (
      dto.departmentId !== undefined &&
      dto.departmentId !== current.departmentId
    ) {
      historyRows.push({
        employeeId: id,
        field: 'department',
        oldValue: current.department?.name ?? current.departmentId,
        newValue: newDepartment?.name ?? dto.departmentId,
        effectiveFrom: new Date(),
        changedById,
      });
    }
    if (
      dto.designationId !== undefined &&
      dto.designationId !== current.designationId
    ) {
      historyRows.push({
        employeeId: id,
        field: 'designation',
        oldValue: current.designation?.name ?? current.designationId,
        newValue: newDesignation?.name ?? dto.designationId,
        effectiveFrom: new Date(),
        changedById,
      });
    }
    if (
      dto.employmentType !== undefined &&
      dto.employmentType !== current.employmentType
    ) {
      historyRows.push({
        employeeId: id,
        field: 'employment_type',
        oldValue: current.employmentType,
        newValue: dto.employmentType,
        effectiveFrom: new Date(),
        changedById,
      });
    }
    if (
      dto.reportingToId !== undefined &&
      dto.reportingToId !== current.reportingToId
    ) {
      const reporterLabel = (
        emp: {
          employeeId: string;
          betterAuthUserId: string | null;
        } | null,
        fallback: string | null,
      ): string | null => {
        if (!emp) return fallback;
        const name = emp.betterAuthUserId
          ? (managerProfiles.get(emp.betterAuthUserId)?.name ?? '')
          : '';
        return name ? `${emp.employeeId} · ${name}` : emp.employeeId;
      };
      historyRows.push({
        employeeId: id,
        field: 'reporting_manager',
        oldValue: reporterLabel(
          current.reportingTo,
          current.reportingToId ?? null,
        ),
        newValue: reporterLabel(newManager, dto.reportingToId ?? null),
        effectiveFrom: new Date(),
        changedById,
      });
    }

    // G-15 did not add nested fields to update; strip them defensively so a
    // client cannot pass them into the scalar employee update.
    const updateData: any = { ...dto };
    // Custom access lives on the login row, not the employee row.
    delete updateData.customAccessAdds;
    delete updateData.customAccessRemoves;
    delete updateData.salaryStructure;
    delete updateData.bankAccount;
    // Identity link is immutable after creation. PartialType inherits it from
    // CreateEmployeeDto, so without this an update could silently re-point the
    // employee at a different login — with no history row.
    delete updateData.betterAuthUserId;
    // Nested shift payloads are handled in their own blocks below, never as
    // scalar columns.
    delete updateData.shiftRotations;
    delete updateData.shiftDays;
    delete updateData.shiftPresetId;
    // joiningDate is NOT NULL. A client that sends an explicit null (e.g. an
    // edit dialog with the field blank) used to reach Prisma and throw,
    // failing the whole save.
    if (dto.joiningDate) updateData.joiningDate = new Date(dto.joiningDate);
    else delete updateData.joiningDate;
    if (dto.exitDate) updateData.exitDate = new Date(dto.exitDate);
    if (dto.dateOfBirth) updateData.dateOfBirth = new Date(dto.dateOfBirth);
    if (dto.confirmationDate) {
      updateData.confirmationDate = new Date(dto.confirmationDate);
    }
    if (rehire) {
      updateData.joiningDate = new Date(dto.joiningDate!);
      updateData.exitDate = null;
      updateData.exitReason = null;
    }

    // G-19: audit changed personal + employment detail as structured JSON.
    // Only fields the DTO actually touches can be "changed" — otherwise an
    // unspecified joiningDate would appear cleared to null. Computed
    // before the tx (pure function of current + dto); row order in
    // the createMany is unchanged (base, audit, shift).
    const oldSnap: Record<string, unknown> = {};
    const newSnap: Record<string, unknown> = {};
    for (const k of AUDIT_KEYS) {
      const oldVal = serializeScalar((current as any)[k]);
      let newVal: string | null;
      if (k === 'joiningDate' && rehire) {
        newVal = dto.joiningDate ? dto.joiningDate.slice(0, 10) : null;
      } else if (k === 'exitDate' && rehire) {
        newVal = null;
      } else if ((dto as any)[k] === undefined) {
        continue;
      } else {
        newVal = serializeScalar((dto as any)[k]);
      }
      if (oldVal !== newVal) {
        oldSnap[k] = oldVal;
        newSnap[k] = newVal;
      }
    }
    if (Object.keys(newSnap).length > 0) {
      for (const group of AUDIT_FIELD_GROUPS) {
        const changedKeys = group.keys.filter((k) => k in newSnap);
        if (changedKeys.length === 0) continue;
        let newValue = JSON.stringify(pickRecord(newSnap, changedKeys));
        if (rehire && group.field === 'employmentInformation') {
          newValue = JSON.stringify({
            ...pickRecord(newSnap, changedKeys),
            rehire: true,
          });
        }
        historyRows.push({
          employeeId: id,
          field: group.field,
          oldValue: JSON.stringify(pickRecord(oldSnap, changedKeys)),
          newValue,
          effectiveFrom: new Date(),
          changedById,
        });
      }
    }

    // Packet19c eligibility: salary / bank / custom-access legs
    // (and any non-whitelisted scalar) pin the whole update to
    // Prisma, even with 'employees.writes' enabled.
    const writeEligible =
      dto.salary === undefined &&
      dto.bankAccountNo === undefined &&
      dto.bankName === undefined &&
      dto.salaryStructure === undefined &&
      dto.bankAccount === undefined &&
      dto.customAccessAdds === undefined &&
      dto.customAccessRemoves === undefined &&
      Object.keys(updateData).every((k) => k in EMPLOYEE_UPDATE_FIELDS);
    const write = writeEligible ? this.drizzleWrite() : null;
    const shiftPlan: EmployeeShiftPlan | null = dto.shiftPresetId
      ? {
          kind: 'preset',
          shiftPresetId: dto.shiftPresetId,
          days: Array.isArray(dto.shiftDays) ? dto.shiftDays : [0, 1, 2, 3, 4],
        }
      : dto.shiftRotations
        ? { kind: 'rotations', items: dto.shiftRotations }
        : null;

    const employee = write
      ? await write.repository.updateEmployeeWrite(
          write.tenantId,
          id,
          updateData,
          historyRows,
          shiftPlan,
          actorId,
        )
      : await this.prisma.$transaction(async (tx) => {
          const employee = await tx.employee.update({
            where: { id },
            data: updateData,
            include: {
              department: { select: { id: true, name: true, slug: true } },
              designation: {
                select: { id: true, name: true, slug: true, level: true },
              },
              accessPreset: {
                select: { id: true, name: true, permissions: true },
              },
              bankAccounts: {
                orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
              },
            },
          });

          // Update shift rotation if passed in update DTO
          if (dto.shiftPresetId || dto.shiftRotations) {
            const now = new Date();
            const changedById = actorId ?? null;
            if (dto.shiftPresetId) {
              const days = Array.isArray(dto.shiftDays)
                ? dto.shiftDays
                : [0, 1, 2, 3, 4];
              const preset = await tx.shiftPreset.findFirst({
                where: { id: dto.shiftPresetId },
              });
              if (!preset) {
                throw new BadRequestException(
                  `Shift preset ${dto.shiftPresetId} does not exist`,
                );
              }
              if (!preset.isActive) {
                throw new BadRequestException(
                  'That shift preset is retired and cannot be assigned',
                );
              }
              for (const dayOfWeek of days) {
                const open = await tx.shiftAssignment.findFirst({
                  where: { employeeId: id, dayOfWeek, effectiveTo: null },
                  include: { shiftPreset: true },
                });
                if (open?.shiftPresetId !== dto.shiftPresetId) {
                  if (open) {
                    await tx.shiftAssignment.update({
                      where: { id: open.id },
                      data: { effectiveTo: now },
                    });
                  }
                  await tx.shiftAssignment.create({
                    data: {
                      employeeId: id,
                      shiftPresetId: preset.id,
                      dayOfWeek,
                      effectiveFrom: now,
                      createdById: changedById,
                    },
                  });
                  historyRows.push({
                    employeeId: id,
                    field: 'shift',
                    oldValue: open
                      ? `${open.dayOfWeek}:${open.shiftPreset.name}`
                      : null,
                    newValue: `${dayOfWeek}:${preset.name}`,
                    effectiveFrom: now,
                    changedById,
                  });
                }
              }
            } else if (dto.shiftRotations) {
              for (const item of dto.shiftRotations) {
                const open = await tx.shiftAssignment.findFirst({
                  where: {
                    employeeId: id,
                    dayOfWeek: item.dayOfWeek,
                    effectiveTo: null,
                  },
                  include: { shiftPreset: true },
                });
                const preset = await tx.shiftPreset.findFirst({
                  where: { id: item.shiftPresetId },
                });
                if (!preset) {
                  throw new BadRequestException(
                    `Shift preset ${item.shiftPresetId} does not exist`,
                  );
                }
                if (!preset.isActive) {
                  throw new BadRequestException(
                    'That shift preset is retired and cannot be assigned',
                  );
                }
                if (open?.shiftPresetId !== item.shiftPresetId) {
                  if (open) {
                    await tx.shiftAssignment.update({
                      where: { id: open.id },
                      data: { effectiveTo: now },
                    });
                  }
                  await tx.shiftAssignment.create({
                    data: {
                      employeeId: id,
                      shiftPresetId: preset.id,
                      dayOfWeek: item.dayOfWeek,
                      effectiveFrom: now,
                      createdById: changedById,
                    },
                  });
                  historyRows.push({
                    employeeId: id,
                    field: 'shift',
                    oldValue: open
                      ? `${open.dayOfWeek}:${open.shiftPreset.name}`
                      : null,
                    newValue: `${item.dayOfWeek}:${preset.name}`,
                    effectiveFrom: now,
                    changedById,
                  });
                }
              }
            }
          }

          if (historyRows.length > 0) {
            await tx.employmentHistory.createMany({ data: historyRows });
          }

          return employee;
        });

    // HR-only custom access (owner Q3): additions widen the preset,
    // removals narrow it. Written to the tenant-local
    // UserPermissionOverride row keyed by the central user id (Phase 5
    // identity collapse); empty array clears, undefined leaves
    // unchanged. Additions are bounded by the actor's own access, so HR
    // staff cannot mint access they do not hold. Failure propagates,
    // exactly as the legacy update did.
    if (
      dto.customAccessAdds !== undefined ||
      dto.customAccessRemoves !== undefined
    ) {
      // Sanitize first (unknown keys strip silently, as before), then bound
      // the known remainder by the actor's own access.
      assertNoEscalation(
        actorPermissions,
        dto.customAccessAdds === undefined
          ? undefined
          : sanitizePermissions(dto.customAccessAdds),
        'custom access',
      );
      const overrideData: {
        overridePermissions?: string[];
        deniedPermissions?: string[];
      } = {};
      if (dto.customAccessAdds !== undefined) {
        overrideData.overridePermissions = sanitizePermissions(
          dto.customAccessAdds,
        );
      }
      if (dto.customAccessRemoves !== undefined) {
        overrideData.deniedPermissions = sanitizePermissions(
          dto.customAccessRemoves,
        );
      }
      await this.prisma.userPermissionOverride.upsert({
        where: {
          tenantId_betterAuthUserId: {
            tenantId: tenantCompound({}).tenantId,
            betterAuthUserId: current.betterAuthUserId,
          },
        },
        create: {
          tenantId: tenantCompound({}).tenantId,
          betterAuthUserId: current.betterAuthUserId,
          overridePermissions: overrideData.overridePermissions ?? [],
          deniedPermissions: overrideData.deniedPermissions ?? [],
        },
        update: overrideData,
      });
    }

    return this.attachIdentity(employee);
  }

  async remove(id: string, actorId?: string) {
    void actorId; // reserved: employee deletion is not audited in G-19
    const emp = await this.findOne(id);
    const write = this.drizzleWrite();

    // The member row is removed (or re-pointed at the restored staff
    // role) BEFORE the tx, fail-closed — the tx then only deletes the
    // Employee row. Mirrors the create() demotion sync. The delete
    // guard is pre-checked first (same models as the in-tx guard, which
    // still re-checks for races) so a refused delete never strands a
    // removed membership behind a surviving Employee row.
    {
      const blocked = write
        ? await write.repository.deleteGuardBlocked(write.tenantId, id)
        : (
            await Promise.all(
              DELETE_GUARD_MODELS.map(async (model) => {
                const count = await (this.prisma as any)[model].count({
                  where: { employeeId: id },
                });
                return count > 0;
              }),
            )
          ).some(Boolean);
      if (blocked) {
        throw new ConflictException(
          'Employee has financial/history records — archive instead of deleting.',
        );
      }
      // Restored role = the CURRENT org membership role (the profile
      // stores no role any more). An `employee` member loses the
      // membership and returns to customer; a holder of a role with its
      // own rights (admin, cashier, …) keeps it.
      const client = this.requireCentralAuth();
      const currentOrgRole = await client.getMemberRoleInternal(
        client.resolveTenantIdForOrg(),
        emp.betterAuthUserId,
      );
      const currentRole = currentOrgRole
        ? mapOrgRoleToUserRole(currentOrgRole)
        : null;
      const restoredRole = currentRole === 'employee' ? null : currentRole;
      await client.updateCentralUser(emp.betterAuthUserId, {
        organizationId: client.resolveTenantIdForOrg(),
        orgRole: restoredRole ? mapUserRoleToOrgRole(restoredRole) : null,
      });
    }

    const guard = async (tx: Prisma.TransactionClient) => {
      const flags = await Promise.all(
        DELETE_GUARD_MODELS.map(async (model) => {
          const count = await (tx as any)[model].count({
            where: { employeeId: id },
          });
          return count > 0;
        }),
      );
      return flags.some(Boolean);
    };

    if (write) {
      try {
        return await write.repository.deleteEmployeeWrite(write.tenantId, id);
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2003') {
          throw new ConflictException(
            'Employee has financial/history records — archive instead of deleting.',
          );
        }
        throw err;
      }
    }
    return this.prisma.$transaction(async (tx) => {
      if (await guard(tx)) {
        throw new ConflictException(
          'Employee has financial/history records — archive instead of deleting.',
        );
      }
      // Symmetric with create(): employment is being undone, so the
      // account stops being a staff member — the membership move above
      // is the whole of it now (the tenant profile stores no role, and
      // the tenant BA row is deleted).
      try {
        return await tx.employee.delete({ where: { id } });
      } catch (err) {
        // A FK constraint firing at delete time means the pre-check missed a
        // related record — treat it as the same archive requirement.
        if ((err as { code?: string } | null)?.code === 'P2003') {
          throw new ConflictException(
            'Employee has financial/history records — archive instead of deleting.',
          );
        }
        throw err;
      }
    });
  }

  // ---------- Bank accounts (sub-resource) ----------

  async listBankAccounts(employeeId: string) {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      const rows = await drizzle.repository.bankAccountsForEmployee(
        drizzle.tenantId,
        employeeId,
      );
      if (!rows) throw new NotFoundException('Employee not found');
      return rows;
    }
    await this.ensureEmployeeExists(employeeId);
    return this.prisma.employeeBankAccount.findMany({
      where: { employeeId },
      orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
    });
  }

  async createBankAccount(
    employeeId: string,
    dto: CreateBankAccountDto,
    actorId?: string,
  ) {
    await this.ensureEmployeeExists(employeeId);
    const existingCount = await this.prisma.employeeBankAccount.count({
      where: { employeeId },
    });
    const isPrimary = dto.isPrimary === true || existingCount === 0;

    return this.prisma.$transaction(async (tx) => {
      if (isPrimary && existingCount > 0) {
        await tx.employeeBankAccount.updateMany({
          where: { employeeId, isPrimary: true },
          data: { isPrimary: false },
        });
      }
      const bankData = {
        bankName: dto.bankName,
        branchName: dto.branchName ?? null,
        accountName: dto.accountName,
        accountNumber: dto.accountNumber,
        accountType: dto.accountType ?? undefined,
        routingNumber: dto.routingNumber ?? null,
        isPrimary,
        verificationStatus: dto.verificationStatus ?? undefined,
        notes: dto.notes ?? null,
        createdById: actorId ?? null,
      };
      const account = await tx.employeeBankAccount.create({
        data: { ...bankData, employeeId },
      });

      // G-19: bank account created → audit row.
      await tx.employmentHistory.createMany({
        data: [
          {
            employeeId,
            field: 'bankAccount' as EmploymentHistoryField,
            oldValue: null,
            newValue: JSON.stringify(bankSnapshot(bankData)),
            effectiveFrom: new Date(),
            changedById: actorId ?? null,
          },
        ],
      });

      return account;
    });
  }

  async updateBankAccount(
    id: string,
    dto: UpdateBankAccountDto,
    actorId?: string,
  ) {
    const account = await this.prisma.employeeBankAccount.findFirst({
      where: { id },
    });
    if (!account) throw new NotFoundException('Bank account not found');

    const wantPrimary = dto.isPrimary === true;
    const isPrimary =
      dto.isPrimary === undefined ? account.isPrimary : dto.isPrimary;

    const newSnapshot = bankSnapshot({
      ...account,
      ...dto,
      isPrimary,
      updatedById: actorId ?? null,
      notes: dto.notes ?? account.notes,
      verificationNote: dto.verificationNote ?? account.verificationNote,
    });

    return this.prisma.$transaction(async (tx) => {
      if (wantPrimary) {
        await tx.employeeBankAccount.updateMany({
          where: {
            employeeId: account.employeeId,
            isPrimary: true,
            NOT: { id },
          },
          data: { isPrimary: false },
        });
      }
      const updated = await tx.employeeBankAccount.update({
        where: { id },
        data: {
          bankName: dto.bankName,
          branchName: dto.branchName,
          accountName: dto.accountName,
          accountNumber: dto.accountNumber,
          accountType: dto.accountType,
          routingNumber: dto.routingNumber,
          isPrimary,
          verificationStatus: dto.verificationStatus,
          verificationNote: dto.verificationNote,
          notes: dto.notes,
          updatedById: actorId ?? null,
        },
      });

      // G-19: bank account patched → audit row with old/new JSON.
      await tx.employmentHistory.createMany({
        data: [
          {
            employeeId: account.employeeId,
            field: 'bankAccount' as EmploymentHistoryField,
            oldValue: JSON.stringify(bankSnapshot(account)),
            newValue: JSON.stringify(newSnapshot),
            effectiveFrom: new Date(),
            changedById: actorId ?? null,
          },
        ],
      });

      return updated;
    });
  }

  async setPrimaryBankAccount(id: string, actorId?: string) {
    const account = await this.prisma.employeeBankAccount.findFirst({
      where: { id },
    });
    if (!account) throw new NotFoundException('Bank account not found');

    return this.prisma.$transaction(async (tx) => {
      await tx.employeeBankAccount.updateMany({
        where: {
          employeeId: account.employeeId,
          isPrimary: true,
          NOT: { id },
        },
        data: { isPrimary: false },
      });
      const updated = await tx.employeeBankAccount.update({
        where: { id },
        data: { isPrimary: true, updatedById: actorId ?? null },
      });

      await tx.employmentHistory.createMany({
        data: [
          {
            employeeId: account.employeeId,
            field: 'bankAccount' as EmploymentHistoryField,
            oldValue: JSON.stringify(bankSnapshot(account)),
            newValue: JSON.stringify(bankSnapshot(updated)),
            effectiveFrom: new Date(),
            changedById: actorId ?? null,
          },
        ],
      });

      return updated;
    });
  }

  async deleteBankAccount(id: string, actorId?: string) {
    const account = await this.prisma.employeeBankAccount.findFirst({
      where: { id },
    });
    if (!account) throw new NotFoundException('Bank account not found');
    return this.prisma.$transaction(async (tx) => {
      const deleted = await tx.employeeBankAccount.delete({ where: { id } });
      await tx.employmentHistory.createMany({
        data: [
          {
            employeeId: account.employeeId,
            field: 'bankAccount' as EmploymentHistoryField,
            oldValue: JSON.stringify(bankSnapshot(account)),
            newValue: null,
            effectiveFrom: new Date(),
            changedById: actorId ?? null,
          },
        ],
      });
      return deleted;
    });
  }

  async searchBaUsers(query: string) {
    // The HR picker searches the central service, then excludes ids
    // that already have an Employee row in this tenant, and fills the
    // role from the org membership (the tenant profile stores no role
    // any more; a non-member is a customer).
    const found = await this.requireCentralAuth().searchCentralUsers(query);
    const ids = found.map((u) => u.id);
    const drizzle = this.drizzleRead();
    const [employed, memberRoles] = await Promise.all([
      drizzle
        ? drizzle.repository.employedCentralIds(drizzle.tenantId, ids)
        : this.prisma.employee.findMany({
            where: { betterAuthUserId: { in: ids } },
            select: { betterAuthUserId: true },
          }),
      this.listMemberRolesSafe(),
    ]);
    const employedIds = new Set(employed.map((e) => e.betterAuthUserId));
    return {
      data: found
        .filter((u) => !employedIds.has(u.id))
        .map((u) => {
          const orgRole = memberRoles.get(u.id);
          return {
            ...u,
            role:
              (orgRole ? mapOrgRoleToUserRole(orgRole) : null) ?? 'customer',
          };
        }),
    };
  }

  private dateStr() {
    // Dhaka calendar day (dashboard-counts audit §1c/§6 P1.6): server-local
    // getters keyed 00:00–05:59 Dhaka hires to the previous Dhaka day.
    const { year, month, day } = dhakaDateParts();
    const yy = String(year).slice(2);
    const mm = String(month).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    return `${yy}${mm}${dd}`;
  }
}
