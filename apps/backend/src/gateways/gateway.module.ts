import { Module } from '@nestjs/common';
import { GatewayConfigController } from './gateway-config.controller';
import { BkashPgwController } from './bkash-pgw.controller';
import { BkashPgwService } from './bkash-pgw.service';
import { PipraPayController } from './piprapay.controller';
import { PipraPayService } from './piprapay.service';
import { AccountingModule } from '../accounting/accounting.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule for the flag-gated Drizzle
 * admin config read path ('gateways.reads', default off;
 * credential values never selected). Construction never connects.
 */
@Module({
  imports: [AccountingModule, DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [
    GatewayConfigController,
    BkashPgwController,
    PipraPayController,
  ],
  providers: [BkashPgwService, PipraPayService],
})
export class GatewayModule {}
