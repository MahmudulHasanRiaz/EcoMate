import { Module } from '@nestjs/common';
import { ImportController } from './import.controller';
import { ImportService } from './import.service';
import { OrderImportService } from './order-import.service';
import { PrismaService } from '../prisma/prisma.service';
import { MediaService } from '../media/media.service';
import { StorageService } from '../storage/storage.service';
import { CustomersModule } from '../customers/customers.module';
import { ProductsModule } from '../products/products.module';
import { StoresModule } from '../stores/stores.module';
import { ImportJobManager } from './import-job-manager';
import { EntitlementsModule } from '../entitlements/entitlements.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle preload read path ('import.reads' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_IMPORT_READS, gated by the
 * DRIZZLE_DATABASE_ENABLED master switch; packet13-A). Safe while
 * flags are off: DatabaseService construction never connects — the
 * pg pool is created lazily on the first withTenant call, which
 * only happens when the closure is enabled. Job execution, stock,
 * money and every write stay on Prisma regardless of the flag.
 * The 'import.reads' registry entry + DRIZZLE_CLOSURE_IMPORT_READS
 * (+_TENANTS) companions are present in docker-compose.yml,
 * .env.example, apps/backend/.env.example and
 * portainer/portainer-stack.json (change-completeness rule);
 * defaults are off (fail-to-Prisma).
 */
@Module({
  controllers: [ImportController],
  providers: [
    ImportService,
    OrderImportService,
    PrismaService,
    MediaService,
    StorageService,
    ImportJobManager,
  ],
  imports: [
    CustomersModule,
    ProductsModule,
    StoresModule,
    EntitlementsModule,
    RealtimeModule,
    DatabaseModule,
    ClosureFlagsModule,
    ShadowModule,
  ],
  exports: [ImportService, OrderImportService, ImportJobManager],
})
export class ImportModule {}
