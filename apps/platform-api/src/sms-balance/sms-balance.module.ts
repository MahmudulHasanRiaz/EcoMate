import { forwardRef, Module } from "@nestjs/common";
import { BillingModule } from "../billing/billing.module";
import { ClosureFlagsModule, PlatformDatabaseModule } from "../database";
import { SmsGatewayModule } from "../sms-gateway/sms-gateway.module";
import {
  SmsBalanceController,
  SmsBalanceOverviewController,
} from "./sms-balance.controller";
import { SmsBalanceService } from "./sms-balance.service";

@Module({
  // Circular by design (see BillingService ctor): this module needs
  // InvoiceService for top-up invoice creation, while BillingService
  // needs SmsBalanceService for the in-transaction top-up credit in
  // approveProof. forwardRef on both sides; the provider graph itself
  // is acyclic. Prisma, Settings, Audit and PlatformMail are @Global.
  imports: [
    forwardRef(() => BillingModule),
    SmsGatewayModule,
    // sms-balance.reads dual-path (flag OFF = Prisma; pool lazy).
    PlatformDatabaseModule,
    ClosureFlagsModule,
  ],
  controllers: [SmsBalanceController, SmsBalanceOverviewController],
  providers: [SmsBalanceService],
  exports: [SmsBalanceService],
})
export class SmsBalanceModule {}
