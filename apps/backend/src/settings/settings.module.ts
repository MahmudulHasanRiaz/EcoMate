import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { SettingsController } from './settings.controller';
import { SettingsService } from './settings.service';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle write path ('settings.writes', T2-prep
 * write spike: updateDisplay upsert only). 'settings.writes' is
 * registered in closure-flags.registry.ts with
 * DRIZZLE_CLOSURE_SETTINGS_WRITES(+_TENANTS) env pass-throughs in
 * docker-compose.yml, .env.example, apps/backend/.env.example and
 * portainer/portainer-stack.json (change-completeness rule);
 * defaults are off (fail-to-Prisma). DatabaseService construction
 * never connects — the pg pool is created lazily on the first
 * withTenant call, which only happens when the closure is enabled.
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule],
  controllers: [SettingsController],
  providers: [SettingsService],
})
export class SettingsModule {}
