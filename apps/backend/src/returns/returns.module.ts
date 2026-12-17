import { Module } from '@nestjs/common';
import { ReturnsController } from './returns.controller';
import { ReturnsService } from './returns.service';
import { ReferralsModule } from '../referrals/referrals.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';

@Module({
  // Referral hook for the partial-return mark-delivered path (acyclic).
  // DatabaseModule + ClosureFlagsModule: 'returns.reads' dual-path
  // (default OFF, lazy pool — flag-off boot unchanged).
  imports: [ReferralsModule, DatabaseModule, ClosureFlagsModule],
  controllers: [ReturnsController],
  providers: [ReturnsService],
  exports: [ReturnsService],
})
export class ReturnsModule {}
