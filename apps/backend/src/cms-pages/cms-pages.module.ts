import { Module } from '@nestjs/common';
import { CmsPagesController } from './cms-pages.controller';
import { CmsPagesService } from './cms-pages.service';
import { MediaModule } from '../media/media.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle read path ('cms-pages.reads' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_CMS_PAGES_READS, gated by the
 * DRIZZLE_DATABASE_ENABLED master switch). Safe while flags are off:
 * DatabaseService construction never connects — the pg pool is
 * created lazily on the first withTenant call, which only happens
 * when the closure is enabled.
 * Registration of 'cms-pages.reads' in closure-flags.registry.ts
 * with DRIZZLE_CLOSURE_CMS_PAGES_READS(+_TENANTS) companions in
 * docker-compose.yml, .env.example, apps/backend/.env.example and
 * portainer/portainer-stack.json is a separate packet step
 * (change-completeness rule); until then the unknown key never
 * enables and reads fail to Prisma. PrismaModule is @Global
 * (imported by AppModule), so it is not re-imported here — same as
 * the other converted modules; re-importing it would force tenant DB
 * config at module-boot time in tests.
 * Packet43-G imports ShadowModule: dual-read shadow companions OFF.
 */
@Module({
  imports: [MediaModule, DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [CmsPagesController],
  providers: [CmsPagesService],
  exports: [CmsPagesService],
})
export class CmsPagesModule {}
