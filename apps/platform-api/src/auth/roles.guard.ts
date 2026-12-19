import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PLATFORM_ROLES_KEY } from './roles.decorator';

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const roles = this.reflector.getAllAndOverride<string[]>(
      PLATFORM_ROLES_KEY,
      [context.getHandler(), context.getClass()],
    );
    // Default-deny: applying this guard without @PlatformRoles must
    // not silently admit every platform user.
    if (!roles || roles.length === 0) {
      throw new ForbiddenException('Insufficient platform role');
    }

    const user = context.switchToHttp().getRequest().platformUser;
    if (!user || !roles.includes(user.role)) {
      throw new ForbiddenException('Insufficient platform role');
    }
    return true;
  }
}
