import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { CentralAuthClient } from '../../auth/central-auth.client';
import { CentralSessionAuthGuard } from '../../auth/central-session-auth.guard';
import { AuditService } from '../../common/audit.service';
import { PLATFORM_DATABASE_SERVICE } from '../../database';
import { DnsLookupService } from '../dns-lookup.service';
import { DomainsModule } from '../domains.module';

/**
 * Boot/DI regression: DomainsModule must instantiate exactly as AppModule
 * wires it (global ConfigModule + global Drizzle facade/Audit). DnsLookupService
 * previously took a bare ResolverFactory function parameter, which Nest
 * tried to resolve as a provider and crash-looped platform-api on boot —
 * unit tests constructing the service directly never caught it.
 */
@Global()
@Module({
  providers: [
    { provide: PLATFORM_DATABASE_SERVICE, useValue: { withPlatform: jest.fn() } },
    { provide: AuditService, useValue: {} },
    { provide: CentralAuthClient, useValue: {} },
    { provide: CentralSessionAuthGuard, useValue: {} },
  ],
  exports: [
    PLATFORM_DATABASE_SERVICE,
    AuditService,
    CentralAuthClient,
    CentralSessionAuthGuard,
  ],
})
class MockGlobalsModule {}

describe('DomainsModule (boot DI)', () => {
  it('instantiates with global ConfigModule and mocked global providers', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        MockGlobalsModule,
        DomainsModule,
      ],
    }).compile();

    expect(moduleRef.get(DnsLookupService)).toBeInstanceOf(DnsLookupService);
    await moduleRef.close();
  });
});
