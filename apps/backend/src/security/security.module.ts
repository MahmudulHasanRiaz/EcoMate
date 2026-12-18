import { Module, Global } from '@nestjs/common';
import { SecurityService } from './security.service';
import { SecurityController } from './security.controller';
import { BlockedEntriesModule } from '../blocked-entries/blocked-entries.module';
import { BlockSettingsModule } from '../block-settings/block-settings.module';
import { SecurityDashboardModule } from '../security-dashboard/security-dashboard.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule imported for the
 * closure-flag-gated Drizzle read path ('security.reads',
 * packet16-E). Safe while off: lazy pool, fail-to-Prisma.
 */
@Global()
@Module({
  imports: [
    BlockedEntriesModule,
    BlockSettingsModule,
    SecurityDashboardModule,
    DatabaseModule,
    ClosureFlagsModule,
    ShadowModule,
  ],
  controllers: [SecurityController],
  providers: [SecurityService],
  exports: [SecurityService],
})
export class SecurityModule {}
