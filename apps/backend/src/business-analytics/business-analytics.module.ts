import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';
import { InventoryModule } from '../inventory/inventory.module';
import { BusinessAnalyticsController } from './business-analytics.controller';
import { AnalyticsFilterService } from './analytics-filter.service';
import { AnalyticsPnlService } from './analytics-pnl.service';
import { AnalyticsFulfillmentService } from './analytics-fulfillment.service';
import { AnalyticsOverviewService } from './analytics-overview.service';
import { AnalyticsProductsService } from './analytics-products.service';
import { AnalyticsSalesService } from './analytics-sales.service';
import { AnalyticsCustomersService } from './analytics-customers.service';
import { AnalyticsMarketingService } from './analytics-marketing.service';
import { AnalyticsInventoryService } from './analytics-inventory.service';
import { AnalyticsExpensesService } from './analytics-expenses.service';
import { AnalyticsReconciliationService } from './analytics-reconciliation.service';
import { AnalyticsDailyRollupRefreshService } from './rollups/rollup-refresh.service';
import { AnalyticsDailyRollupReadService } from './rollups/rollup-read.service';
import { InternalRollupController } from './rollups/internal-rollup.controller';
import { PlatformServiceTokenGuard } from '../entitlements/platform-service-token.guard';

@Module({
  imports: [
    PrismaModule,
    InventoryModule,
    DatabaseModule,
    ClosureFlagsModule,
    ShadowModule,
  ],
  controllers: [BusinessAnalyticsController, InternalRollupController],
  providers: [
    AnalyticsFilterService,
    AnalyticsPnlService,
    AnalyticsFulfillmentService,
    AnalyticsOverviewService,
    AnalyticsProductsService,
    AnalyticsSalesService,
    AnalyticsCustomersService,
    AnalyticsMarketingService,
    AnalyticsInventoryService,
    AnalyticsExpensesService,
    AnalyticsReconciliationService,
    AnalyticsDailyRollupRefreshService,
    AnalyticsDailyRollupReadService,
    // Operator-only rollup backfill/coverage trigger guard (registered
    // like ProvisioningModule/StoresModule do for their internal routes).
    PlatformServiceTokenGuard,
  ],
  exports: [
    AnalyticsFilterService,
    AnalyticsPnlService,
    AnalyticsFulfillmentService,
    AnalyticsOverviewService,
    AnalyticsProductsService,
    AnalyticsSalesService,
    AnalyticsCustomersService,
    AnalyticsMarketingService,
    AnalyticsInventoryService,
    AnalyticsExpensesService,
    AnalyticsReconciliationService,
    AnalyticsDailyRollupRefreshService,
    AnalyticsDailyRollupReadService,
  ],
})
export class BusinessAnalyticsModule {}
