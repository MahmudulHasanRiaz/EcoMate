import { Module, MiddlewareConsumer, NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR, APP_PIPE, DiscoveryModule } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { FeatureGuard } from '@ecomate/feature-flags';
import { NoStoreMiddleware } from './common/middleware/no-store.middleware';
import { ObservabilityModule } from './observability/observability.module';
import { PrismaModule } from './prisma/prisma.module';
import { DatabaseModule } from './database/database.module';
import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { TasksModule } from './tasks/tasks.module';
import { SettingsModule } from './settings/settings.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { CategoriesModule } from './categories/categories.module';
import { BrandsModule } from './brands/brands.module';
import { AttributesModule } from './attributes/attributes.module';
import { ProductsModule } from './products/products.module';
import { OrdersModule } from './orders/orders.module';
import { RtnModule } from './rtn/rtn.module';
import { ReturnsModule } from './returns/returns.module';
import { ExchangeModule } from './exchange/exchange.module';
import { ScannerModule } from './scanner/scanner.module';

import { PaymentsModule } from './payments/payments.module';
import { UploadModule } from './upload/upload.module';
import { SystemSettingsModule } from './system-settings/system-settings.module';
import { SmtpSettingsModule } from './smtp-settings/smtp-settings.module';
import { TenantDomainsModule } from './tenant-domains/tenant-domains.module';
import { TenantSubscriptionModule } from './tenant-subscription/tenant-subscription.module';
import { MediaModule } from './media/media.module';
import { CustomersModule } from './customers/customers.module';
import { CustomerCreditModule } from './customer-credit/customer-credit.module';
import { SalesChannelModule } from './sales-channel/sales-channel.module';
import { CourierModule } from './courier/courier.module';
import { GatewayModule } from './gateways/gateway.module';
import { HealthModule } from './health/health.module';
import { CouponsModule } from './coupons/coupons.module';
import { DiscountsModule } from './discounts/discounts.module';
import { ShipmentModule } from './shipment/shipment.module';
import { RefundsModule } from './refunds/refunds.module';
import { InventoryModule } from './inventory/inventory.module';
import { CourierManagerModule } from './courier-manager/courier-manager.module';
import { CombosModule } from './combos/combos.module';
import { TrackingModule } from './tracking/tracking.module';
import { CheckoutLeadsModule } from './checkout-leads/checkout-leads.module';
import { InboxModule } from './inbox/inbox.module';
import { RealtimeModule } from './realtime/realtime.module';
import { DeliveryAreasModule } from './delivery-areas/delivery-areas.module';
import { ShippingModule } from './shipping/shipping.module';
import { ImportModule } from './import/import.module';
import { SizeChartsModule } from './size-charts/size-charts.module';
import { CmsPagesModule } from './cms-pages/cms-pages.module';
import { StoreLocationsModule } from './store-locations/store-locations.module';
import { ChannelEntitiesModule } from './channel-entities/channel-entities.module';
import { TagsModule } from './tags/tags.module';
import { ReviewsModule } from './reviews/reviews.module';
import { ImagesModule } from './images/images.module';
import { AddressesModule } from './addresses/addresses.module';
import { CacheModule } from './cache/cache.module';
import { CachePurgeModule } from './cache-purge/cache-purge.module';
import { RolesGuard } from './auth/roles.guard';
import { AuthorizationCoverageService } from './auth/authorization-coverage.service';
import { CentralSessionAuthGuard } from './common/guards/central-session-auth.guard';
import { CentralAuthModule } from './auth/central-auth.module';
import { PermissionsGuard } from './common/guards/permissions.guard';
import { CorrelationIdMiddleware } from './common/middleware/correlation-id.middleware';
import { IpBlockMiddleware } from './common/middleware/ip-block.middleware';
import { BlockedEntriesModule } from './blocked-entries/blocked-entries.module';
import { BlockSettingsModule } from './block-settings/block-settings.module';
import { CourierSettlementModule } from './courier-settlement/courier-settlement.module';
import { MarketingModule } from './marketing/marketing.module';
import { SecurityModule } from './security/security.module';
import { SearchModule } from './search/search.module';
import { LandingPagesModule } from './landing-pages/landing-pages.module';
import { SuppliersModule } from './suppliers/suppliers.module';
import { PurchasesModule } from './purchases/purchases.module';
import { ExpensesModule } from './expenses/expenses.module';
import { ExpenseCategoriesModule } from './expense-categories/expense-categories.module';
import { FeedModule } from './feed/feed.module';
import { QueueModule } from './queue/queue.module';
import { StoresModule } from './stores/stores.module';
import { NotificationsModule } from './notifications/notifications.module';
import { OrderSmsModule } from './order-sms/order-sms.module';
import { ReferralsModule } from './referrals/referrals.module';
import { EmployeesModule } from './employees/employees.module';
import { DepartmentsModule } from './departments/departments.module';
import { HrModule } from './hr/hr.module';
import { CampaignsModule } from './campaigns/campaigns.module';
import { AccessPresetsModule } from './access-presets/access-presets.module';
import { DesignationsModule } from './designations/designations.module';
import { HrScheduleModule } from './hr-schedule/hr-schedule.module';
import { HrShiftsModule } from './hr-shifts/hr-shifts.module';
import { HrLedgersModule } from './hr-ledgers/hr-ledgers.module';
import { HrLeaveModule } from './hr-leave/hr-leave.module';
import { HrPaymentsModule } from './hr-payments/hr-payments.module';
import { CommissionsModule } from './commissions/commissions.module';
import { HrSelfServiceModule } from './hr-self-service/hr-self-service.module';
import { HrAttendanceModule } from './hr-attendance/hr-attendance.module';
import { JobPostingsModule } from './job-postings/job-postings.module';
import { JobApplicationsModule } from './job-applications/job-applications.module';
import { AttendanceDevicesModule } from './attendance-devices/attendance-devices.module';
import { AccountsModule } from './accounts/accounts.module';
import { PayrollModule } from './payroll/payroll.module';
import { StockModule } from './stock/stock.module';
import { WarehousesModule } from './warehouses/warehouses.module';
import { PosModule } from './pos/pos.module';
import { PosAnalyticsModule } from './pos-analytics/pos-analytics.module';
import { FinancialPeriodsModule } from './financial-periods/financial-periods.module';
import { OpeningBalancesModule } from './opening-balances/opening-balances.module';
import { PackingModule } from './packing/packing.module';
import { ActivityLogsModule } from './activity-logs/activity-logs.module';
import { DispatchModule } from './dispatch/dispatch.module';
import { AccountingModule } from './accounting/accounting.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { BusinessAnalyticsModule } from './business-analytics/business-analytics.module';
import { AuthSettingsModule } from './auth-settings/auth-settings.module';
import { PermissionsModule } from './permissions/permissions.module';
import { BackupModule } from './backup/backup.module';
import { TenantBackupModule } from './tenant-backup/tenant-backup.module';
import { TenantMigrationModule } from './tenant-migration/tenant-migration.module';
import { RateLimitModule } from './common/rate-limit/rate-limit.module';
import { SecurityDashboardModule } from './security-dashboard/security-dashboard.module';
import { TenancyModule } from './tenancy/tenancy.module';
import { EntitlementsModule } from './entitlements/entitlements.module';
import { TenantBillingModule } from './billing/billing.module';
import { ProvisioningModule } from './provisioning/provisioning.module';
import { FeatureFlagsModule } from './feature-flags/feature-flags.module';
import { TenantMiddleware } from './tenancy/tenant.middleware';
import { TenantGuard } from './tenancy/tenant.guard';
import { TenantSubscriptionGuard } from './tenancy/tenant-subscription.guard';
import { TenantLimitGuard } from './entitlements/tenant-limit.guard';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    RateLimitModule,
    ObservabilityModule,
    SecurityDashboardModule,
    PrismaModule,
    // Lane D2: the APP_GUARD CentralSessionAuthGuard and
    // IpBlockMiddleware are provided by THIS module; without
    // DatabaseModule here their @Optional DATABASE_SERVICE was
    // undefined in production and laneDPinned silently fell back
    // to PrismaService on every request. Importing it wires the
    // pinned SQL client (lazy pool, construction never connects).
    DatabaseModule,
    FeatureFlagsModule,
    AuthModule,
    UsersModule,
    TasksModule,
    SettingsModule,
    DashboardModule,
    CategoriesModule,
    BrandsModule,
    AttributesModule,
    ProductsModule,
    OrdersModule,
    RtnModule,
    ReturnsModule,
    ExchangeModule,
    ScannerModule,
    PackingModule,
    ActivityLogsModule,
    DispatchModule,
    PaymentsModule,
    UploadModule,
    SystemSettingsModule,
    SmtpSettingsModule,
    TenantDomainsModule,
    TenantSubscriptionModule,
    MediaModule,
    CustomersModule,
    CustomerCreditModule,
    SalesChannelModule,
    CourierModule,
    GatewayModule,
    HealthModule,
    CouponsModule,
    DiscountsModule,
    ShipmentModule,
    RefundsModule,
    InventoryModule,
    CourierManagerModule,
    CombosModule,
    TrackingModule,
    CheckoutLeadsModule,
    InboxModule,
    RealtimeModule,
    DeliveryAreasModule,
    ShippingModule,
    ImportModule,
    SizeChartsModule,
    CmsPagesModule,
    StoreLocationsModule,
    ChannelEntitiesModule,
    TagsModule,
    ReviewsModule,
    ImagesModule,
    AddressesModule,
    CacheModule,
    CachePurgeModule,
    BlockedEntriesModule,
    BlockSettingsModule,
    CourierSettlementModule,
    MarketingModule,
    SecurityModule,
    SearchModule,
    LandingPagesModule,
    QueueModule,
    SuppliersModule,
    PurchasesModule,
    ExpensesModule,
    ExpenseCategoriesModule,
    FeedModule,
    NotificationsModule,
    OrderSmsModule,
    ReferralsModule,
    CampaignsModule,
    AccessPresetsModule,
    DesignationsModule,
    DepartmentsModule,
    EmployeesModule,
    PayrollModule,
    HrModule,
    HrScheduleModule,
    HrShiftsModule,
    HrLedgersModule,
    HrLeaveModule,
    HrPaymentsModule,
    CommissionsModule,
    HrSelfServiceModule,
    HrAttendanceModule,
    JobPostingsModule,
    JobApplicationsModule,
    AttendanceDevicesModule,
    FinancialPeriodsModule,
    OpeningBalancesModule,
    AccountsModule,
    AccountingModule,
    AnalyticsModule,
    BusinessAnalyticsModule,
    StockModule,
    WarehousesModule,
    PosModule,
    PosAnalyticsModule,
    CentralAuthModule,
    BackupModule,
    TenantBackupModule,
    TenantMigrationModule,
    AuthSettingsModule,
    PermissionsModule,
    TenancyModule,
    EntitlementsModule,
    TenantBillingModule,
    ProvisioningModule,
    StoresModule,
    // AuthorizationCoverageService injects DiscoveryService (@nestjs/core),
    // which is provided by DiscoveryModule — without this import the
    // backend cannot boot (same pattern as HealthModule).
    DiscoveryModule,
  ],

  providers: [
    {
      provide: APP_PIPE,
      useValue: new ValidationPipe({
        whitelist: true,
        transform: true,
      }),
    },
    { provide: APP_GUARD, useClass: TenantGuard },
    { provide: APP_GUARD, useClass: TenantSubscriptionGuard },
    { provide: APP_GUARD, useClass: TenantLimitGuard },
    // Identity collapse (2026-12-07): ONE auth gate —
    // CentralSessionAuthGuard verifies the central session over HTTP.
    // The legacy DualModeAuthGuard / TenantAuthModeGuard and the
    // TENANT_AUTH_MODE flag are deleted.
    { provide: APP_GUARD, useClass: CentralSessionAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_GUARD, useClass: FeatureGuard },
    { provide: APP_GUARD, useClass: PermissionsGuard },
    // Boot-time fail-closed gate: refuses to start when any non-@Public()
    // handler lacks @Roles()/@Permissions()/@OwnScoped() (mirrors the
    // RLS coverage gate in TenancyModule). Runs on module init, before
    // the HTTP server listens.
    AuthorizationCoverageService,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(TenantMiddleware).forRoutes('*');
    consumer.apply(NoStoreMiddleware).forRoutes('*');
    consumer.apply(CorrelationIdMiddleware).forRoutes('*');
    consumer
      .apply(IpBlockMiddleware)
      .exclude(
        'api/blocked-entries/(.*)',
        'api/block-settings/(.*)',
        'api/security/(.*)',
      )
      .forRoutes('*');
  }
}
