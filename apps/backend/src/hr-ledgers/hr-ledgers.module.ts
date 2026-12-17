import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { HrLedgersService } from './hr-ledgers.service';
import { HrLedgersController } from './hr-ledgers.controller';
import { PrismaModule } from '../prisma/prisma.module';

@Module({
  imports: [PrismaModule, DatabaseModule, ClosureFlagsModule],
  controllers: [HrLedgersController],
  providers: [HrLedgersService],
  exports: [HrLedgersService],
})
export class HrLedgersModule {}
