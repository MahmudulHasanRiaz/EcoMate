import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { isDirectPlatformServiceRequest } from '../common/rate-limit/internal-request';

/**
 * Authenticates the platform control plane when it pushes an entitlement
 * refresh to a tenant instance. Mirrors the registry-sync call direction
 * (`x-platform-service-token` + INTERNAL_SERVICE_SECRET), so a plan change can
 * be propagated immediately instead of waiting for the 60s poll.
 *
 * Env unset = refused, always: an unauthenticated refresh endpoint would let
 * anyone trigger unbounded platform API calls.
 *
 * Launch-gap audit 2026-12-10: token alone is not enough. The caller must
 * also be a DIRECT private-network peer with no proxy-forwarded headers
 * (isDirectPlatformServiceRequest) — legitimate callers address
 * tenant-api:4000 on the overlay, while a public request relayed by Caddy
 * arrives from Caddy's private IP but stamped x-forwarded-*, and must fail
 * even with a valid (leaked) token. The Caddyfile 404s /api/internal/* at
 * the edge as the first layer; this guard also covers guarded paths
 * outside /internal (e.g. POST /api/entitlements/refresh).
 */
@Injectable()
export class PlatformServiceTokenGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    if (!request || !isDirectPlatformServiceRequest(request)) {
      throw new UnauthorizedException('Invalid platform service token');
    }
    return true;
  }
}
