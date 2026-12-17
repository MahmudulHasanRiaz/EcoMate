import { Module } from '@nestjs/common';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';

@Module({
  // 'users.reads' dual-path (packet15-H); lazy pool, flag-off safe.
  imports: [DatabaseModule, ClosureFlagsModule],
  controllers: [UsersController],
  providers: [UsersService],
  exports: [UsersService],
})
export class UsersModule {}
