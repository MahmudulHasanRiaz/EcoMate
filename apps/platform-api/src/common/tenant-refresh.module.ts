import { Global, Module } from '@nestjs/common';
import { DomainConfigModule } from '../config/domain-config.module';
import { TenantRefreshService } from './tenant-refresh.service';
import { TenantWarmupService } from './tenant-warmup.service';

@Global()
@Module({
  // DomainConfigModule: TenantWarmupService resolves slug -> host.
  imports: [DomainConfigModule],
  providers: [TenantRefreshService, TenantWarmupService],
  exports: [TenantRefreshService, TenantWarmupService],
})
export class TenantRefreshModule {}
