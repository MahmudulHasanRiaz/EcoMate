import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { RequestMethod } from '@nestjs/common';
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
 * Authorization coverage: fails when any non-public handler carries neither
 * @Roles() nor @Permissions()/@PermissionsAny() nor @OwnScoped().
 *
 * RolesGuard and PermissionsGuard are default-deny, so a handler without
 * any of those declarations is unreachable at runtime — and the boot-time
 * AuthorizationCoverageService refuses to start with one. This spec is
 * the test-time mirror of that gate: it fails in CI before the code ever
 * reaches a boot. There is deliberately NO allowlist here: a handler
 * that is legitimately open to any authenticated user must carry an
 * explicit @OwnScoped() (and scope every read/write to
 * @CurrentUser().userId) instead of living in a list nobody sees at
 * runtime.
 *
 * This spec DISCOVERS controllers by scanning src/ for *.controller.ts, so
 * a new controller is checked automatically — there is no list to forget
 * to update.
 */

const SRC_DIR = path.resolve(__dirname, '..');

interface HandlerInfo {
  controller: string;
  method: string;
  httpMethod: RequestMethod;
  path: string;
  roles: string[];
  permissions: string[];
  ownScoped: boolean;
  isPublic: boolean;
}

function discoverControllers(): HandlerInfo[] {
  const files = fs
    .globSync('**/*.controller.ts', { cwd: SRC_DIR })
    .map((f) => path.join(SRC_DIR, f));
  const handlers: HandlerInfo[] = [];

  for (const file of files) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(file);
    const controllers = Object.values(mod).filter(
      (v: any) =>
        typeof v === 'function' && /Controller$/.test(v.name || ''),
    ) as any[];
    expect(controllers.length).toBeGreaterThan(0);
    for (const Controller of controllers) {
      const prefix: string =
        Reflect.getMetadata(PATH_METADATA, Controller) ?? '';
      const classRoles: string[] =
        Reflect.getMetadata(ROLES_KEY, Controller) ?? [];
      const classPermissions: string[] = [
        ...(Reflect.getMetadata(PERMISSIONS_KEY, Controller) ?? []),
        ...(Reflect.getMetadata(PERMISSIONS_ANY_KEY, Controller) ?? []),
      ];
      const classPublic =
        Reflect.getMetadata(IS_PUBLIC_KEY, Controller) === true;
      const classOwnScoped =
        Reflect.getMetadata(OWN_SCOPED_KEY, Controller) === true;
      for (const name of Object.getOwnPropertyNames(Controller.prototype)) {
        if (name === 'constructor') continue;
        const fn = Controller.prototype[name];
        const httpMethod: RequestMethod | undefined = Reflect.getMetadata(
          METHOD_METADATA,
          fn,
        );
        if (httpMethod === undefined) continue;
        const subPath: string =
          Reflect.getMetadata(PATH_METADATA, fn) ?? '';
        const roles: string[] =
          Reflect.getMetadata(ROLES_KEY, fn) ?? classRoles;
        const permissions: string[] = [
          ...(Reflect.getMetadata(PERMISSIONS_KEY, fn) ?? []),
          ...(Reflect.getMetadata(PERMISSIONS_ANY_KEY, fn) ?? []),
          ...classPermissions,
        ];
        const isPublic =
          Reflect.getMetadata(IS_PUBLIC_KEY, fn) === true || classPublic;
        const ownScoped =
          Reflect.getMetadata(OWN_SCOPED_KEY, fn) === true || classOwnScoped;
        handlers.push({
          controller: Controller.name,
          method: name,
          httpMethod,
          path: `/${prefix}/${subPath}`.replace(/\/+/g, '/'),
          roles: [...roles],
          permissions: [...permissions],
          ownScoped,
          isPublic,
        });
      }
    }
  }
  return handlers;
}

describe('authorization coverage', () => {
  const handlers = discoverControllers();

  it('discovers every controller in the tree', () => {
    const controllers = [...new Set(handlers.map((h) => h.controller))].sort();
    // If this list grows, the checks below cover the new controller
    // automatically; update this count only when a controller is added or
    // removed on purpose.
    expect(controllers.length).toBeGreaterThan(100);
    expect(handlers.length).toBeGreaterThan(500);
  });

  it('every non-public handler carries @Roles(), @Permissions(), or @OwnScoped()', () => {
    const missing: string[] = [];
    for (const h of handlers) {
      if (h.isPublic) continue;
      if (h.roles.length === 0 && h.permissions.length === 0 && !h.ownScoped) {
        missing.push(`${h.controller}.${h.method} (${h.path})`);
      }
    }
    expect(missing).toEqual([]);
  });
});
