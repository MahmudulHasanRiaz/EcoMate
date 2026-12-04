import { Module } from '@nestjs/common';
import { DomainConfigModule } from '../config/domain-config.module';
import { DomainVerificationService } from './domain-verification.service';
import { DnsLookupService } from './dns-lookup.service';
import { DomainsAdminController } from './domains-admin.controller';
import { DomainsService } from './domains.service';
import { TlsAskController } from './tls-ask.controller';

@Module({
  imports: [DomainConfigModule],
  controllers: [TlsAskController, DomainsAdminController],
  providers: [DomainsService, DomainVerificationService, DnsLookupService],
  exports: [DomainsService],
})
export class DomainsModule {}
