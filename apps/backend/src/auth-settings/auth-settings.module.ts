import { Module } from '@nestjs/common';
import { AuthSettingsService } from './auth-settings.service';
import { AuthSettingsController } from './auth-settings.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';

@Module({
  imports: [PrismaModule, DatabaseModule, ClosureFlagsModule],
  controllers: [AuthSettingsController],
  providers: [AuthSettingsService],
  exports: [AuthSettingsService],
})
export class AuthSettingsModule {}
