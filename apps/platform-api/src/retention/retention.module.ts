import { Module } from '@nestjs/common';
import { MediaModule } from '../media/media.module';
import { PrismaModule } from '../prisma/prisma.module';
import { RetentionService } from './retention.service';

@Module({
  imports: [PrismaModule, MediaModule],
  providers: [RetentionService],
  exports: [RetentionService],
})
export class RetentionModule {}
