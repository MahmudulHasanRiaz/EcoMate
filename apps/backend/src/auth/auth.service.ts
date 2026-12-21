import { getTenantContext } from '../tenancy/tenant-context';
import {
  Inject,
  Injectable,
  Optional,
  UnauthorizedException,
  ConflictException,
  BadRequestException,
  ServiceUnavailableException,
  Logger,
} from '@nestjs/common';
import { randomInt, createHash } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { CentralAuthClient } from './central-auth.client';
import { ChangePasswordDto } from './dto/change-password.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { normalizePhone } from '../common/utils/phone-utils';
import { loadEffectivePermissions } from '../common/permissions/permissions-loader';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import {
  AuthVerifyEmailTokenPresenceDrizzleRepository,
  selectAuthVerifyEmailTokenPresence,
} from './auth-verify-email-token-presence-drizzle.repository';
import {
  AuthPinnedDrizzleRepository,
  authPinned,
} from './auth-pinned-drizzle.repository';

/**
 * Identity collapse (2026-12-07, H3+M1+M3+M2): the tenant backend is no
 * longer an identity authority. Registration, login, token refresh,
 * logout and the OTP password reset lived on the central auth service
 * since Phase 3 (they answered 410 in Better Auth mode) and are deleted
 * here together with the UserProfile password/role columns and the
 * tenant-local Better Auth tables that backed them. What remains is the
 * thin-profile surface: me / updateProfile / changePassword (central)
 * and the email-verification OTP flow (kept live by open Boss decision).
 */
@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    // Central auth client (global module). @Optional so unit tests that
    // construct the service by hand keep working; the client MUST be
    // present (Nest injects it from CentralAuthModule).
    @Optional()
    private readonly centralAuth?: CentralAuthClient,
    // Packet59-C dual-path ('auth.verify-email-token-presence',
    // flag OFF): trailing @Optional so manual unit constructions
    // keep working on Prisma; AuthModule wires both in production.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private readonly flags?: ClosureFlagsService,
    // Packet60-G shadow (OFF): verify-email probe dual-read.
    @Optional()
    @Inject(SHADOW_COMPARE)
    private readonly shadow?: ShadowCompareService,
  ) {
    this.drizzleVerifyEmailTokenPresence = database
      ? new AuthVerifyEmailTokenPresenceDrizzleRepository(database)
      : undefined;
    this.pinnedRepo = database
      ? new AuthPinnedDrizzleRepository(database)
      : undefined;
  }

  private readonly pinnedRepo?: AuthPinnedDrizzleRepository;

  private pinned() {
    return authPinned(this.pinnedRepo);
  }

  private readonly drizzleVerifyEmailTokenPresence?: AuthVerifyEmailTokenPresenceDrizzleRepository;

  /**
   * Packet59-C 'auth.verify-email-token-presence' (flag OFF,
   * fail-to-Prisma): verifyEmail() token-match probe only —
   * id + email + hasToken presence boolean in SQL, stored
   * token hash never selected. Profile update, central
   * mirror and token-consume legs unchanged. Context-less /
   * flags-unwired stays Prisma; enabled-but-unwired throws
   * (selector, on the probe leg only).
   */
  private drizzleVerifyEmailTokenPresenceSelection() {
    return selectAuthVerifyEmailTokenPresence(
      this.drizzleVerifyEmailTokenPresence,
      this.flags,
    );
  }

  /**
   * Central client or a fail-closed 503 (central mode without the client).
   */
  private requireCentralAuth(): CentralAuthClient {
    if (!this.centralAuth) {
      throw new ServiceUnavailableException(
        'Central auth client is not configured',
      );
    }
    return this.centralAuth;
  }

  async me(userId: string, role?: string | null) {
    const pinned = this.pinned();
    const user = await pinned.repository.one(
      pinned.tenantId,
      'UserProfile',
      [['id', 'eq', userId]],
      {
        select: [
          'id',
          'firstName',
          'lastName',
          'username',
          'email',
          'phoneNumber',
          'status',
          'createdAt',
          'updatedAt',
          'betterAuthUserId',
        ],
      },
    );

    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    const { betterAuthUserId, ...profile } = user;
    const isEmployee = betterAuthUserId
      ? !!(await pinned.repository.one(
          pinned.tenantId,
          'Employee',
          [['betterAuthUserId', 'eq', betterAuthUserId]],
          { select: ['id'] },
        ))
      : false;

    // The role is NOT stored on the profile anymore — it comes from
    // central org membership, resolved by the guard on every request
    // and passed in here. Default 'customer' when the caller has none.
    return { ...profile, role: role ?? 'customer', isEmployee };
  }

  async updateProfile(userId: string, dto: UpdateProfileDto) {
    const data: any = {};
    if (dto.firstName !== undefined) data.firstName = dto.firstName;
    if (dto.lastName !== undefined) data.lastName = dto.lastName;
    const pinned = this.pinned();
    if (dto.email !== undefined) {
      const existing = await pinned.repository.one(
        pinned.tenantId,
        'UserProfile',
        [['email', 'eq', dto.email]],
        { select: ['id'] },
      );
      if (existing && existing.id !== userId) {
        throw new ConflictException('Email is already in use');
      }
      data.email = dto.email;
    }
    if (dto.phoneNumber !== undefined) {
      const normalized = normalizePhone(dto.phoneNumber);
      if (!normalized) throw new BadRequestException('Invalid phone number');
      data.phoneNumber = normalized;
    }

    const user = await pinned.repository.one(
      pinned.tenantId,
      'UserProfile',
      [['id', 'eq', userId]],
      { select: ['id', 'betterAuthUserId', 'firstName', 'lastName'] },
    );
    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    const updated = await pinned.repository.update(
      pinned.tenantId,
      'UserProfile',
      userId,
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
          'createdAt',
          'updatedAt',
        ],
      },
    );

    // Sync to the central service. H13: profile-sync failures
    // warn-and-swallow — they never fail the response; the tenant row
    // is already saved.
    if (user.betterAuthUserId) {
      try {
        const centralData: { name?: string; email?: string } = {};
        if (dto.email !== undefined) centralData.email = dto.email;
        if (dto.firstName !== undefined || dto.lastName !== undefined) {
          centralData.name = `${updated.firstName} ${updated.lastName}`;
        }
        if (Object.keys(centralData).length > 0) {
          await this.requireCentralAuth().updateCentralUser(
            user.betterAuthUserId,
            centralData,
          );
        }
      } catch (err) {
        this.logger.warn(
          `Failed to sync profile to central auth for user ${userId}`,
          err,
        );
      }
    }

    return updated;
  }

  async changePassword(
    userId: string,
    dto: ChangePasswordDto,
    // The caller's session cookie + tenant Host, so the service can
    // authenticate the change-password call. The controller forwards
    // them from the request.
    authContext?: { cookie?: string; host?: string },
  ) {
    if (dto.currentPassword === dto.newPassword) {
      throw new BadRequestException(
        'New password must be different from current password',
      );
    }

    const pinned = this.pinned();
    const user = await pinned.repository.one(pinned.tenantId, 'UserProfile', [
      ['id', 'eq', userId],
    ]);

    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    // The central service is authoritative for the current-password
    // check; the service call revokes other sessions
    // (revokeOtherSessions: true). There is no tenant-local password
    // to sync anymore (identity collapse) — the best-effort legacy
    // bcrypt write that used to live here is deleted, as is the
    // legacy refresh-token purge (sessions live centrally).
    await this.requireCentralAuth().changeCentralPassword(
      authContext?.cookie,
      authContext?.host,
      dto.currentPassword,
      dto.newPassword,
    );
    return { message: 'Password changed successfully' };
  }

  async sendVerificationEmail(userId: string) {
    const pinned = this.pinned();
    const user = await pinned.repository.one(
      pinned.tenantId,
      'UserProfile',
      [['id', 'eq', userId]],
      { select: ['emailVerified', 'email'] },
    );
    if (!user || user.emailVerified) return;

    const rawToken = randomInt(100000, 999999).toString();
    const hashedToken = createHash('sha256')
      .update(rawToken + (process.env['JWT_SECRET'] || ''))
      .digest('hex');

    await pinned.repository.create(pinned.tenantId, 'VerificationToken', {
      email: user.email,
        token: hashedToken,
      type: 'EMAIL_VERIFICATION',
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });

    await this.emailService.sendVerificationEmail(user.email, rawToken);
  }

  async verifyEmail(token: string) {
    const hashedToken = createHash('sha256')
      .update(token + (process.env['JWT_SECRET'] || ''))
      .digest('hex');
    const presence = this.drizzleVerifyEmailTokenPresenceSelection();
    // Packet60-G shadow (OFF): id/email/hasToken presence
    // dual-read compare (Prisma leg projected before compare,
    // stored token hash never compared); profile/central/
    // consume writes never dual-executed. Live matched shape
    // narrows to the id/email the caller actually uses.
    const probeNow = new Date();
    const pinned = this.pinned();
    const prismaLeg = async () => {
      const row = await pinned.repository.one(
        pinned.tenantId,
        'VerificationToken',
        [
          ['token', 'eq', hashedToken],
          ['type', 'eq', 'EMAIL_VERIFICATION'],
          ['usedAt', 'isNull'],
          ['expiresAt', 'gt', probeNow],
        ],
        { select: ['id', 'email'] },
      );
      return row ? { id: row.id, email: row.email, hasToken: true } : null;
    };
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleVerifyEmailTokenPresence;
    const matched = presence
      ? await presence.repository.findLiveVerificationToken(
          presence.tenantId,
          hashedToken,
          probeNow,
        )
      : ((await shadowReadOrNull(
          this.shadow,
          'auth.verify-email-token-presence',
          tenantId,
          prismaLeg,
          repo && tenantId
            ? () =>
                repo.findLiveVerificationToken(
                  tenantId,
                  hashedToken,
                  probeNow,
                )
            : null,
        )) ?? (await prismaLeg()));

    if (!matched) {
      throw new BadRequestException('Invalid or expired verification token');
    }

    const updatedUser = (await pinned.repository.updateWhere(
      pinned.tenantId,
      'UserProfile',
      [['email', 'eq', matched.email]],
      { emailVerified: true },
      { requireOne: true },
    ))!;

    if (updatedUser.betterAuthUserId) {
      // EMAIL_VERIFICATION OTP stays live (open decision): the
      // verification is mirrored to the central user. Warn-and-swallow
      // (H13).
      try {
        await this.requireCentralAuth().updateCentralUser(
          updatedUser.betterAuthUserId,
          { emailVerified: true },
        );
      } catch (err) {
        this.logger.warn(
          `Failed to sync email verification to central auth for user ${updatedUser.id}`,
          err,
        );
      }
    }

    await pinned.repository.update(
      pinned.tenantId,
      'VerificationToken',
      matched.id,
      { usedAt: new Date() },
    );

    return { message: 'Email verified successfully' };
  }

  /**
   * Delegates to the ONE permission loader (the same loader the guards
   * use), so the /auth/me response and every request agree. The role
   * here is the guard-resolved org role passed in on the request user,
   * never a stored profile role.
   */
  async computePermissionsForUser(user: {
    role?: string | null;
    betterAuthUserId?: string | null;
  }): Promise<string[]> {
    const pinned = this.pinned();
    // Structural PermissionsLoaderClient backed by pinned SQL (same
    // three reads the loader issued through Prisma, incl. the employee
    // -> accessPreset.permissions join).
    const client = {
      userPermissionOverride: {
        findFirst: async () =>
          pinned.repository.one(
            pinned.tenantId,
            'UserPermissionOverride',
            [['betterAuthUserId', 'eq', user.betterAuthUserId]],
            { select: ['overridePermissions', 'deniedPermissions'] },
          ),
      },
      employee: {
        findFirst: async () => {
          const rows = await pinned.repository.read(
            pinned.tenantId,
            (ops) =>
              ops.query(
                'SELECT e."accessPresetId" AS "accessPresetId", ' +
                  'p.permissions AS permissions FROM "Employee" e ' +
                  'LEFT JOIN "AccessPreset" p ON p.id = e."accessPresetId" ' +
                  'AND p.tenant_id = $1 ' +
                  'WHERE e.tenant_id = $1 AND e."betterAuthUserId" = $2 LIMIT 1',
                [pinned.tenantId, user.betterAuthUserId],
              ),
          );
          const row = rows[0];
          if (!row) return null;
          return {
            accessPresetId: row.accessPresetId ?? null,
            accessPreset:
              row.accessPresetId && row.permissions !== null
                ? { permissions: row.permissions }
                : null,
          };
        },
      },
      userProfile: {
        findFirst: async () =>
          pinned.repository.one(
            pinned.tenantId,
            'UserProfile',
            [['betterAuthUserId', 'eq', user.betterAuthUserId]],
            { select: ['moduleAccess'] },
          ),
      },
    };
    return loadEffectivePermissions(client as any, {
      role: user.role,
      betterAuthUserId: user.betterAuthUserId,
    });
  }
}
