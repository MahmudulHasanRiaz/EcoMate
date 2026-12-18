import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { QueueModule } from '../queue/queue.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle read path ('notifications.reads' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_NOTIFICATIONS_READS, gated by
 * the DRIZZLE_DATABASE_ENABLED master switch). Safe while flags are
 * off: DatabaseService construction never connects — the pg pool is
 * created lazily on the first withTenant call, which only happens
 * when the closure is enabled.
 * The 'notifications.reads' registry entry +
 * DRIZZLE_CLOSURE_NOTIFICATIONS_READS (+_TENANTS) companions in
 * docker-compose.yml, .env.example, apps/backend/.env.example and
 * portainer/portainer-stack.json land in the integration packet
 * (change-completeness rule); defaults are off (fail-to-Prisma).
 * Existing PrismaModule/QueueModule imports are kept as-is.
 */
@Module({
  imports: [PrismaModule, QueueModule, DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [NotificationsController],
  providers: [NotificationsService],
  exports: [NotificationsService],
})
export class NotificationsModule {}
