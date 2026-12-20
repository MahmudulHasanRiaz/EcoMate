import { Module } from '@nestjs/common';
import {
  BlockedEntriesController,
  BlockedEntriesPublicController,
} from './blocked-entries.controller';
import { BlockedEntriesService } from './blocked-entries.service';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle CRUD path ('blocked-entries.crud' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_BLOCKED_ENTRIES_CRUD, gated by
 * the DRIZZLE_DATABASE_ENABLED master switch). Safe while flags are
 * off: DatabaseService construction never connects — the pg pool is
 * created lazily on the first withTenant call, which only happens
 * when the closure is enabled.
 * The 'blocked-entries.crud' registry entry +
 * DRIZZLE_CLOSURE_BLOCKED_ENTRIES_CRUD (+_TENANTS) companions in
 * docker-compose.yml, .env.example, apps/backend/.env.example and
 * portainer/portainer-stack.json land in the packet9 integration
 * packet (change-completeness rule); defaults are off
 * (fail-to-Prisma). PrismaModule is @Global (imported by AppModule),
 * so it is not re-imported here — same as the other converted
 * modules.
 */
@Module({
  imports: [
    DatabaseModule,
    ClosureFlagsModule,
    // Packet63-G shadow (OFF): blocked-entries.crud list
    // dual-read compare; defaults OFF.
    ShadowModule,
  ],
  controllers: [BlockedEntriesController, BlockedEntriesPublicController],
  providers: [BlockedEntriesService],
  exports: [BlockedEntriesService],
})
export class BlockedEntriesModule {}
