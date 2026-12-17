import { Module } from '@nestjs/common';
import { CourierController } from './courier.controller';
import { CourierService } from './courier.service';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';

@Module({
  imports: [DatabaseModule, ClosureFlagsModule],
  controllers: [CourierController],
  providers: [CourierService],
})
export class CourierModule {}
