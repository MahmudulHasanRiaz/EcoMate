import { Module } from "@nestjs/common";
import { ClosureFlagsModule, PlatformDatabaseModule } from "../database";
import { InternalServiceGuard } from "../internal/internal-service.guard";
import { QuotesService } from "../billing/quotes.service";
import { BillingModule } from "../billing/billing.module";
import { PricingModule } from "../pricing/pricing.module";
import { TenantsModule } from "../tenants/tenants.module";
import { InternalPlanChangeRequestsController } from "./internal-plan-change-requests.controller";
import { InternalTrialReviewController } from "./internal-trial-review.controller";
import { PlanChangeRequestsController } from "./plan-change-requests.controller";
import { PlanChangeRequestsService } from "./plan-change-requests.service";
import { QuotesController } from "./quotes.controller";

/**
 * Tenant plan-change requests (Subscription hub): the console operator
 * surface (PlanChangeRequestsController) and the tenant-backend
 * internal surface (InternalPlanChangeRequestsController) share one
 * service. TenantsModule is imported for TenantsService — apply()
 * delegates the actual plan change to it, so proration, metered
 * close-out and invoicing behave exactly like an operator-initiated
 * change. Prisma and Audit are global.
 *
 * QuotesService lives here too (not in BillingModule): accepting a
 * quote IS a plan change, so it needs TenantsService (TenantsModule)
 * and PricingService (PricingModule); neither module imports this one,
 * so the graph stays acyclic.
 *
 * Wiring: add PlanChangeRequestsModule to AppModule imports.
 */
@Module({
  imports: [
    TenantsModule,
    PricingModule,
    BillingModule,
    // plan-change-requests.reads dual-path (flag OFF = Prisma;
    // construction never connects — pool is lazy, flags fail to Prisma).
    PlatformDatabaseModule,
    ClosureFlagsModule,
  ],
  controllers: [
    PlanChangeRequestsController,
    InternalPlanChangeRequestsController,
    InternalTrialReviewController,
    QuotesController,
  ],
  providers: [PlanChangeRequestsService, QuotesService, InternalServiceGuard],
  exports: [PlanChangeRequestsService, QuotesService],
})
export class PlanChangeRequestsModule {}
