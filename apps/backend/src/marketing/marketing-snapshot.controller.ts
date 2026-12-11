import { Controller, Get, Post, Query } from '@nestjs/common';
import { RequiresFeature } from '@ecomate/feature-flags';
import { Roles } from '../common/decorators/roles.decorator';
import {
  Permissions,
  PermissionsAny,
} from '../common/decorators/permissions.decorator';
import { MarketingSnapshotService } from './marketing-snapshot.service';

@Roles('superadmin', 'admin', 'employee')
@Controller('marketing/snapshots')
@RequiresFeature('marketing_attribution')
export class MarketingSnapshotController {
  constructor(private readonly snapshots: MarketingSnapshotService) {}

  @Get('products')
  @PermissionsAny('view_marketing', 'manage_marketing')
  products(@Query('fromDate') fromDate?: string, @Query('toDate') toDate?: string) {
    return this.snapshots.productSnapshotSummary(fromDate, toDate);
  }

  @Post('products/rebuild')
  @Permissions('manage_marketing')
  rebuild(@Query('fromDate') fromDate?: string, @Query('toDate') toDate?: string) {
    return this.snapshots.rebuildProductSnapshots(fromDate, toDate);
  }
}