import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Public } from '../../common/decorators/public.decorator';
import { PlatformServiceTokenGuard } from '../../entitlements/platform-service-token.guard';
import { SkipSubscription } from '../../tenancy/skip-subscription.decorator';
import { SkipTenant } from '../../tenancy/skip-tenant.decorator';
import {
  InternalRollupBackfillDto,
  InternalRollupQueryDto,
} from './internal-rollup.dto';
import { AnalyticsDailyRollupRefreshService } from './rollup-refresh.service';

/**
 * Operator trigger for the analytics daily-rollup backfill + coverage.
 *
 * The 6h scheduler only refreshes the trailing 7 days, so full history
 * (earliest order day → today) needs this explicit operator run —
 * once after the rollup migration, and again after any backdated
 * correction older than the trailing window. Platform/operator scope
 * only: service-token guarded (`x-platform-service-token` +
 * INTERNAL_SERVICE_SECRET, same pattern as InternalMediaController),
 * scoped to the explicit tenant id + slug supplied by the operator.
 * Tenant users hold no service token and cannot reach this; there is
 * deliberately no tenant-facing route over backfillTenant().
 *
 * Backfill is idempotent (whole-day delete + re-derive per day, one
 * transaction per day) and resumable via fromDay, so re-running after
 * a failure or a correction is safe. It runs synchronously in the
 * request: fine for an operator action, and the response carries the
 * coverage report for the processed range so the run is verifiable
 * from the same call. Missing days in that report are days with no
 * rows (including legitimately empty days) — never proven zeros.
 */
@Controller('internal/analytics-rollups')
export class InternalRollupController {
  constructor(private readonly rollups: AnalyticsDailyRollupRefreshService) {}

  /**
   * The DTO validators run under the global ValidationPipe in
   * production, but the service-token guard is the trust boundary
   * here — refuse a missing tenant or inverted range before touching
   * the database even if validation is bypassed (same shape as
   * InternalMediaController).
   */
  private requireTenant(query: InternalRollupQueryDto): void {
    if (!query?.tenantId || !query?.slug) {
      throw new BadRequestException('tenantId and slug are required');
    }
  }

  private requireOrderedRange(fromDay?: string, toDay?: string): void {
    if (fromDay && toDay && fromDay > toDay) {
      throw new BadRequestException('fromDay must be on or before toDay');
    }
  }

  @Public()
  @SkipTenant()
  @SkipSubscription()
  @UseGuards(PlatformServiceTokenGuard)
  @Post('backfill')
  async backfill(
    @Query() query: InternalRollupQueryDto,
    @Body() dto: InternalRollupBackfillDto,
  ) {
    this.requireTenant(query);
    const fromDay = dto?.fromDay ?? query.fromDay;
    const toDay = dto?.toDay ?? query.toDay;
    this.requireOrderedRange(fromDay, toDay);
    const result = await this.rollups.backfillTenant(query.tenantId, {
      fromDay,
      toDay,
      slug: query.slug,
    });
    const coverage = await this.rollups.coverageReport(query.tenantId, {
      fromDay: result.fromDay,
      toDay: result.toDay,
      slug: query.slug,
    });
    return {
      tenantId: result.tenantId,
      fromDay: result.fromDay,
      toDay: result.toDay,
      daysProcessed: result.days,
      rowsWritten: result.rowsWritten,
      coverage,
    };
  }

  @Public()
  @SkipTenant()
  @SkipSubscription()
  @UseGuards(PlatformServiceTokenGuard)
  @Get('coverage')
  async coverage(@Query() query: InternalRollupQueryDto) {
    this.requireTenant(query);
    this.requireOrderedRange(query.fromDay, query.toDay);
    return this.rollups.coverageReport(query.tenantId, {
      fromDay: query.fromDay,
      toDay: query.toDay,
      slug: query.slug,
    });
  }
}
