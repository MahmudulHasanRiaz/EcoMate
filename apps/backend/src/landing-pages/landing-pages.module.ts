import { Module } from '@nestjs/common';
import { LandingPagesController } from './landing-pages.controller';
import { LandingPagesService } from './landing-pages.service';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle read path ('landing-pages.reads' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_LANDING_PAGES_READS, gated by
 * the DRIZZLE_DATABASE_ENABLED master switch). Safe while flags are
 * off: DatabaseService construction never connects — the pg pool is
 * created lazily on the first withTenant call, which only happens
 * when the closure is enabled.
 * Registration of 'landing-pages.reads' in closure-flags.registry.ts
 * with DRIZZLE_CLOSURE_LANDING_PAGES_READS(+_TENANTS) companions in
 * docker-compose.yml, .env.example, apps/backend/.env.example and
 * portainer/portainer-stack.json is a separate integration-packet
 * step (change-completeness rule); until then the unknown key never
 * enables and reads fail to Prisma. PrismaModule and TenancyModule
 * (TenantEntitlementsService) are @Global (imported by AppModule),
 * so they are not re-imported here — same as the other converted
 * modules; re-importing PrismaModule would force tenant DB config at
 * module-boot time in tests.
 * Packet43-G imports ShadowModule: dual-read shadow companions OFF.
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [LandingPagesController],
  providers: [LandingPagesService],
  exports: [LandingPagesService],
})
export class LandingPagesModule {}
