import { Controller, Post } from '@nestjs/common';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { RateLimitPolicy } from '../common/rate-limit/rate-limit-policy.decorator';
import { requireTenantId } from '../tenancy/tenant-context';
import {
  signTenantSocketTicket,
  topicsForStaff,
} from './tenant-socket-ticket';

/**
 * Mint a 60s /tenant Socket.IO ticket. This endpoint carries the
 * full HTTP guard chain (tenant, subscription, role), so the socket
 * handshake itself only verifies the signed ticket — same pattern
 * as POST /inbox/realtime-ticket.
 *
 * No single @RequiresFeature: topics span features (orders, packing,
 * dispatch, inventory, ...). Topic access is therefore gated by
 * effective permissions at mint time (topicsForStaff); a permission
 * whose feature is disabled for the tenant can still join its topic
 * room until the 15-minute socket cap. Payloads are id/status
 * invalidations only and detail stays behind the feature+permission
 * guarded HTTP API, but per-topic feature checks at mint time are a
 * known follow-up if feature-off tenants must receive nothing.
 */
@Roles('superadmin', 'admin', 'employee')
@Controller('realtime')
export class TenantRealtimeController {
  @RateLimitPolicy('api')
  @Post('ticket')
  ticket(
    @CurrentUser()
    user: { userId: string; role?: string; permissions?: string[] },
  ) {
    const topics = topicsForStaff(user.role, user.permissions);
    return {
      ticket: signTenantSocketTicket({
        tenantId: requireTenantId(),
        userId: user.userId,
        role: user.role,
        topics,
      }),
      topics,
      namespace: '/tenant',
      expiresInSeconds: 60,
    };
  }
}
