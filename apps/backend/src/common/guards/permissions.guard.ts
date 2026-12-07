import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  PERMISSIONS_KEY,
  PERMISSIONS_ANY_KEY,
} from '../decorators/permissions.decorator';
import { ROLES_KEY } from '../decorators/roles.decorator';
import { OWN_SCOPED_KEY } from '../decorators/own-scoped.decorator';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { forbidden } from '../errors/forbidden';

/**
 * Default-deny: a non-@Public() handler must declare @Roles(),
 * @Permissions()/@PermissionsAny(), or @OwnScoped() — a handler with none
 * of those is unreachable by design, not open to every authenticated user.
 *
 * This guard enforces @Permissions()/@PermissionsAny() when present and
 * passes when only @Roles() (or @OwnScoped()) is declared — RolesGuard
 * enforces that side. See RolesGuard for the shared rule.
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    /**
     * `@Public()` routes are served to anonymous storefront traffic, so they can
     * never carry a `request.user` and therefore have no permissions to check.
     * Without this short-circuit, adding a class-level `@Permissions(...)` to a
     * controller that also exposes a public handler (e.g. `GET /products`)
     * would 403 anonymous requests — the handler metadata would no longer be
     * able to opt out on its own. Uses the same metadata lookup shape as the feature guard.
     */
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
    if (
      (!requiredPermissions || requiredPermissions.length === 0) &&
      (!requiredAnyPermissions || requiredAnyPermissions.length === 0)
    ) {
      if (ownScoped === true) {
        const request = context.switchToHttp().getRequest();
        if (!request.user) {
          throw forbidden(
            'AUTHORIZATION_MISSING',
            'This route requires an authenticated user',
          );
        }
      }
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const userPermissions: string[] = request.user?.permissions || [];

    if (requiredPermissions && requiredPermissions.length > 0) {
      const hasAll = requiredPermissions.every((perm) =>
        userPermissions.includes(perm),
      );
      if (!hasAll) {
        throw forbidden('PERMISSION_DENIED', 'Insufficient permissions');
      }
    }

    if (requiredAnyPermissions && requiredAnyPermissions.length > 0) {
      const hasAny = requiredAnyPermissions.some((perm) =>
        userPermissions.includes(perm),
      );
      if (!hasAny) {
        throw forbidden('PERMISSION_DENIED', 'Insufficient permissions');
      }
    }

    return true;
  }
}
