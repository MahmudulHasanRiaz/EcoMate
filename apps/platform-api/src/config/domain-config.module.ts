import { Module } from '@nestjs/common';
import { ClosureFlagsModule, PlatformDatabaseModule } from '../database';
import { DomainConfigService } from './domain-config.service';

@Module({
  // config.reads dual-path (flag OFF = Prisma; lazy pool).
  imports: [PlatformDatabaseModule, ClosureFlagsModule],
  providers: [DomainConfigService],
  exports: [DomainConfigService],
})
export class DomainConfigModule {}
