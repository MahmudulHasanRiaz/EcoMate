import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { DepartmentsController } from './departments.controller';
import { DepartmentsService } from './departments.service';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle read path ('departments.reads' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_DEPARTMENTS_READS, gated by the
 * DRIZZLE_DATABASE_ENABLED master switch). Safe while flags are off:
 * DatabaseService construction never connects — the pg pool is
 * created lazily on the first withTenant call, which only happens
 * when the closure is enabled. Defaults are safe without env
 * entries, but DRIZZLE_DATABASE_ENABLED / DRIZZLE_CLOSURES /
 * DRIZZLE_CLOSURE_DEPARTMENTS_READS(+_TENANTS) / TENANT_DB_* still
 * need companion entries in docker-compose.yml, .env.example and
 * portainer-stack.json before the flag is turned on anywhere
 * (change-completeness rule).
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule],
  controllers: [DepartmentsController],
  providers: [DepartmentsService],
  exports: [DepartmentsService],
})
export class DepartmentsModule {}
