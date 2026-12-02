import {
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { UpdateSettingsDto } from './dto/update-settings.dto';
import { normalizePhone } from '../common/utils/phone-utils';
import * as bcrypt from 'bcryptjs';
import { randomUUID } from 'crypto';
import { baPrisma } from '../better-auth/prisma';
import { hashPassword } from 'better-auth/crypto';
import {
  CentralAuthClient,
  mapUserRoleToOrgRole,
} from '../auth/central-auth.client';
import { isCentralAuthMode } from '../common/tenant-auth-mode';
import { FeatureFlagsService } from '@ecomate/feature-flags';
import { sanitizeModuleAccess } from '../common/permissions/module-access';

function emptyHandover() {
  return {
    packingLocksReleased: 0,
    editLocksReleased: 0,
    ordersUnassigned: 0,
  };
}

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    // Central auth client (global module). @Optional so unit tests that
    // construct the service by hand keep working; in central-ba mode it
    // MUST be present (Nest injects it from CentralAuthModule).
    @Optional()
    private readonly centralAuth?: CentralAuthClient,
    // Global feature-flags token (tenant entitlement snapshot).
    // @Optional for hand-built unit tests; when absent, module marks
    // are accepted (the admin UI still hides toggles for HR tenants).
    @Optional()
    private readonly featureFlags?: FeatureFlagsService,
  ) {}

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

  private readonly ALLOWED_SORT_FIELDS = [
    'createdAt',
    'updatedAt',
    'firstName',
    'lastName',
    'email',
    'username',
    'role',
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
    if (query.role) {
      if (query.role === 'all_except_customer') {
        where.role = { not: 'customer' };
      } else if (query.role !== 'all') {
        where.role = query.role;
      }
    }

    const orderBy: any = {};
    const sortField =
      query.sort && this.ALLOWED_SORT_FIELDS.includes(query.sort)
        ? query.sort
        : 'createdAt';
    const sortOrder = query.order === 'asc' ? 'asc' : 'desc';
    orderBy[sortField] = sortOrder;

    const [users, total] = await Promise.all([
      this.prisma.userProfile.findMany({
        where,
        skip,
        take: perPage,
        orderBy,
        select: {
          id: true,
          firstName: true,
          lastName: true,
          username: true,
          email: true,
          phoneNumber: true,
          status: true,
          role: true,
          moduleAccess: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
      this.prisma.userProfile.count({ where }),
    ]);

    return {
      data: users,
      meta: {
        total,
        page,
        perPage,
        totalPages: Math.ceil(total / perPage),
      },
    };
  }

  async findByEmail(email: string) {
    const user = await this.prisma.userProfile.findFirst({
      where: { email },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        username: true,
        email: true,
        phoneNumber: true,
        status: true,
        role: true,
        moduleAccess: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return user;
  }

  async findOne(id: string) {
    const user = await this.prisma.userProfile.findFirst({
      where: { id },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        username: true,
        email: true,
        phoneNumber: true,
        status: true,
        role: true,
        moduleAccess: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return user;
  }

  async create(dto: CreateUserDto) {
    const existingUser = await this.prisma.userProfile.findFirst({
      where: {
        OR: [{ email: dto.email }, { username: dto.username }],
      },
    });

    if (existingUser) {
      throw new ConflictException(
        'User with this email or username already exists',
      );
    }

    const normalizedPhone = normalizePhone(dto.phoneNumber);
    if (!normalizedPhone) throw new BadRequestException('Invalid phone number');

    const moduleAccess = this.resolveModuleAccess(dto.role, dto.moduleAccess);

    const hashedPassword = await bcrypt.hash(dto.password, 12);

    // Phase 3: in central-ba mode the central user is created FIRST (the
    // service's internal endpoint — never baPrisma), then the profile is
    // linked to it inside the tx. A tx failure deletes the central user
    // again (saga, mirroring AuthService.register). The legacy bcrypt
    // row keeps being written in both modes (dual-write stays on until
    // Phase 5). Central emails are globally unique: an email that
    // belongs to another tenant's user surfaces as a 409 here.
    let centralUserId: string | undefined;
    if (isCentralAuthMode()) {
      const client = this.requireCentralAuth();
      const orgRole = mapUserRoleToOrgRole(dto.role);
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
        if (
          err instanceof Error &&
          err.message.includes('email_exists')
        ) {
          throw new ConflictException(
            'User with this email already exists on the central auth service',
          );
        }
        throw err;
      }
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        const user = await tx.userProfile.create({
          data: {
            firstName: dto.firstName,
            lastName: dto.lastName,
            username: dto.username,
            email: dto.email,
            phoneNumber: normalizedPhone,
            password: hashedPassword,
            role: dto.role,
            moduleAccess,
          },
          select: {
            id: true,
            firstName: true,
            lastName: true,
            username: true,
            email: true,
            phoneNumber: true,
            status: true,
            role: true,
            moduleAccess: true,
            createdAt: true,
            updatedAt: true,
          },
        });

        await tx.userSettings.create({
          data: { userId: user.id },
        });

        if (isCentralAuthMode()) {
          await tx.userProfile.update({
            where: { id: user.id },
            data: { betterAuthUserId: centralUserId },
          });
        } else {
          try {
            const baHashedPassword = await hashPassword(dto.password);
            const baUserData: any = {
              id: randomUUID(),
              name: `${dto.firstName} ${dto.lastName}`,
              email: dto.email,
              emailVerified: false,
              role: dto.role,
            };
            const baUser = await baPrisma.betterAuthUser.create({
              data: baUserData,
            });
            await baPrisma.betterAuthAccount.create({
              data: {
                id: randomUUID(),
                userId: baUser.id,
                accountId: dto.email,
                providerId: 'email',
                password: baHashedPassword,
              },
            });
            await tx.userProfile.update({
              where: { id: user.id },
              data: { betterAuthUserId: baUser.id },
            });
          } catch (err) {
            console.warn(`Failed to create BA user for ${dto.email}`, err);
          }
        }

        return user;
      });
    } catch (err) {
      // Saga rollback: the profile tx failed after the central user was
      // created — delete the central user so no orphan remains.
      if (centralUserId) {
        await this.centralAuth
          ?.deleteCentralUser(centralUserId)
          .catch((rollbackErr) =>
            console.warn(
              `Failed to rollback central user ${centralUserId} after user creation failure`,
              rollbackErr,
            ),
          );
      }
      throw err;
    }
  }

  async update(id: string, dto: UpdateUserDto) {
    const existingUser = await this.prisma.userProfile.findFirst({
      where: { id },
    });

    if (!existingUser) {
      throw new NotFoundException('User not found');
    }

    if (dto.email && dto.email !== existingUser.email) {
      const emailTaken = await this.prisma.userProfile.findFirst({
        where: { email: dto.email },
      });
      if (emailTaken) {
        throw new ConflictException('Email already in use');
      }
    }

    if (dto.username && dto.username !== existingUser.username) {
      const usernameTaken = await this.prisma.userProfile.findFirst({
        where: { username: dto.username },
      });
      if (usernameTaken) {
        throw new ConflictException('Username already in use');
      }
    }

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
      existingUser.role !== 'customer' &&
      (dto.status === 'inactive' || dto.status === 'active')
    ) {
      // Staff access changes must go through deactivate/reactivate so
      // owner protection, handover and membership revocation always run.
      throw new BadRequestException(
        'Use the deactivate/reactivate actions to change staff access',
      );
    }
    if (dto.status !== undefined) data.status = dto.status;
    if (dto.role !== undefined) data.role = dto.role;
    if (dto.moduleAccess !== undefined) {
      data.moduleAccess = this.resolveModuleAccess(
        dto.role ?? existingUser.role,
        dto.moduleAccess,
      );
    } else if (dto.role !== undefined && dto.role !== 'employee') {
      // Role change away from employee clears any existing marks.
      data.moduleAccess = [];
    }
    if (dto.password) {
      data.password = await bcrypt.hash(dto.password, 12);
    }

    const updated = await this.prisma.userProfile.update({
      where: { id },
      data,
      select: {
        id: true,
        firstName: true,
        lastName: true,
        username: true,
        email: true,
        phoneNumber: true,
        status: true,
        role: true,
        moduleAccess: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    // Sync to BA (legacy) or the central service (central-ba).
    // Warn-and-swallow in both modes (H13): the tenant row is saved.
    if (existingUser.betterAuthUserId) {
      if (isCentralAuthMode()) {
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
          console.warn(`Failed to sync central user for ${id}`, err);
        }
      } else {
        try {
          const baUserData: any = {};
          if (dto.firstName !== undefined || dto.lastName !== undefined) {
            baUserData.name = `${updated.firstName} ${updated.lastName}`;
          }
          if (dto.email !== undefined) baUserData.email = dto.email;
          if (dto.role !== undefined) baUserData.role = dto.role;
          if (Object.keys(baUserData).length > 0) {
            await baPrisma.betterAuthUser.update({
              where: { id: existingUser.betterAuthUserId },
              data: baUserData,
            });
          }
          if (dto.password) {
            const baHashedPassword = await hashPassword(dto.password);
            await baPrisma.betterAuthAccount.updateMany({
              where: {
                userId: existingUser.betterAuthUserId,
                providerId: 'email',
              },
              data: { password: baHashedPassword },
            });
          }
        } catch (err) {
          console.warn(`Failed to sync BA user for ${id}`, err);
        }
      }
    }

    return updated;
  }

  /**
   * Deactivate a staff member for THIS store (multi-app plan §4, Boss
   * decision 2026-12-02). The profile row, role and moduleAccess are
   * kept untouched so past work history still shows the person and
   * reactivate restores exactly the previous access.
   *
   * Access is revoked at every layer that is store-scoped: profile
   * status `inactive` (both auth guards reject non-active profiles on
   * every request), central org membership for this tenant removed,
   * and legacy BA sessions deleted. The central login session itself
   * is global across stores, so it is deliberately NOT killed — the
   * person may still work in another store; this store's guard +
   * membership gate block them here immediately.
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
    const user = await this.prisma.userProfile.findFirst({ where: { id } });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    if (user.role === 'customer') {
      throw new BadRequestException(
        'Customers are not staff and cannot be deactivated here',
      );
    }
    if (actor?.userId && actor.userId === id) {
      throw new BadRequestException('You cannot deactivate yourself');
    }
    if (user.role === 'superadmin') {
      // Owner protection: only another owner may deactivate an owner,
      // and the last active owner can never be deactivated.
      if (actor?.role !== 'superadmin') {
        throw new ForbiddenException(
          'Only an owner can deactivate another owner',
        );
      }
      const activeOwners = await this.prisma.userProfile.count({
        where: { role: 'superadmin', status: 'active' },
      });
      if (user.status === 'active' && activeOwners <= 1) {
        throw new BadRequestException(
          'The last active owner cannot be deactivated',
        );
      }
    }
    if (user.status === 'inactive') {
      return { ...this.publicUser(user), handover: emptyHandover() };
    }

    const openPosSessions = await this.prisma.posSession.count({
      where: { cashierId: id, status: 'open' },
    });
    if (openPosSessions > 0) {
      throw new ConflictException(
        'This user has an open POS session. Close the POS session and count the cash before deactivating.',
      );
    }

    const handover = await this.prisma.$transaction(async (tx) => {
      const packingLocks = await tx.packingLock.deleteMany({
        where: { packerId: id },
      });
      const editLocks = await tx.orderEditLock.deleteMany({
        where: { userId: id },
      });
      const orders = await tx.order.updateMany({
        where: { assignedToId: id, status: { isFinal: false } },
        data: { assignedToId: null, assignedAt: null },
      });
      await tx.userProfile.update({
        where: { id },
        data: { status: 'inactive' },
      });
      return {
        packingLocksReleased: packingLocks.count,
        editLocksReleased: editLocks.count,
        ordersUnassigned: orders.count,
      };
    });

    await this.revokeStoreAccess(user);
    const updated = await this.prisma.userProfile.findFirst({
      where: { id },
    });
    return { ...this.publicUser(updated ?? user), handover };
  }

  /**
   * Reactivate a deactivated staff member: previous role and
   * moduleAccess were never touched, so access returns exactly as it
   * was. Central membership is restored first — if that fails the
   * profile stays inactive rather than active-but-locked-out.
   * A fresh login is required (old sessions were revoked / the
   * membership gate re-checks on every request).
   */
  async reactivate(id: string) {
    const user = await this.prisma.userProfile.findFirst({ where: { id } });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    if (user.role === 'customer') {
      throw new BadRequestException(
        'Customers are not staff and cannot be reactivated here',
      );
    }
    if (user.status === 'active') {
      return this.publicUser(user);
    }
    if (user.status !== 'inactive') {
      throw new BadRequestException(
        `Only deactivated users can be reactivated (current status: ${user.status})`,
      );
    }

    if (user.betterAuthUserId && isCentralAuthMode()) {
      const orgRole = mapUserRoleToOrgRole(user.role);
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

    const updated = await this.prisma.userProfile.update({
      where: { id },
      data: { status: 'active' },
    });
    return this.publicUser(updated);
  }

  /** Store-scoped session/membership revocation for deactivate(). */
  private async revokeStoreAccess(user: {
    id: string;
    betterAuthUserId: string | null;
  }) {
    if (!user.betterAuthUserId) return;
    if (isCentralAuthMode()) {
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
    } else {
      try {
        await baPrisma.betterAuthSession.deleteMany({
          where: { userId: user.betterAuthUserId },
        });
      } catch (err) {
        console.warn(
          `Failed to revoke BA sessions for ${user.id}`,
          err,
        );
      }
    }
  }

  private publicUser(user: any) {
    const {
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
    const user = await this.prisma.userProfile.findFirst({ where: { id } });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    if (user.role !== 'customer') {
      // Staff rows back work history/audit — never hard-delete them.
      throw new BadRequestException(
        'Staff users cannot be deleted. Deactivate them instead so their work history is preserved.',
      );
    }

    if (user.betterAuthUserId) {
      if (isCentralAuthMode()) {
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
      } else {
        try {
          await baPrisma.betterAuthUser.delete({
            where: { id: user.betterAuthUserId },
          });
        } catch (err) {
          console.warn(`Failed to delete BA user ${user.betterAuthUserId}`, err);
        }
      }
    }

    await this.prisma.userProfile.delete({ where: { id } });
    return { message: 'User deleted successfully' };
  }

  async bulkDelete(ids: string[]) {
    const users = await this.prisma.userProfile.findMany({
      where: { id: { in: ids } },
      select: { id: true, betterAuthUserId: true, role: true },
    });
    if (users.some((u) => u.role !== 'customer')) {
      throw new BadRequestException(
        'Staff users cannot be deleted. Deactivate them instead so their work history is preserved.',
      );
    }

    for (const user of users) {
      if (user.betterAuthUserId) {
        if (isCentralAuthMode()) {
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
        } else {
          try {
            await baPrisma.betterAuthUser.delete({
              where: { id: user.betterAuthUserId },
            });
          } catch (err) {
            console.warn(
              `Failed to delete BA user ${user.betterAuthUserId}`,
              err,
            );
          }
        }
      }
    }

    const result = await this.prisma.userProfile.deleteMany({
      where: { id: { in: ids } },
    });
    return { message: `${result.count} users deleted successfully` };
  }

  async bulkUpdateStatus(
    ids: string[],
    status: string,
    actor?: { userId?: string; role?: string },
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
          await this.reactivate(id);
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

  async getSettings(userId: string) {
    let settings = await this.prisma.userSettings.findFirst({
      where: { userId },
    });
    if (!settings) {
      settings = await this.prisma.userSettings.create({
        data: { userId },
      });
    }
    return settings;
  }

  async updateSettings(userId: string, dto: UpdateSettingsDto) {
    return this.prisma.userSettings.upsert({
      where: { userId },
      create: { userId, ...dto },
      update: dto,
    });
  }
}
