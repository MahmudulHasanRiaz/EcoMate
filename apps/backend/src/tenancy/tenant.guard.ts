import {
import { forbidden } from '../common/errors/forbidden';
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { getTenantContext } from './tenant-context';
import { SKIP_TENANT_KEY } from './skip-tenant.decorator';

@Injectable()
export class TenantGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const skip = this.reflector.getAllAndOverride<boolean>(SKIP_TENANT_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (skip) return true;

    if (getTenantContext()?.tenantId) return true;

    throw forbidden('TENANT_CONTEXT_REQUIRED', 'Tenant context is required');
  }
}
