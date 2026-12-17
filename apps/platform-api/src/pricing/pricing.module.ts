import { Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module';
import {
  ClosureFlagsModule,
  PlatformDatabaseModule,
} from '../database';
import { PlansModule } from '../plans/plans.module';
import { AddOnsController } from './add-ons.controller';
import { AddOnsService } from './add-ons.service';
import { BasketController } from './basket.controller';
import { CeilingService } from './ceiling.service';
import { CommercialConfigController } from './commercial-config.controller';
import { CommercialConfigService } from './commercial-config.service';
import { MarginController } from './margin.controller';
import { MarginService } from './margin.service';
import { MaxHeldService } from './max-held.service';
import { PricingController } from './pricing.controller';
import { PricingService } from './pricing.service';
import { ProviderBasketService } from './provider-basket.service';
import { PurchasesService } from './purchases.service';
import { RateCardController } from './rate-card.controller';
import { RateCardService } from './rate-card.service';

@Module({
  imports: [
    BillingModule,
    PlansModule,
    // pricing.reads dual-path (flag OFF = Prisma; construction never
    // connects — the pool is lazy and closure flags fail to Prisma).
    PlatformDatabaseModule,
    ClosureFlagsModule,
  ],
  controllers: [PricingController, AddOnsController, CommercialConfigController, RateCardController, MarginController, BasketController],
  providers: [
    PricingService,
    PurchasesService,
    AddOnsService,
    CommercialConfigService,
    RateCardService,
    MarginService,
    ProviderBasketService,
    MaxHeldService,
    CeilingService,
  ],
  exports: [
    PricingService,
    PurchasesService,
    AddOnsService,
    CommercialConfigService,
    RateCardService,
    MarginService,
    ProviderBasketService,
    MaxHeldService,
    CeilingService,
  ],
})
export class PricingModule {}
