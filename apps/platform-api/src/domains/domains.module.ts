import { Module } from '@nestjs/common';
import { DomainConfigModule } from '../config/domain-config.module';
import {
  ClosureFlagsModule,
  PlatformDatabaseModule,
} from '../database';
import { DomainProbeController } from './domain-probe.controller';
import { DomainProbeService } from './domain-probe.service';
import { DomainVerificationService } from './domain-verification.service';
import { DnsLookupService } from './dns-lookup.service';
import { DomainsAdminController } from './domains-admin.controller';
import { DomainsService } from './domains.service';
import { EdgeRedirectController } from './edge-redirect.controller';
import { TlsAskController } from './tls-ask.controller';

@Module({
  imports: [
    DomainConfigModule,
    // domains.reads dual-path (flag OFF = Prisma; construction never
    // connects — the pool is lazy and closure flags fail to Prisma).
    PlatformDatabaseModule,
    ClosureFlagsModule,
  ],
  controllers: [
    TlsAskController,
    DomainsAdminController,
    DomainProbeController,
    EdgeRedirectController,
  ],
  providers: [
    DomainsService,
    DomainVerificationService,
    DnsLookupService,
    DomainProbeService,
  ],
  exports: [DomainsService],
})
export class DomainsModule {}
