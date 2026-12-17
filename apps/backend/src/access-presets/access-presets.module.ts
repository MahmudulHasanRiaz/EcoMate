import { Module } from '@nestjs/common';
import { AccessPresetsController } from './access-presets.controller';
import { AccessPresetsService } from './access-presets.service';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle read path ('access-presets.reads' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_ACCESS_PRESETS_READS, gated by
 * the DRIZZLE_DATABASE_ENABLED master switch). Safe while flags are
 * off: DatabaseService construction never connects — the pg pool is
 * created lazily on the first withTenant call, which only happens
 * when the closure is enabled.
 * The 'access-presets.reads' registry entry +
 * DRIZZLE_CLOSURE_ACCESS_PRESETS_READS (+_TENANTS) companions in
 * docker-compose.yml, .env.example, apps/backend/.env.example and
 * portainer/portainer-stack.json land in the integration packet
 * (change-completeness rule); defaults are off (fail-to-Prisma).
 * PrismaModule and PermissionsModule are @Global (imported by
 * AppModule), so they are not re-imported here — same as the other
 * converted modules; re-importing PrismaModule would force tenant DB
 * config at module-boot time in tests.
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [AccessPresetsController],
  providers: [AccessPresetsService],
  exports: [AccessPresetsService],
})
export class AccessPresetsModule {}
