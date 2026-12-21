import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Inject, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { normalizePhone } from '../common/utils/phone-utils';
import {
  CentralAuthClient,
  mapOrgRoleToUserRole,
  mapUserRoleToOrgRole,
} from '../auth/central-auth.client';
import { FeatureFlagsService } from '@ecomate/feature-flags';
import { sanitizeModuleAccess } from '../common/permissions/module-access';
import { type UserRole } from '../database/shared-types';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { SHADOW_COMPARE, type ShadowCompareService } from '../database/shadow';
import { UsersDrizzleRepository } from './users-drizzle.repository';
import {
  UsersPinnedDrizzleRepository,
  usersPinned,
} from './users-pinned-drizzle.repository';

function emptyHandover() {
  return {
    packingLocksReleased: 0,
    editLocksReleased: 0,
    ordersUnassigned: 0,
  };
}

/**
 * Identity collapse (2026-12-07, H3+M1+M3+M2): the tenant DB stores no
 * password and no role. The role is an INPUT to create/update (mapped to
 * central org membership) and is READ back from the central service —
 * never from the profile. The API contract is unchanged (the admin UI
 * still sends/receives `role` and `password`); only the source of truth
 * moved: passwords live on the central user, roles in org membership.
 */
@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    // Central auth client (global module). @Optional so unit tests that
    // construct the service by hand keep working; in practice it MUST
    // be present (Nest injects it from CentralAuthModule) — every
    // write here creates/updates a central user first.
    @Optional()
    private readonly centralAuth?: CentralAuthClient,
    // Global feature-flags token (tenant entitlement snapshot).
    // @Optional for hand-built unit tests; when absent, module marks
    // are accepted (the admin UI still hides toggles for HR tenants).
    @Optional()
    private readonly featureFlags?: FeatureFlagsService,
    // Dual-path Drizzle reads ('users.reads', packet15-H).
    // Optional: hand-built tests / unwired boot stay Prisma.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private readonly closureFlags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new UsersDrizzleRepository(database)
      : undefined;
    this.pinnedRepo = database
      ? new UsersPinnedDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzleReads?: UsersDrizzleRepository;
  private readonly pinnedRepo?: UsersPinnedDrizzleRepository;

  private pinned() {
    return usersPinned(this.pinnedRepo);
  }

  /** 'users.reads' selection; null = Prisma path (tags pattern). */
  private drizzleRead(): {
    repository: UsersDrizzleRepository;
    tenantId: string;
  } {
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "users.reads" is enabled but DatabaseService ' +
          'is not wired into UsersModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Validate module-access marks (multi-app plan §4): marks exist only
   * for the employee role, and only in tenants WITHOUT HR/employee
   * management — HR tenants grant access through presets, so the
   * toggles must not even be settable there.
   */
  private resolveModuleAccess(
    role: string,
    moduleAccess: string[] | undefined,
  ): string[] {
    const marks = sanitizeModuleAccess(moduleAccess ?? []);
    if (marks.length === 0) return [];
    if (role !== 'employee') {
      throw new BadRequestException(
        'Module access can only be assigned to the employee role',
      );
    }
    if (this.featureFlags?.canUse('admin_employees')) {
      throw new BadRequestException(
        'Module access toggles are not available when employee management is enabled; use access presets',
      );
    }
    return marks;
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

  /** All org members (central user id → org role), one cached call. */
  private async resolveMemberRoles(): Promise<Map<string, string>> {
    const client = this.requireCentralAuth();
    const members = await client.listOrganizationMembersInternal(
      client.resolveTenantIdForOrg(),
    );
    return new Map(members.map((m) => [m.userId, m.role] as const));
  }

  /** One user's role from org membership; 'customer' when not a member. */
  private async resolveRoleForProfile(profile: {
    betterAuthUserId: string | null;
  }): Promise<UserRole> {
    if (!profile.betterAuthUserId) return 'customer';
    const client = this.requireCentralAuth();
    const orgRole = await client.getMemberRoleInternal(
      client.resolveTenantIdForOrg(),
      profile.betterAuthUserId,
    );
    return (orgRole ? mapOrgRoleToUserRole(orgRole) : null) ?? 'customer';
  }

  private readonly ALLOWED_SORT_FIELDS = [
    'createdAt',
    'updatedAt',
    'firstName',
    'lastName',
    'email',
    'username',
    // NOTE (identity collapse): 'role' is no longer a DB column — a
    // sort=role request falls back to createdAt below.
    'status',
  ];

  async findAll(query: {
    page?: number;
    perPage?: number;
    search?: string;
    status?: string;
    role?: string;
    sort?: string;
    order?: string;
  }) {
    const page = Math.max(query.page || 1, 1);
    const perPage = Math.min(Math.max(query.perPage || 10, 1), 100);
    const skip = (page - 1) * perPage;

    const where: any = {};
    let memberIds: { mode: 'in' | 'notIn'; ids: string[] } | undefined;
    if (query.search) {
      where.OR = [
        { firstName: { contains: query.search, mode: 'insensitive' } },
        { lastName: { contains: query.search, mode: 'insensitive' } },
        { username: { contains: query.search, mode: 'insensitive' } },
        { email: { contains: query.search, mode: 'insensitive' } },
      ];
    }
    if (query.status) {
      where.status = query.status;
    }
    // Role is not a column anymore: filter by the member-id set from
    // ONE bulk membership call. Customers are the profiles that are NOT
    // members (unlinked profiles have NULL betterAuthUserId and are
    // never in the member set, so they stay customers under both
    // filters — `in: []` matches nothing, `notIn` never matches NULL).
    if (query.role && query.role !== 'all') {
      const memberRoles = await this.resolveMemberRoles();
      if (query.role === 'all_except_customer') {
        memberIds = { mode: 'in', ids: [...memberRoles.keys()] };
      } else if (query.role === 'customer') {
        memberIds = { mode: 'notIn', ids: [...memberRoles.keys()] };
      } else {
        const ids = [...memberRoles.entries()]
          .filter(([, orgRole]) => mapOrgRoleToUserRole(orgRole) === query.role)
          .map(([id]) => id);
        memberIds = { mode: 'in', ids };
      }
      where.betterAuthUserId =
        memberIds.mode === 'in'
          ? { in: memberIds.ids }
          : { notIn: memberIds.ids };
    }

    const orderBy: any = {};
    const sortField =
      query.sort && this.ALLOWED_SORT_FIELDS.includes(query.sort)
        ? query.sort
        : 'createdAt';
    const sortOrder = query.order === 'asc' ? 'asc' : 'desc';
    orderBy[sortField] = sortOrder;

    const drizzle = this.drizzleRead();
    // Packet50-G shadow (OFF): pre-role list shape only; role
    // assembly + create/update/delete never dual-execute.
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    
    const { users, total } = (await drizzle.repository.findAll(
          drizzle.tenantId,
          {
            search: query.search,
            status: query.status,
            memberIds,
            sortField,
            sortOrder,
          },
          page,
          perPage,
        ));

    // Roles for the page, from the same bulk call shape as the filter
    // (cached 45 s in the client, so a filtered list costs one call).
    const memberRoles = await this.resolveMemberRoles();
    const data = users.map((u) => {
      const { betterAuthUserId, ...rest } = u as any;
      const orgRole = betterAuthUserId
        ? memberRoles.get(betterAuthUserId)
        : undefined;
      return {
        ...rest,
        role: (orgRole ? mapOrgRoleToUserRole(orgRole) : null) ?? 'customer',
      };
    });

    return {
      data,
      meta: {
        total,
        page,
        perPage,
        totalPages: Math.ceil(total / perPage),
      },
    };
  }

  async findByEmail(email: string) {
    const drizzle = this.drizzleRead();
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    
    const user = (await drizzle.repository.findByEmail(drizzle.tenantId, email));

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const role = await this.resolveRoleForProfile(user);
    const { betterAuthUserId: _centralId, ...rest } = user as any;
    return { ...rest, role };
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    
    const user = (await drizzle.repository.findById(drizzle.tenantId, id));

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const role = await this.resolveRoleForProfile(user);
    const { betterAuthUserId: _centralId, ...rest } = user as any;
    return { ...rest, role };
  }

  async create(dto: CreateUserDto) {
    const pinned = this.pinned();
    const existingUser = await pinned.repository.one(
      pinned.tenantId,
      'UserProfile',
      [
        {
          or: [
            ['email', 'eq', dto.email],
            ['username', 'eq', dto.username],
          ],
        },
      ],
    );

    if (existingUser) {
      throw new ConflictException(
        'User with this email or username already exists',
      );
    }

    const normalizedPhone = normalizePhone(dto.phoneNumber);
    if (!normalizedPhone) throw new BadRequestException('Invalid phone number');

    const moduleAccess = this.resolveModuleAccess(dto.role, dto.moduleAccess);

    // The central user is created FIRST (the service's internal
    // endpoint — never a tenant-local row), then the profile is linked
    // to it inside the tx. A tx failure deletes the central user again
    // (saga, mirroring the old AuthService.register). No password hash
    // is stored on the tenant row anymore — the password lives on the
    // central user only. Central emails are globally unique: an email
    // that belongs to another tenant's user surfaces as a 409 here.
    const client = this.requireCentralAuth();
    const orgRole = mapUserRoleToOrgRole(dto.role);
    let centralUserId: string;
    try {
      const central = await client.createCentralUser({
        email: dto.email,
        name: `${dto.firstName} ${dto.lastName}`,
        password: dto.password,
        ...(orgRole
          ? {
              organizationId: client.resolveTenantIdForOrg(),
              orgRole,
            }
          : {}),
      });
      centralUserId = central.id;
    } catch (err) {
      if (err instanceof Error && err.message.includes('email_exists')) {
        throw new ConflictException(
          'User with this email already exists on the central auth service',
        );
      }
      throw err;
    }

    try {
      return await pinned.repository.write(pinned.tenantId, async (ops) => {
        const user = await ops.create(
          'UserProfile',
          {
            firstName: dto.firstName,
            lastName: dto.lastName,
            username: dto.username,
            email: dto.email,
            phoneNumber: normalizedPhone,
            betterAuthUserId: centralUserId,
            moduleAccess,
          },
          {
            select: [
              'id',
              'firstName',
              'lastName',
              'username',
              'email',
              'phoneNumber',
              'status',
              'moduleAccess',
              'createdAt',
              'updatedAt',
            ],
          },
        );

        await ops.create('UserSettings', { userId: user.id });

        // The role in the response is the membership just granted
        // (dto.role), not a stored column.
        return { ...user, role: dto.role };
      });
    } catch (err) {
      // Saga rollback: the profile tx failed after the central user was
      // created — delete the central user so no orphan remains.
      await this.centralAuth
        ?.deleteCentralUser(centralUserId)
        .catch((rollbackErr) =>
          console.warn(
            `Failed to rollback central user ${centralUserId} after user creation failure`,
            rollbackErr,
          ),
        );
      throw err;
    }
  }

  async update(id: string, dto: UpdateUserDto) {
    const pinned = this.pinned();
    const existingUser = await pinned.repository.one(
      pinned.tenantId,
      'UserProfile',
      [['id', 'eq', id]],
    );

    if (!existingUser) {
      throw new NotFoundException('User not found');
    }

    // Password reset must never silently no-op: without a central link
    // there is nowhere for the new credential to land, and returning
    // success would leave the user locked out with a "reset" password
    // that was never set (EcoMate-Web avelto class, 2026-12-21).
    if (dto.password && !existingUser.betterAuthUserId) {
      throw new ConflictException(
        'This user is not linked to a central sign-in account; password cannot be reset',
      );
    }

    if (dto.email && dto.email !== existingUser.email) {
      const emailTaken = await pinned.repository.one(
        pinned.tenantId,
        'UserProfile',
        [['email', 'eq', dto.email]],
      );
      if (emailTaken) {
        throw new ConflictException('Email already in use');
      }
    }

    if (dto.username && dto.username !== existingUser.username) {
      const usernameTaken = await pinned.repository.one(
        pinned.tenantId,
        'UserProfile',
        [['username', 'eq', dto.username]],
      );
      if (usernameTaken) {
        throw new ConflictException('Username already in use');
      }
    }

    // The current role comes from membership, resolved only when a
    // decision below needs it (status guard / module-access default /
    // response). One single-row internal call at most.
    let currentRole: UserRole | undefined;
    const getCurrentRole = async (): Promise<UserRole> => {
      if (!currentRole)
        currentRole = await this.resolveRoleForProfile(existingUser as any);
      return currentRole;
    };

    const data: any = {};
    if (dto.firstName !== undefined) data.firstName = dto.firstName;
    if (dto.lastName !== undefined) data.lastName = dto.lastName;
    if (dto.username !== undefined) data.username = dto.username;
    if (dto.email !== undefined) data.email = dto.email;
    if (dto.phoneNumber !== undefined) {
      const normalizedPhone = normalizePhone(dto.phoneNumber);
      if (!normalizedPhone)
        throw new BadRequestException('Invalid phone number');
      data.phoneNumber = normalizedPhone;
    }
    if (
      dto.status !== undefined &&
      dto.status !== existingUser.status &&
      (await getCurrentRole()) !== 'customer' &&
      (dto.status === 'inactive' || dto.status === 'active')
    ) {
      // Staff access changes must go through deactivate/reactivate so
      // owner protection, handover and membership revocation always run.
      throw new BadRequestException(
        'Use the deactivate/reactivate actions to change staff access',
      );
    }
    if (dto.status !== undefined) data.status = dto.status;
    if (dto.moduleAccess !== undefined) {
      data.moduleAccess = this.resolveModuleAccess(
        dto.role ?? (await getCurrentRole()),
        dto.moduleAccess,
      );
    } else if (dto.role !== undefined && dto.role !== 'employee') {
      // Role change away from employee clears any existing marks.
      data.moduleAccess = [];
    }

    const updated = await pinned.repository.update(
      pinned.tenantId,
      'UserProfile',
      id,
      data,
      {
        select: [
          'id',
          'firstName',
          'lastName',
          'username',
          'email',
          'phoneNumber',
          'status',
          'moduleAccess',
          'createdAt',
          'updatedAt',
        ],
      },
    );

    // Sync to the central service (the only user record now).
    // Warn-and-swallow (H13): the tenant row is saved. No password
    // hash is written on the tenant row anymore.
    if (existingUser.betterAuthUserId) {
      try {
        const centralData: {
          name?: string;
          email?: string;
          password?: string;
          organizationId?: string;
          orgRole?: string | null;
        } = {};
        if (dto.firstName !== undefined || dto.lastName !== undefined) {
          centralData.name = `${updated.firstName} ${updated.lastName}`;
        }
        if (dto.email !== undefined) centralData.email = dto.email;
        if (dto.password) centralData.password = dto.password;
        if (dto.role !== undefined) {
          // Role → customer removes the org membership (customers are
          // never members, D4); any staff role upserts it.
          centralData.organizationId =
            this.requireCentralAuth().resolveTenantIdForOrg();
          centralData.orgRole = mapUserRoleToOrgRole(dto.role);
        }
        if (Object.keys(centralData).length > 0) {
          await this.requireCentralAuth().updateCentralUser(
            existingUser.betterAuthUserId,
            centralData,
          );
        }
      } catch (err) {
        // Password changes fail loudly — a swallowed central error
        // (e.g. stale link 404) previously returned success while the
        // password never changed. Name/email-only sync keeps H13
        // warn-and-swallow (tenant row already saved).
        if (dto.password) throw err;
        console.warn(`Failed to sync central user for ${id}`, err);
      }
    }

    return { ...updated, role: dto.role ?? (await getCurrentRole()) };
  }

  /**
   * Deactivate a staff member for THIS store (multi-app plan §4, Boss
   * decision 2026-12-02). The profile row and moduleAccess are kept
   * untouched so past work history still shows the person; the ROLE is
   * not stored anywhere tenant-local anymore, so reactivate() must be
   * told which role to restore (the admin sends the role it displays).
   *
   * Access is revoked at every layer that is store-scoped: profile
   * status `inactive` (the guard rejects non-active profiles on every
   * request) and central org membership for this tenant removed. The
   * central login session itself is global across stores, so it is
   * deliberately NOT killed — the person may still work in another
   * store; this store's guard + membership gate block them here
   * immediately.
   *
   * Handover: packing locks and order edit locks are released and
   * non-final assigned orders are unassigned. An open POS session
   * (cash drawer) BLOCKS deactivation — cash must be closed and
   * counted by its cashier first, never silently orphaned.
   */
  async deactivate(
    id: string,
    actor?: { userId?: string; role?: string },
  ) {
    const pinned = this.pinned();
    const user = await pinned.repository.one(pinned.tenantId, 'UserProfile', [
      ['id', 'eq', id],
    ]);
    if (!user) {
      throw new NotFoundException('User not found');
    }
    const role = await this.resolveRoleForProfile(user as any);
    if (role === 'customer') {
      throw new BadRequestException(
        'Customers are not staff and cannot be deactivated here',
      );
    }
    if (actor?.userId && actor.userId === id) {
      throw new BadRequestException('You cannot deactivate yourself');
    }
    if (role === 'superadmin') {
      // Owner protection: only another owner may deactivate an owner,
      // and the last active owner can never be deactivated.
      if (actor?.role !== 'superadmin') {
        throw new ForbiddenException(
          'Only an owner can deactivate another owner',
        );
      }
      const memberRoles = await this.resolveMemberRoles();
      const ownerIds = [...memberRoles.entries()]
        .filter(([, orgRole]) => mapOrgRoleToUserRole(orgRole) === 'superadmin')
        .map(([centralId]) => centralId);
      const activeOwners = await pinned.repository.count(
        pinned.tenantId,
        'UserProfile',
        [
          ['betterAuthUserId', 'in', ownerIds],
          ['status', 'eq', 'active'],
        ],
      );
      if (user.status === 'active' && activeOwners <= 1) {
        throw new BadRequestException(
          'The last active owner cannot be deactivated',
        );
      }
    }
    if (user.status === 'inactive') {
      return { ...this.publicUser(user, role), handover: emptyHandover() };
    }

    const openPosSessions = await pinned.repository.count(
      pinned.tenantId,
      'PosSession',
      [
        ['cashierId', 'eq', id],
        ['status', 'eq', 'open'],
      ],
    );
    if (openPosSessions > 0) {
      throw new ConflictException(
        'This user has an open POS session. Close the POS session and count the cash before deactivating.',
      );
    }

    const handover = await pinned.repository.write(
      pinned.tenantId,
      async (ops) => {
        const packingLocksReleased = await ops.deleteMany('PackingLock', [
          ['packerId', 'eq', id],
        ]);
        const editLocksReleased = await ops.deleteMany('OrderEditLock', [
          ['userId', 'eq', id],
        ]);
        const orderRows = await ops.query(
          'UPDATE "Order" o SET "assignedToId" = NULL, "assignedAt" = NULL, ' +
            '"updatedAt" = (now() AT TIME ZONE \'UTC\') ' +
            'FROM "OrderStatus" st WHERE st.id = o."statusId" ' +
            'AND st.tenant_id = $1 AND o.tenant_id = $1 ' +
            'AND o."assignedToId" = $2 AND st."isFinal" = false RETURNING o.id',
          [pinned.tenantId, id],
        );
        await ops.update('UserProfile', id, { status: 'inactive' });
        return {
          packingLocksReleased,
          editLocksReleased,
          ordersUnassigned: orderRows.length,
        };
      },
    );

    await this.revokeStoreAccess(user as any);
    const updated = await pinned.repository.one(
      pinned.tenantId,
      'UserProfile',
      [['id', 'eq', id]],
    );
    return { ...this.publicUser(updated ?? user, role), handover };
  }

  /**
   * Reactivate a deactivated staff member: previous moduleAccess was
   * never touched, so access returns exactly as it was. Central
   * membership is restored first — if that fails the profile stays
   * inactive rather than active-but-locked-out.
   * A fresh login is required (old sessions were revoked / the
   * membership gate re-checks on every request).
   *
   * The role to restore comes from the caller (`role` — the admin sends
   * the role it displays) or, when omitted, from a membership that is
   * still present. It CANNOT be recovered from the tenant DB: deactivation
   * deletes the membership and the profile stores no role. Without a
   * role the reactivation fails closed with a clear error.
   */
  async reactivate(id: string, role?: UserRole | null) {
    const pinned = this.pinned();
    const user = await pinned.repository.one(pinned.tenantId, 'UserProfile', [
      ['id', 'eq', id],
    ]);
    if (!user) {
      throw new NotFoundException('User not found');
    }
    if (user.status === 'active') {
      return this.publicUser(user, role ?? (await this.resolveRoleForProfile(user as any)));
    }
    if (user.status !== 'inactive') {
      throw new BadRequestException(
        `Only deactivated users can be reactivated (current status: ${user.status})`,
      );
    }

    let restoreRole: UserRole | null = role ?? null;
    if (!restoreRole && user.betterAuthUserId) {
      restoreRole = await this.resolveRoleForProfile(user as any);
    }
    if (!restoreRole || restoreRole === 'customer') {
      if (restoreRole === 'customer') {
        throw new BadRequestException(
          'Customers are not staff and cannot be reactivated here',
        );
      }
      throw new BadRequestException(
        'A role is required to reactivate this user — the previous role is no longer stored after deactivation',
      );
    }

    if (user.betterAuthUserId) {
      const orgRole = mapUserRoleToOrgRole(restoreRole);
      if (orgRole) {
        await this.requireCentralAuth().updateCentralUser(
          user.betterAuthUserId,
          {
            organizationId:
              this.requireCentralAuth().resolveTenantIdForOrg(),
            orgRole,
          },
        );
      }
    }

    const updated = await pinned.repository.update(
      pinned.tenantId,
      'UserProfile',
      id,
      { status: 'active' },
    );
    return this.publicUser(updated, restoreRole);
  }

  /** Store-scoped session/membership revocation for deactivate(). */
  private async revokeStoreAccess(user: {
    id: string;
    betterAuthUserId: string | null;
  }) {
    if (!user.betterAuthUserId) return;
    try {
      await this.requireCentralAuth().updateCentralUser(
        user.betterAuthUserId,
        {
          organizationId:
            this.requireCentralAuth().resolveTenantIdForOrg(),
          orgRole: null,
        },
      );
    } catch (err) {
      // The inactive status already blocks every request at the
      // guard; membership removal is the second layer. Warn, do not
      // roll back the deactivation.
      console.warn(
        `Failed to remove central membership for ${user.id}`,
        err,
      );
    }
  }

  private publicUser(user: any, role: UserRole) {
    const {
      id,
      firstName,
      lastName,
      username,
      email,
      phoneNumber,
      status,
      moduleAccess,
      createdAt,
      updatedAt,
    } = user;
    return {
      id,
      firstName,
      lastName,
      username,
      email,
      phoneNumber,
      status,
      role,
      moduleAccess,
      createdAt,
      updatedAt,
    };
  }

  async remove(id: string) {
    const pinned = this.pinned();
    const user = await pinned.repository.one(pinned.tenantId, 'UserProfile', [
      ['id', 'eq', id],
    ]);
    if (!user) {
      throw new NotFoundException('User not found');
    }
    const role = await this.resolveRoleForProfile(user as any);
    if (role !== 'customer') {
      // Staff rows back work history/audit — never hard-delete them.
      throw new BadRequestException(
        'Staff users cannot be deleted. Deactivate them instead so their work history is preserved.',
      );
    }

    if (user.betterAuthUserId) {
      try {
        await this.requireCentralAuth().deleteCentralUser(
          user.betterAuthUserId,
        );
      } catch (err) {
        console.warn(
          `Failed to delete central user ${user.betterAuthUserId}`,
          err,
        );
      }
    }

    await pinned.repository.write(pinned.tenantId, (ops) =>
      ops.delete('UserProfile', id),
    );
    return { message: 'User deleted successfully' };
  }

  async bulkDelete(ids: string[]) {
    const pinned = this.pinned();
    const users = await pinned.repository.many(
      pinned.tenantId,
      'UserProfile',
      [['id', 'in', ids]],
      { select: ['id', 'betterAuthUserId'] },
    );
    const memberRoles = await this.resolveMemberRoles();
    const isStaff = (u: { betterAuthUserId?: string | null }) =>
      !!u.betterAuthUserId && memberRoles.has(u.betterAuthUserId);
    if (users.some(isStaff)) {
      throw new BadRequestException(
        'Staff users cannot be deleted. Deactivate them instead so their work history is preserved.',
      );
    }

    for (const user of users) {
      if (user.betterAuthUserId) {
        try {
          await this.requireCentralAuth().deleteCentralUser(
            user.betterAuthUserId,
          );
        } catch (err) {
          console.warn(
            `Failed to delete central user ${user.betterAuthUserId}`,
            err,
          );
        }
      }
    }

    const count = await pinned.repository.deleteMany(
      pinned.tenantId,
      'UserProfile',
      [['id', 'in', ids]],
    );
    return { message: `${count} users deleted successfully` };
  }

  async bulkUpdateStatus(
    ids: string[],
    status: string,
    actor?: { userId?: string; role?: string },
    roles?: Record<string, UserRole>,
  ) {
    // Bulk activate/deactivate runs the same per-user flow as the
    // single actions (owner protection, handover, membership
    // revocation) instead of a raw status flip. Failures are reported
    // per user; the rest still apply.
    if (status !== 'active' && status !== 'inactive') {
      throw new BadRequestException(
        'Bulk status update only supports active/inactive',
      );
    }
    let updated = 0;
    const failures: { id: string; message: string }[] = [];
    for (const id of ids) {
      try {
        if (status === 'inactive') {
          await this.deactivate(id, actor);
        } else {
          await this.reactivate(id, roles?.[id]);
        }
        updated++;
      } catch (err) {
        failures.push({
          id,
          message: err instanceof Error ? err.message : 'Update failed',
        });
      }
    }
    return {
      message: `${updated} users updated successfully`,
      updated,
      failures,
    };
  }
}
