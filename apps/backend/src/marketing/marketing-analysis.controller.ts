import {
  Controller,
  Get,
  Post,
  Param,
  Query,
  ParseUUIDPipe,
} from '@nestjs/common';
import { RequiresFeature } from '@ecomate/feature-flags';
import { Roles } from '../common/decorators/roles.decorator';
import {
  Permissions,
  PermissionsAny,
} from '../common/decorators/permissions.decorator';
import { MarketingAnalysisService } from './marketing-analysis.service';
import { MarketingSyncService } from './marketing-sync.service';

@Roles('superadmin', 'admin', 'employee')
@Controller('marketing/analysis')
@RequiresFeature('marketing_attribution')
export class MarketingAnalysisController {
  constructor(
    private readonly analysis: MarketingAnalysisService,
    private readonly sync: MarketingSyncService,
  ) {}

  @Get('kpis')
  @PermissionsAny('view_marketing', 'manage_marketing')
  kpis(@Query('fromDate') fromDate?: string, @Query('toDate') toDate?: string) {
    return this.analysis.kpis(fromDate, toDate);
  }

  @Get('overview')
  @PermissionsAny('view_marketing', 'manage_marketing')
  overview(
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('period') period?: string,
  ) {
    return this.analysis.periodOverview(fromDate, toDate, period);
  }

  @Get('intelligence')
  @PermissionsAny('view_marketing', 'manage_marketing')
  intelligence(@Query('fromDate') fromDate?: string, @Query('toDate') toDate?: string) {
    return this.analysis.intelligence(fromDate, toDate);
  }

  @Get('profitability')
  @PermissionsAny('view_marketing', 'manage_marketing')
  profitability(@Query('fromDate') fromDate?: string, @Query('toDate') toDate?: string) {
    return this.analysis.profitability(fromDate, toDate);
  }

  @Get('funding-pnl')
  @PermissionsAny('view_marketing', 'manage_marketing')
  fundingPnL(@Query('fromDate') fromDate?: string, @Query('toDate') toDate?: string) {
    return this.analysis.fundingPnL(fromDate, toDate);
  }

  @Get('campaigns/:id/performance')
  @PermissionsAny('view_marketing', 'manage_marketing')
  campaignPerformance(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
  ) {
    return this.analysis.campaignPerformance(id, fromDate, toDate);
  }

  @Post('summaries/recalculate')
  @Permissions('manage_marketing')
  recalculate(@Query('fromDate') fromDate?: string, @Query('toDate') toDate?: string) {
    return this.analysis.recalculateSummaries(fromDate, toDate);
  }

  @Post('allocations/rebuild')
  @Permissions('manage_marketing')
  rebuildAllocations(@Query('fromDate') fromDate?: string, @Query('toDate') toDate?: string) {
    return this.analysis.rebuildAllocations(fromDate, toDate);
  }

  @Post('sync')
  @Permissions('manage_marketing')
  syncAll(@Query('force') force?: string) {
    return this.sync.syncAll(force === 'true');
  }
}