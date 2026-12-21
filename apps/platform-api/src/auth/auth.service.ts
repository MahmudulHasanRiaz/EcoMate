import {
  BadRequestException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { AuditService } from '../common/audit.service';
import {
  InjectPlatformDatabase,
  PlatformDatabaseService,
  mintOperatorContext,
  type PlatformRole,
} from '../database';
import {
  AUTH_READ_PURPOSE,
  platformMeRow,
  type AuthActor,
} from './auth.reads.drizzle';
import {
  AUTH_WRITE_PURPOSE,
  updatePlatformUserAvatar,
} from './auth.writes.drizzle';
import { CentralAuthClient } from './central-auth.client';
import { ChangePasswordDto } from './dto/change-password.dto';

export interface PlatformSessionUser {
  id: string;
  email: string;
  name: string;
  role: string;
  /** Custom avatar object key (null = Gravatar/initials fallback). */
  avatarKey: string | null;
}

/** Authenticated operator identity for context minting. */
export type { AuthActor };

/**
 * Better Auth only: identity, password, MFA and sessions live in the
 * central auth service. This service is the console-facing shim for
 * the operator profile row (`/auth/me`, avatar) plus change-password
 * and logout forwarding to Better Auth. There is no local password,
 * JWT, refresh token or TOTP state to keep in sync.
 */
@Injectable()
export class AuthService {
  constructor(
    private readonly audit: AuditService,
    private readonly centralAuth: CentralAuthClient,
    @InjectPlatformDatabase()
    private readonly platformDb: PlatformDatabaseService,
  ) {}

  private readCtx(actor: AuthActor | undefined) {
    if (!actor?.id || !actor?.role) {
      throw new BadRequestException('Operator identity is required for this read');
    }
    return mintOperatorContext({
      operatorId: actor.id,
      role: actor.role as PlatformRole,
      purpose: AUTH_READ_PURPOSE,
      operationClass: 'read',
    });
  }

  private writeCtx(actor: AuthActor | undefined) {
    if (!actor?.id || !actor?.role) {
      throw new BadRequestException(
        'Operator identity is required for this write',
      );
    }
    return mintOperatorContext({
      operatorId: actor.id,
      role: actor.role as PlatformRole,
      purpose: AUTH_WRITE_PURPOSE,
      operationClass: 'write',
    });
  }

  /**
   * Change password via Better Auth (revokes other sessions there).
   * A BA failure (wrong current password → 401) changes nothing.
   */
  async changePassword(
    userId: string,
    dto: ChangePasswordDto,
    cookie: string | undefined,
    host: string | undefined,
    actor?: AuthActor,
  ) {
    const row = await this.platformDb.withPlatform(
      this.readCtx(actor),
      (tx) => platformMeRow(tx, userId),
    );
    if (row.status !== 'ACTIVE') {
      throw new UnauthorizedException('Platform account is not active');
    }
    if (dto.newPassword === dto.currentPassword) {
      throw new BadRequestException(
        'New password must be different from the current password',
      );
    }
    await this.centralAuth.changeCentralPassword(
      cookie,
      host,
      dto.currentPassword,
      dto.newPassword,
    );
    await this.audit.record({
      actorId: userId,
      action: 'auth.password.change',
      entity: 'PlatformUser',
      entityId: userId,
      after: { sessionsRevoked: true },
    });
    return { success: true };
  }

  /**
   * Logout shim for scripts: signs the BA session out via the
   * forwarded cookies. Best-effort — an auth-service outage still
   * reports success (the console's own logout is BA `signOut` from
   * the browser). No cookie → nothing to revoke, still success.
   */
  async logout(cookie: string | undefined, host: string | undefined) {
    let userId: string | undefined;
    try {
      const session = await this.centralAuth.getSession(cookie, host);
      userId = session?.user?.id;
      if (userId) {
        await this.centralAuth.signOutCentral(cookie, host);
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[auth] logout: BA sign-out failed (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    if (userId) {
      await this.audit.record({
        actorId: userId,
        action: 'auth.logout',
        entity: 'PlatformUser',
        entityId: userId,
      });
    }
    return { success: true };
  }

  async me(
    userId: string,
    twoFactorEnabled?: boolean,
    actor?: AuthActor,
  ) {
    const row = await this.platformDb.withPlatform(
      this.readCtx(actor),
      (tx) => platformMeRow(tx, userId),
    );
    return {
      ...row,
      // MFA state is Better Auth's; the guard stashes it on the
      // request and the controller passes it through. Without it
      // (direct callers) report false rather than a stale local flag.
      mfaEnabled: twoFactorEnabled === true,
    };
  }

  /**
   * PATCH /auth/me — avatar only. The caller passes a media-library
   * asset id (from the MediaPicker) or null to remove the custom photo;
   * the API stores the asset's object KEY, never a URL (StackMate M-23).
   * The key embeds a random UUID, so it doubles as the unguessable token
   * for the public serve endpoint GET /public/avatar/:userId?k=<key>.
   * Returns the updated /me view.
   */
  async updateMe(
    userId: string,
    dto: { avatarAssetId?: string | null },
    actor?: AuthActor,
  ) {
    if (dto.avatarAssetId !== undefined) {
      const result = await this.platformDb.withPlatform(
        this.writeCtx(actor),
        (tx) =>
          updatePlatformUserAvatar(tx, {
            userId,
            avatarAssetId: dto.avatarAssetId ?? null,
          }),
        {
          audit: (r) => ({
            action: 'auth.avatar.update',
            entity: 'PlatformUser',
            entityId: userId,
            before: { avatarSet: r.beforeAvatarSet },
            after: { avatarSet: r.afterAvatarSet },
          }),
        },
      );
      return result.me;
    }
    return this.me(userId, undefined, actor);
  }
}
