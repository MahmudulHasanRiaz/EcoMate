import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';
import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard.service';

@Module({
  imports: [DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [DashboardController],
  providers: [DashboardService],
})
export class DashboardModule {}
