import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { AuthModule } from '../auth/auth.module';
import { CmsPagesModule } from '../cms-pages/cms-pages.module';
import { ExternalStoresModule } from '../external-stores/external-stores.module';
import { PlatformServiceTokenGuard } from '../entitlements/platform-service-token.guard';
import { StorageService } from '../storage/storage.service';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ProvisioningController } from './provisioning.controller';
import { TenantBootstrapService } from './tenant-bootstrap.service';
import { TenantDataService } from './tenant-data.service';
import { TenantOwnerService } from './tenant-owner.service';

@Module({
  // TenantDataService injects DiscoveryService to find BullMQ queues at
  // purge time; without this import the backend fails to boot (the
  // injection is deliberately required — see the constructor comment).
  // ExternalStoresModule wires the resolver for purge-time cache
  // invalidation (Phase 9).
  imports: [
    DiscoveryModule,
    CmsPagesModule,
    AuthModule,
    ExternalStoresModule,
    // Packet28: closure-flag-gated Drizzle path for
    // 'provisioning.tenant-bootstrap' (flag OFF, fail-to-Prisma;
    // pool lazy, construction never connects).
    DatabaseModule,
    ClosureFlagsModule,
  ],
  controllers: [ProvisioningController],
  providers: [
    TenantBootstrapService,
    TenantDataService,
    TenantOwnerService,
    PlatformServiceTokenGuard,
    StorageService,
  ],
})
export class ProvisioningModule {}
