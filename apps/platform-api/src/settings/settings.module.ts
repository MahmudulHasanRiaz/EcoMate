import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { DomainConfigModule } from '../config/domain-config.module';
import { ClosureFlagsModule, PlatformDatabaseModule } from '../database';
import { MaintenanceGuard } from './maintenance.guard';
import { PublicBrandingController } from './public-branding.controller';
import { SettingsController } from './settings.controller';
import { SettingsService } from './settings.service';

// Global like AuditModule/PrismaModule: the mail service, plans, tenants
// and the maintenance guard all read settings without importing this module.
@Global()
@Module({
  // settings.reads dual-path (flag OFF = Prisma; lazy pool).
  imports: [DomainConfigModule, PlatformDatabaseModule, ClosureFlagsModule],
  controllers: [SettingsController, PublicBrandingController],
  providers: [
    SettingsService,
    { provide: APP_GUARD, useClass: MaintenanceGuard },
  ],
  exports: [SettingsService],
})
export class SettingsModule {}
