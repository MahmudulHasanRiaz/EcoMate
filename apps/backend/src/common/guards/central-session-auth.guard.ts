// Phase 3 central-auth cutover — the central session guard.
//
// Verifies the Better Auth session against the CENTRAL auth service over
// HTTP (never the tenant BA instance, never the auth DB directly). This
// is the ONLY auth guard since the identity collapse (2026-12-07): the
// legacy DualModeAuthGuard and the TENANT_AUTH_MODE flag are deleted,
// and the tenant DB stores no password or role.
//
// Contract (Phase 1 §6 + survey §16, as amended by the collapse):
// - Forward BOTH cookies (session token + session_data) AND the tenant
//   Host header on the server-to-server call. Without the tenant Host
//   the service fails closed with 500 `auth_handler_error` (unknown
//   hosts are not in its allowlist) — the most likely first canary
//   failure, so Host forwarding is explicit and tested.
// - `disableCookieCache=true` on every verification: the guard computes
//   roles + impersonation on every request, so every check is sensitive.
//   The 45 s in-memory LRU inside CentralAuthClient is the performance
//   cache, not BA's cookie cache. (Org membership is re-checked on
//   every request, uncached — a demotion must take effect immediately.)
// - Fail CLOSED on auth-service outage: 503 on protected routes.
//   Public routes pass through without a user when the service is down
//   (matching the old guard, which swallowed BA errors on public paths).
// - `session_data` alone never authenticates (the client returns null
//   without an upstream call when there is no session-token cookie).
// - Impersonation: `session.impersonatedBy` → `imp` / `impActor`, with
//   `impActor` = the CENTRAL user id (Phase 1 §6). This FLIPS the old
//   bridge, which preferred the operator email — recorded in the
//   evidence (BUILD-SUMMARY.md).
// - Role comes from org membership, resolved on EVERY request — the
//   profile stores no role. A member of the host org is staff with the
//   mapped org role; anyone else is a customer. Staff markers without
//   membership (an Employee row or module-access marks) fail closed
//   with 403 ORG_NOT_MEMBER instead of silently landing as a customer:
//   that is a revoked staff account, not a shopper.
// - Customers prove the tenant relationship through their CustomerProfile
//   link, never through org membership (D4). The resolved
//   `customerProfileId` is stamped on `request.user` — order/customer
//   endpoints match on it, never on a user id.
// - `activeOrganizationId` is NOT a gate: membership in the host org is.
//   A multi-org owner visiting tenant B with active org A is allowed.
// - Permissions come from the ONE loader (loadEffectivePermissions) —
//   one DB re-read per call via the pinned SQL client, never
//   the session object. A loader error denies fail-closed (401).
import {
  ForbiddenException,
  Injectable,
  UnauthorizedException,
  ExecutionContext,
  Inject,
  Optional,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { type UserRole } from '../../database/shared-types';
import {
  CentralAuthClient,
  CentralSession,
  mapOrgRoleToUserRole,
} from '../../auth/central-auth.client';
import { PrismaService } from '../../prisma/prisma.service';
import { getTenantContext } from '../../tenancy/tenant-context';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { loadEffectivePermissions } from '../permissions/permissions-loader';
import { forbidden } from '../errors/forbidden';
import {
  laneDPinned,
  type LaneDPinnedClient,
} from '../lane-d-pinned-drizzle.repository';
import { DATABASE_SERVICE } from '../../database/database.module';
import type { DatabaseService } from '../../database/database.service';

@Injectable()
export class CentralSessionAuthGuard {
  private readonly db: LaneDPinnedClient;
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
    private readonly centralAuth: CentralAuthClient,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
  ) {
    this.db = laneDPinned(database, prisma);}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(
      IS_PUBLIC_KEY,
      [context.getHandler(), context.getClass()],
    );
    const request = context.switchToHttp().getRequest();
    const cookie: string | undefined = request.headers?.cookie;
    const host =
      getTenantContext()?.canonicalHost ??
      (request.headers?.host as string | undefined);

    let session: CentralSession | null;
    try {
      session = await this.centralAuth.getSession(cookie, host);
    } catch (err) {
      // Outage: fail closed on protected routes; public routes pass
      // through without a user (old-guard behaviour).
      if (isPublic) return true;
      throw err;
    }

    if (!session?.user) {
      if (isPublic) return true;
      throw new UnauthorizedException('Authentication required');
    }

    const centralUserId = session.user.id;
    const tenantId = this.centralAuth.resolveTenantIdForOrg();
    const impersonated = session.session?.impersonatedBy != null;
    const impersonationActor = impersonated
      ? (session.session?.impersonatedBy as string)
      : null;

    // Membership and profile are independent reads — run them together
    // instead of serially on every staff request. The membership result
    // is only consumed for staff profiles below.
    const memberPromise = this.centralAuth
      .getOrganizationMember(cookie, host, tenantId, centralUserId)
      .catch((err) => ({ __error: err }) as const);
    let profile = await this.db.userProfile.findFirst({
      where: { betterAuthUserId: centralUserId },
    });

    if (!profile) {
      profile = await this.autoCreateProfile(session, tenantId, cookie, host);
    }
    if (!profile) {
      // autoCreateProfile throws or returns a profile; this is only
      // here so the type is non-null below (and as a fail-closed belt
      // if that ever changes).
      throw new UnauthorizedException('Failed to create user profile');
    }

    // Account status — same gate as the legacy guard.
    if (profile.status !== 'active') {
      throw new UnauthorizedException('Account is not active');
    }

    // Role is org membership, resolved on EVERY request — the profile
    // stores no role (identity collapse 2026-12-07). A member of the
    // host org is staff with the mapped org role; anyone else is a
    // customer whose CustomerProfile link is resolved below.
    const memberResult = await memberPromise;
    if (memberResult && typeof memberResult === 'object') {
      throw memberResult.__error;
    }
    const orgRole = memberResult as string | null;
    let role: UserRole = 'customer';
    let customerProfileId: string | undefined;
    if (orgRole) {
      const mapped = mapOrgRoleToUserRole(orgRole);
      if (!mapped) {
        throw new UnauthorizedException(
          'Unknown organization role for this tenant',
        );
      }
      role = mapped;
    } else {
      // No membership: staff markers without membership are a REVOKED
      // staff account, not a shopper — fail closed (see the contract
      // above). Genuine customers carry neither marker.
      const staffMarker = await this.db.employee.findFirst({
        where: { betterAuthUserId: centralUserId },
        select: { id: true },
      });
      if (staffMarker || (profile.moduleAccess?.length ?? 0) > 0) {
        throw forbidden(
          'ORG_NOT_MEMBER',
          'You are not a member of this organization',
        );
      }
      const customerProfile = await this.db.customerProfile.upsert({
        where: {
          tenantId_betterAuthUserId: {
            tenantId,
            betterAuthUserId: centralUserId,
          },
        },
        create: {
          id: profile.id,
          betterAuthUserId: centralUserId,
          phone: '',
          email: session.user.email || profile.email,
          name: `${profile.firstName} ${profile.lastName}`.trim() || 'Customer',
        },
        update: {},
      });
      customerProfileId = customerProfile.id;
    }

    let permissions: string[];
    try {
      permissions = await loadEffectivePermissions(this.db, {
        role,
        betterAuthUserId: centralUserId,
        moduleAccess: profile.moduleAccess,
      });
    } catch {
      // Loader errors deny fail-closed (its docstring's guard policy).
      throw new UnauthorizedException('Failed to load permissions');
    }

    request.user = {
      ...profile,
      userId: profile.id,
      role,
      ...(customerProfileId ? { customerProfileId } : {}),
      permissions,
      impersonated,
      ...(impersonationActor ? { impersonationActor } : {}),
      betterAuthSession: session,
    };
    if (impersonated) {
      const tenantContext = getTenantContext();
      if (tenantContext) {
        tenantContext.impersonation = {
          impersonated: true,
          actor: impersonationActor,
        };
      }
    }
    return true;
  }

  /**
   * No UserProfile for this central user yet: decide staff vs customer
   * from the session's org list (the host org is the tenant id).
   * - Host org in the list → staff: fetch the member role (unknown org
   *   role → 401). The role is NOT stored — the guard resolves it from
   *   membership on every request.
   * - List non-empty but host org absent → 403 (staff of another tenant).
   * - List empty → plain user → customer profile (+ CustomerProfile).
   */
  private async autoCreateProfile(
    session: CentralSession,
    tenantId: string,
    cookie: string | undefined,
    host: string | undefined,
  ): Promise<any> {
    const sessionUser = session.user;
    const orgs = await this.centralAuth.listOrganizations(cookie, host);
    let isStaff = false;
    if (orgs.some((o) => o.id === tenantId)) {
      const orgRole = await this.centralAuth.getOrganizationMember(
        cookie,
        host,
        tenantId,
        sessionUser.id,
      );
      const mapped = orgRole ? mapOrgRoleToUserRole(orgRole) : null;
      if (!mapped) {
        throw new UnauthorizedException(
          'Unknown organization role for this tenant',
        );
      }
      isStaff = true;
    } else if (orgs.length > 0) {
      throw forbidden(
        'ORG_NOT_MEMBER',
        'You are not a member of this organization',
      );
    }

    const create = async () => {
      const nameParts = (sessionUser.name || sessionUser.email || 'User').split(
        ' ',
      );
      const firstName = nameParts[0] || 'User';
      const lastName = nameParts.slice(1).join(' ') || 'User';
      const baseUsername = (sessionUser.email || 'user').split('@')[0];
      let username = baseUsername;
      let counter = 1;
      while (
        await this.db.userProfile.findFirst({ where: { username } })
      ) {
        username = `${baseUsername}${counter++}`;
      }
      const newProfile = await this.db.userProfile.create({
        data: {
          firstName,
          lastName,
          username,
          email: sessionUser.email || '',
          phoneNumber: '',
          emailVerified: sessionUser.emailVerified || false,
          betterAuthUserId: sessionUser.id,
        },
      });
      await this.db.userSettings.create({
        data: { userId: newProfile.id },
      });
      if (!isStaff) {
        await this.db.customerProfile.upsert({
          where: {
            tenantId_betterAuthUserId: {
              tenantId,
              betterAuthUserId: sessionUser.id,
            },
          },
          create: {
            id: newProfile.id,
            betterAuthUserId: sessionUser.id,
            phone: '',
            email: sessionUser.email || '',
            name: `${firstName} ${lastName}`.trim() || 'Customer',
          },
          update: {},
        });
      }
      return newProfile;
    };

    try {
      return await create();
    } catch {
      // Race: another concurrent request created the profile first.
      const existing = await this.db.userProfile.findFirst({
        where: { betterAuthUserId: sessionUser.id },
      });
      if (!existing) {
        throw new UnauthorizedException('Failed to create user profile');
      }
      return existing;
    }
  }
}
