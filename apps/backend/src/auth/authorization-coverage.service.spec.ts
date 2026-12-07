import 'reflect-metadata';
import { Reflector } from '@nestjs/core';
import { Controller, Get } from '@nestjs/common';
import { AuthorizationCoverageService } from './authorization-coverage.service';
import { Roles } from '../common/decorators/roles.decorator';
import { Permissions } from '../common/decorators/permissions.decorator';
import { OwnScoped } from '../common/decorators/own-scoped.decorator';
import { Public } from '../common/decorators/public.decorator';

@Controller('good')
class GoodController {
  @Get('roles')
  @Roles('superadmin', 'admin')
  rolesMode() {
    return 'ok';
  }

  @Get('perms')
  @Permissions('view_orders')
  permsMode() {
    return 'ok';
  }

  @Get('own')
  @OwnScoped()
  ownMode() {
    return 'ok';
  }

  @Public()
  @Get('open')
  openMode() {
    return 'ok';
  }

  // Not a route handler — no HTTP method decorator, so it is ignored.
  helper() {
    return 'ok';
  }
}

@Controller('bad')
class BadController {
  @Get('undeclared')
  undeclared() {
    return 'ok';
  }
}

@Controller('class-roles')
@Roles('superadmin', 'admin')
class ClassRolesController {
  @Get()
  list() {
    return 'ok';
  }
}

function serviceFor(controllers: any[]) {
  const discovery = {
    getControllers: () => controllers.map((metatype) => ({ metatype })),
  } as any;
  return new AuthorizationCoverageService(discovery, new Reflector());
}

describe('AuthorizationCoverageService (boot-time gate)', () => {
  it('passes when every handler is declared or public', () => {
    const svc = serviceFor([GoodController, ClassRolesController]);
    expect(() => svc.onModuleInit()).not.toThrow();
  });

  it('refuses to start when a handler has no declaration', () => {
    const svc = serviceFor([GoodController, BadController]);
    expect(() => svc.onModuleInit()).toThrow(
      'Authorization coverage check failed for 1 handler(s) ' +
        'with no @Roles(), @Permissions(), or @OwnScoped() declaration: ' +
        'BadController.undeclared (/bad/undeclared)',
    );
  });

  it('refuses to start when zero controllers are discovered (scan broken)', () => {
    const svc = serviceFor([]);
    expect(() => svc.onModuleInit()).toThrow(
      'Authorization coverage check failed: discovered 0 controllers',
    );
  });
});
