import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { timingSafeEqual } from 'crypto';
import { isDirectInternalPeer } from './internal-peer';

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

@Injectable()
export class InternalServiceGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    if (!secret) {
      throw new UnauthorizedException('Internal service auth is not configured');
    }

    const request = context.switchToHttp().getRequest();
    const provided = request.headers?.['x-platform-service-token'];
    const token = Array.isArray(provided) ? provided[0] : provided;

    if (!token || !safeEqual(String(token), secret)) {
      throw new UnauthorizedException('Unauthorized');
    }
    // Launch-gap audit 2026-12-10: a valid token relayed through a
    // public host must still fail. Legitimate callers hit saas-api:4100
    // directly (private peer, no forwarded headers); Caddy-proxied
    // requests carry x-forwarded-* from Caddy's private peer.
    if (!isDirectInternalPeer(request)) {
      throw new UnauthorizedException('Unauthorized');
    }
    return true;
  }
}
