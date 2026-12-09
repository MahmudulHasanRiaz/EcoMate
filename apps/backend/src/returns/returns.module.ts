import { Module } from '@nestjs/common';
import { ReturnsController } from './returns.controller';
import { ReturnsService } from './returns.service';
import { ReferralsModule } from '../referrals/referrals.module';

@Module({
  // Referral hook for the partial-return mark-delivered path (acyclic).
  imports: [ReferralsModule],
  controllers: [ReturnsController],
  providers: [ReturnsService],
  exports: [ReturnsService],
})
export class ReturnsModule {}
