import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { SearchController } from './search.controller';
import { SearchService } from './search.service';

@Module({
  imports: [PrismaModule, DatabaseModule, ClosureFlagsModule],
  controllers: [SearchController],
  providers: [SearchService],
})
export class SearchModule {}
