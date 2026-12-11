import { Test, TestingModule } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import {
  ExecutionContext,
  ForbiddenException,
  Controller,
  Get,
} from '@nestjs/common';
import { RolesGuard } from './roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { Permissions } from '../common/decorators/permissions.decorator';
import { OwnScoped } from '../common/decorators/own-scoped.decorator';
import { Public } from '../common/decorators/public.decorator';

@Controller('demo-roles')
class DemoRolesController {
  @Get('roles')
  @Roles('superadmin', 'admin', 'employee')
  rolesMode() {
    return 'ok';
  }

  @Get('perms-only')
  @Permissions('view_orders')
  permsOnly() {
    return 'ok';
  }

  @Get('own')
  @OwnScoped()
  own() {
    return 'ok';
  }

  @Get('none')
  none() {
    return 'ok';
  }
}

@Controller('demo-roles-public')
class DemoRolesPublicController {
  @Public()
  @Get()
  publicList() {
    return 'ok';
  }

  @Get('admin')
  @Roles('admin')
  protectedList() {
    return 'ok';
  }
}

@Controller('demo-roles-class')
@Roles('superadmin', 'admin')
class DemoClassRolesController {
  @Get()
  list() {
    return 'ok';
  }
}

describe('RolesGuard', () => {
  let guard: RolesGuard;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [RolesGuard, Reflector],
    }).compile();
    guard = module.get<RolesGuard>(RolesGuard);
  });

  const createContext = (
    user: any,
    handler: (...args: any[]) => any,
    controller: any = DemoRolesController,
  ): ExecutionContext =>
    ({
      getHandler: () => handler,
      getClass: () => controller,
      switchToHttp: () => ({
        getRequest: () => ({ user }),
      }),
    }) as any;

  const createAnonymousContext = (
    handler: (...args: any[]) => any,
    controller: any,
  ): ExecutionContext =>
    ({
      getHandler: () => handler,
      getClass: () => controller,
      switchToHttp: () => ({
        getRequest: () => ({}),
      }),
    }) as any;

  describe('default-deny: no authorization declaration', () => {
    it('denies when no role metadata present', () => {
      expect(() =>
        guard.canActivate(
          createContext(
            { role: 'admin' },
            DemoRolesController.prototype.none,
          ),
        ),
      ).toThrow(ForbiddenException);
    });

    it('denies with the AUTHORIZATION_MISSING code', () => {
      let err: unknown;
      try {
        guard.canActivate(
          createContext(
            { role: 'admin' },
            DemoRolesController.prototype.none,
          ),
        );
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as ForbiddenException).getResponse()).toEqual({
        statusCode: 403,
        code: 'AUTHORIZATION_MISSING',
        message:
          'This route has no @Roles(), @Permissions(), or @OwnScoped() declaration',
      });
    });

    it('passes a permissions-only handler (PermissionsGuard enforces it)', () => {
      const result = guard.canActivate(
        createContext(
          { role: 'customer', permissions: [] },
          DemoRolesController.prototype.permsOnly,
        ),
      );
      expect(result).toBe(true);
    });

    it('passes an @OwnScoped() handler for an authenticated user', () => {
      const result = guard.canActivate(
        createContext(
          { userId: 'u1', role: 'customer' },
          DemoRolesController.prototype.own,
        ),
      );
      expect(result).toBe(true);
    });

    it('denies an @OwnScoped() handler with no request.user', () => {
      expect(() =>
        guard.canActivate(
          createAnonymousContext(
            DemoRolesController.prototype.own,
            DemoRolesController,
          ),
        ),
      ).toThrow(ForbiddenException);
    });
  });

  describe('@Public() short-circuit', () => {
    it('passes a @Public() handler for a fully anonymous request', () => {
      const result = guard.canActivate(
        createAnonymousContext(
          DemoRolesPublicController.prototype.publicList,
          DemoRolesPublicController,
        ),
      );
      expect(result).toBe(true);
    });

    it('still enforces @Roles() on a non-public handler of the same controller', () => {
      expect(() =>
        guard.canActivate(
          createContext(
            { role: 'employee' },
            DemoRolesPublicController.prototype.protectedList,
            DemoRolesPublicController,
          ),
        ),
      ).toThrow(ForbiddenException);
    });
  });

  describe('@Roles() enforcement', () => {
    it('passes when the user role is listed', () => {
      const result = guard.canActivate(
        createContext(
          { role: 'employee' },
          DemoRolesController.prototype.rolesMode,
        ),
      );
      expect(result).toBe(true);
    });

    it('passes a superadmin even when superadmin is not listed', () => {
      const result = guard.canActivate(
        createContext(
          { role: 'superadmin' },
          DemoRolesPublicController.prototype.protectedList,
          DemoRolesPublicController,
        ),
      );
      expect(result).toBe(true);
    });

    it('denies an unlisted role with ROLE_DENIED', () => {
      let err: unknown;
      try {
        guard.canActivate(
          createContext(
            { role: 'customer' },
            DemoRolesController.prototype.rolesMode,
          ),
        );
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as ForbiddenException).getResponse()).toEqual({
        statusCode: 403,
        code: 'ROLE_DENIED',
        message: 'Your role cannot access this area',
      });
    });

    it('denies when there is no user at all', () => {
      expect(() =>
        guard.canActivate(
          createAnonymousContext(
            DemoRolesController.prototype.rolesMode,
            DemoRolesController,
          ),
        ),
      ).toThrow(ForbiddenException);
    });
  });

  describe('class-level @Roles()', () => {
    it('passes when the user role is listed on the class', () => {
      const result = guard.canActivate(
        createContext(
          { role: 'admin' },
          DemoClassRolesController.prototype.list,
          DemoClassRolesController,
        ),
      );
      expect(result).toBe(true);
    });

    it('denies an unlisted role on a class-level gate', () => {
      expect(() =>
        guard.canActivate(
          createContext(
            { role: 'employee' },
            DemoClassRolesController.prototype.list,
            DemoClassRolesController,
          ),
        ),
      ).toThrow(ForbiddenException);
    });
  });
});
