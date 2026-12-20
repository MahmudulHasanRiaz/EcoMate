import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectPlatformDatabase, type PlatformDatabaseService } from '../database';

import { loadGuardIdentity } from './guard-identity.drizzle';

@Injectable()
export class PlatformAuthGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    
    // P12-D auth.identity dual-path (flag OFF = Prisma identical).
    
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const header: string | undefined = request.headers?.authorization;
    if (!header?.startsWith('Bearer ')) {
      throw new UnauthorizedException('Platform authentication required');
    }

    const secret = process.env.PLATFORM_JWT_SECRET;
    if (!secret) {
      throw new UnauthorizedException('Platform auth is not configured');
    }

    try {
      const payload = await this.jwt.verifyAsync(header.slice(7), { secret });
      if (payload?.type !== 'platform' || !payload.sub) {
        throw new UnauthorizedException('Invalid platform session');
      }

      // Identity minted/read only AFTER JWT verification above;
      // role/status from the DB row on both legs.
      const sqlUser = await loadGuardIdentity(
        { platformDb: this.platformDb,  },
        'auth-guard-legacy',
        payload.sub,
      );
      const user =
        (sqlUser);
      if (!user || user.status !== 'ACTIVE') {
        throw new UnauthorizedException('Platform account is not active');
      }

      request.platformUser = {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
      };
      return true;
    } catch (err) {
      if (err instanceof UnauthorizedException) throw err;
      throw new UnauthorizedException('Invalid platform session');
    }
  }
}
