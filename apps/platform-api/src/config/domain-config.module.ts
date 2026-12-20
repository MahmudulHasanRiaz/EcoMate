import { Module } from '@nestjs/common';
import { PlatformDatabaseModule } from '../database';
import { DomainConfigService } from './domain-config.service';

@Module({
  // config.reads dual-path (flag OFF = Prisma; lazy pool).
  imports: [PlatformDatabaseModule],
  providers: [DomainConfigService],
  exports: [DomainConfigService],
})
export class DomainConfigModule {}
