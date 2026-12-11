import { Module } from '@nestjs/common';
import { MediaController } from './media.controller';
import { MediaFileController } from './media-file.controller';
import { MediaService } from './media.service';
import { MediaResolverService } from './media-resolver.service';
import { StorageService } from '../storage/storage.service';

@Module({
  controllers: [MediaController, MediaFileController],
  providers: [MediaService, MediaResolverService, StorageService],
  exports: [MediaService, MediaResolverService],
})
export class MediaModule {}
