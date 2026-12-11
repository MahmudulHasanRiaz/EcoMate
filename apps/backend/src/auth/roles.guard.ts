import { Injectable, CanActivate, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import {
  PERMISSIONS_KEY,
  PERMISSIONS_ANY_KEY,
} from '../common/decorators/permissions.decorator';
import { OWN_SCOPED_KEY } from '../common/decorators/own-scoped.decorator';
import { IS_PUBLIC_KEY } from '../common/decorators/public.decorator';
import { forbidden } from '../common/errors/forbidden';

/**
 * Default-deny: a non-@Public() handler must declare @Roles(),
 * @Permissions()/@PermissionsAny(), or @OwnScoped() — a handler with none
 * of those is unreachable by design, not open to every authenticated user.
 *
 * The two guards share one rule and defer to each other: this guard
 * enforces @Roles() when present, passes when only @Permissions() (or
 * @OwnScoped()) is declared — PermissionsGuard enforces that side — and
 * denies when nothing is declared at all. A permissions-only handler
 * (preset supremacy) must therefore NOT be denied here, and a roles-only
 * handler must NOT be denied by PermissionsGuard.
 */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    // Strict === true: @Public() always stores boolean true, and a
    // non-boolean value here means the metadata is not a public marking.
    if (isPublic === true) return true;

    const requiredRoles = this.reflector.getAllAndOverride<string[]>(
      ROLES_KEY,
      [context.getHandler(), context.getClass()],
    );
    const requiredPermissions = this.reflector.getAllAndOverride<string[]>(
      PERMISSIONS_KEY,
      [context.getHandler(), context.getClass()],
    );
    const requiredAnyPermissions = this.reflector.getAllAndOverride<string[]>(
      PERMISSIONS_ANY_KEY,
      [context.getHandler(), context.getClass()],
    );
    const ownScoped = this.reflector.getAllAndOverride<boolean>(
      OWN_SCOPED_KEY,
      [context.getHandler(), context.getClass()],
    );

    const hasDeclaration =
      (requiredRoles && requiredRoles.length > 0) ||
      (requiredPermissions && requiredPermissions.length > 0) ||
      (requiredAnyPermissions && requiredAnyPermissions.length > 0) ||
      ownScoped === true;
    if (!hasDeclaration) {
      throw forbidden(
        'AUTHORIZATION_MISSING',
        'This route has no @Roles(), @Permissions(), or @OwnScoped() declaration',
      );
    }

    // Own-scoped handlers are open to any authenticated user by design —
    // but only an authenticated one: the auth guard runs before this
    // guard, so a missing request.user here means the auth chain was
    // bypassed, not a legitimate anonymous caller.
    if (!requiredRoles || requiredRoles.length === 0) {
      if (ownScoped === true) {
        const { user } = context.switchToHttp().getRequest();
        if (!user) {
          throw forbidden(
            'AUTHORIZATION_MISSING',
            'This route requires an authenticated user',
          );
        }
      }
      return true;
    }

    const { user } = context.switchToHttp().getRequest();
    if (user?.role === 'superadmin') {
      return true;
    }
    if (requiredRoles.includes(user?.role)) return true;
    throw forbidden('ROLE_DENIED', 'Your role cannot access this area');
  }
}
