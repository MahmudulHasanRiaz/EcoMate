import {
  BadRequestException,
  Body,
  Controller,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Public } from '../../common/decorators/public.decorator';
import { isInternalRequest } from '../../common/rate-limit/internal-request';
import { SkipSubscription } from '../../tenancy/skip-subscription.decorator';
import { SkipTenant } from '../../tenancy/skip-tenant.decorator';
import { dhakaDateString } from '../../common/utils/dhaka-time';
import { SwuIngestDto } from './dto/swu-ingest.dto';
import { StorefrontMeterService } from './storefront-meter.service';

/**
 * Storefront → backend SWU ingest (pricing 2A). The storefront proxy
 * counts renders per tenant and flushes batches here; the counts land
 * in the same in-memory buckets the interceptor feeds, and the 60s
 * flush persists them to `SwuDailyCounter`.
 *
 * Trust: the internal shared secret AND a private TCP peer, exactly
 * like serverFetch (isInternalRequest) — the secret alone is never
 * enough. No tenant context is resolved here: the tenant id rides the
 * body from the proxy, which already resolved the host, and a bogus id
 * can only create orphan counter rows (never billed — billing reads by
 * tenant, and the row is inert without a subscription).
 */
@Controller('internal/swu-ingest')
export class StorefrontMeterController {
  constructor(private readonly meter: StorefrontMeterService) {}

  @Public()
  @SkipTenant()
  @SkipSubscription()
  @Post()
  ingest(@Req() req: any, @Body() dto: SwuIngestDto) {
    if (!isInternalRequest(req)) {
      throw new UnauthorizedException(
        'swu-ingest requires the internal shared secret from a private peer',
      );
    }
    const today = dhakaDateString();
    if (dto.date !== undefined && dto.date > today) {
      throw new BadRequestException('date must not be in the future');
    }
    this.meter.recordBatch(dto.tenantId, dto.counters ?? {}, dto.date);
    return { accepted: true, pendingBuckets: this.meter.pendingBuckets() };
  }
}
