import { Module } from '@nestjs/common';
import {
  ClosureFlagsModule,
  PlatformDatabaseModule,
} from '../database';
import { CaseStudiesController } from './case-studies.controller';
import { CaseStudiesService } from './case-studies.service';
import { PublicCaseStudiesController } from './public-case-studies.controller';

@Module({
  imports: [
    // case-studies.reads dual-path (flag OFF = Prisma; construction never
    // connects — the pool is lazy and closure flags fail to Prisma).
    PlatformDatabaseModule,
    ClosureFlagsModule,
  ],
  controllers: [CaseStudiesController, PublicCaseStudiesController],
  providers: [CaseStudiesService],
  exports: [CaseStudiesService],
})
export class CaseStudiesModule {}
