import { Module } from '@nestjs/common';
import { CategoriesController } from './categories.controller';
import { CategoriesService } from './categories.service';
import { MediaService } from '../media/media.service';
import { MediaResolverService } from '../media/media-resolver.service';
import { StorageService } from '../storage/storage.service';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle paths ('categories.reads' +
 * packet17-D 'categories.writes' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_CATEGORIES_READS, gated by the
 * DRIZZLE_DATABASE_ENABLED master switch). Safe while flags are off:
 * DatabaseService construction never connects — the pg pool is
 * created lazily on the first withTenant call, which only happens
 * when a closure is enabled. The
 * 'categories.writes' registry entry + DRIZZLE_CLOSURE_CATEGORIES_WRITES(+_TENANTS)
 * companions land in the packet17 integration packet; defaults off. 'categories.reads' is registered in
 * closure-flags.registry.ts with its env companions in
 * docker-compose.yml, .env.example, apps/backend/.env.example and
 * portainer/portainer-stack.json (change-completeness rule);
 * defaults are off (fail-to-Prisma). Packet42-G imports ShadowModule: dual-read shadow companions OFF.
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [CategoriesController],
  providers: [
    CategoriesService,
    MediaService,
    MediaResolverService,
    StorageService,
  ],
})
export class CategoriesModule {}
