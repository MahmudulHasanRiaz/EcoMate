import { Module } from '@nestjs/common';
import { BlockSettingsController } from './block-settings.controller';
import { BlockSettingsService } from './block-settings.service';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle read path ('block-settings.reads' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_BLOCK_SETTINGS_READS, gated by
 * the DRIZZLE_DATABASE_ENABLED master switch). Safe while flags are
 * off: DatabaseService construction never connects — the pg pool is
 * created lazily on the first withTenant call, which only happens
 * when the closure is enabled.
 * The 'block-settings.reads' registry entry +
 * DRIZZLE_CLOSURE_BLOCK_SETTINGS_READS (+_TENANTS) companions in
 * docker-compose.yml, .env.example, apps/backend/.env.example and
 * portainer/portainer-stack.json land in the integration packet
 * (change-completeness rule); defaults are off (fail-to-Prisma).
 * PrismaModule is @Global (imported by AppModule), so it is not
 * re-imported here — same as the other converted modules;
 * re-importing it would force tenant DB config at module-boot time
 * in tests.
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [BlockSettingsController],
  providers: [BlockSettingsService],
  exports: [BlockSettingsService],
})
export class BlockSettingsModule {}
