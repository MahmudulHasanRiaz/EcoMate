import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { DiscoveryService, Reflector } from '@nestjs/core';
// These constants are NOT exported from '@nestjs/common' itself in Nest 11;
// the constants subpath is the source of truth ('path', 'method').
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import {
  PERMISSIONS_KEY,
  PERMISSIONS_ANY_KEY,
} from '../common/decorators/permissions.decorator';
import { OWN_SCOPED_KEY } from '../common/decorators/own-scoped.decorator';
import { IS_PUBLIC_KEY } from '../common/decorators/public.decorator';

/**
 * Boot-time fail-closed gate for the authorization boundary — the runtime
 * mirror of `src/auth/authorization-coverage.spec.ts` and the analogue of
 * `RlsCoverageService` (which refuses to start with an unprotected
 * tenant-scoped table).
 *
 * RolesGuard and PermissionsGuard are default-deny, so a handler with no
 * @Roles()/@Permissions()/@OwnScoped() declaration is already unreachable
 * at runtime. This service makes that failure loud at boot instead of
 * silent in production: it scans every registered controller and refuses
 * to start when a non-@Public() handler carries no authorization
 * declaration, so a forgotten decorator is caught on deploy, not by a
 * customer hitting a 403 (or, before default-deny, by an open route).
 *
 * Discovers controllers via DiscoveryService, so a new controller is
 * checked automatically — there is no list to forget to update, and no
 * allowlist: every gap must be fixed on the handler (add a decorator)
 * or the handler made explicitly @Public().
 */
@Injectable()
export class AuthorizationCoverageService implements OnModuleInit {
  private readonly logger = new Logger(AuthorizationCoverageService.name);

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly reflector: Reflector,
  ) {}

  onModuleInit(): void {
    const controllers = this.discovery.getControllers();
    if (controllers.length === 0) {
      throw new Error(
        'Authorization coverage check failed: discovered 0 controllers ' +
          '(is DiscoveryService wired up?)',
      );
    }

    const missing: string[] = [];
    let handlers = 0;
    for (const wrapper of controllers) {
      const Controller = (wrapper as { metatype?: unknown }).metatype as any;
      if (typeof Controller !== 'function' || !Controller.prototype) continue;
      const prefix: string =
        Reflect.getMetadata(PATH_METADATA, Controller) ?? '';
      for (const name of Object.getOwnPropertyNames(Controller.prototype)) {
        if (name === 'constructor') continue;
        const fn = Controller.prototype[name];
        if (Reflect.getMetadata(METHOD_METADATA, fn) === undefined) continue;
        handlers += 1;
        const subPath: string = Reflect.getMetadata(PATH_METADATA, fn) ?? '';
        const path = `/${prefix}/${subPath}`.replace(/\/+/g, '/');
        const isPublic = this.reflector.getAllAndOverride<boolean>(
          IS_PUBLIC_KEY,
          [fn, Controller],
        );
        if (isPublic === true) continue;
        const roles = this.reflector.getAllAndOverride<string[]>(ROLES_KEY, [
          fn,
          Controller,
        ]);
        const permissions = this.reflector.getAllAndOverride<string[]>(
          PERMISSIONS_KEY,
          [fn, Controller],
        );
        const permissionsAny = this.reflector.getAllAndOverride<string[]>(
          PERMISSIONS_ANY_KEY,
          [fn, Controller],
        );
        const ownScoped = this.reflector.getAllAndOverride<boolean>(
          OWN_SCOPED_KEY,
          [fn, Controller],
        );
        const hasDeclaration =
          (roles && roles.length > 0) ||
          (permissions && permissions.length > 0) ||
          (permissionsAny && permissionsAny.length > 0) ||
          ownScoped === true;
        if (!hasDeclaration) {
          missing.push(`${Controller.name}.${name} (${path})`);
        }
      }
    }

    if (missing.length > 0) {
      throw new Error(
        `Authorization coverage check failed for ${missing.length} handler(s) ` +
          `with no @Roles(), @Permissions(), or @OwnScoped() declaration: ${missing.join(', ')}`,
      );
    }

    this.logger.log(
      `Authorization coverage verified: ${handlers} handler(s) across ` +
        `${controllers.length} controller(s)`,
    );
  }
}
