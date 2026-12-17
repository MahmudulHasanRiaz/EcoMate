import { Module } from '@nestjs/common';
import { UploadController } from './upload.controller';
import { MediaService } from '../media/media.service';
import { StorageService } from '../storage/storage.service';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';

@Module({
  imports: [DatabaseModule, ClosureFlagsModule],
  controllers: [UploadController],
  providers: [MediaService, StorageService],
  exports: [MediaService, StorageService],
})
export class UploadModule {}
