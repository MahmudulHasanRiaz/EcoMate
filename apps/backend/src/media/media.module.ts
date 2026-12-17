import { Module } from '@nestjs/common';
import { MediaController } from './media.controller';
import { MediaFileController } from './media-file.controller';
import { MediaService } from './media.service';
import { MediaResolverService } from './media-resolver.service';
import { StorageService } from '../storage/storage.service';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle read path ('media.reads' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_MEDIA_READS, gated by the
 * DRIZZLE_DATABASE_ENABLED master switch). Safe while flags are
 * off: DatabaseService construction never connects — the pg pool
 * is created lazily on the first withTenant call, which only
 * happens when the closure is enabled.
 * The 'media.reads' registry entry +
 * DRIZZLE_CLOSURE_MEDIA_READS (+_TENANTS) companions in
 * docker-compose.yml, .env.example, apps/backend/.env.example and
 * portainer/portainer-stack.json land in the integration packet
 * (change-completeness rule); defaults are off (fail-to-Prisma).
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [MediaController, MediaFileController],
  providers: [MediaService, MediaResolverService, StorageService],
  exports: [MediaService, MediaResolverService],
})
export class MediaModule {}
