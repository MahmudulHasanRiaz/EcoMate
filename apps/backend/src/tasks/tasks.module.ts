import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';
import { TasksController } from './tasks.controller';
import { TasksService } from './tasks.service';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle paths ('tasks.reads'/'tasks.writes' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_TASKS_READS, gated by the
 * DRIZZLE_DATABASE_ENABLED master switch). Safe while flags are
 * off: DatabaseService construction never connects — the pg pool
 * is created lazily on the first withTenant call, which only
 * happens when the closure is enabled.
 * The 'tasks.reads' registry entry +
 * DRIZZLE_CLOSURE_TASKS_READS (+_TENANTS) companions in
 * docker-compose.yml, .env.example, apps/backend/.env.example and
 * portainer/portainer-stack.json land in the integration packet
 * (change-completeness rule); defaults are off (fail-to-Prisma).
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [TasksController],
  providers: [TasksService],
  exports: [TasksService],
})
export class TasksModule {}
