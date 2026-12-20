import { Module } from "@nestjs/common";
import { ClosureFlagsModule, PlatformDatabaseModule } from "../database";
import { InternalServiceGuard } from "../internal/internal-service.guard";
import { ExternalStoresInternalController } from "./external-stores.internal.controller";
import { ExternalStoresService } from "./external-stores.service";

@Module({
  imports: [
    // external-stores.reads dual-path (flag OFF = Prisma;
    // construction never connects — pool is lazy, flags fail to Prisma).
    PlatformDatabaseModule,
    ClosureFlagsModule,
  ],
  controllers: [ExternalStoresInternalController],
  providers: [ExternalStoresService, InternalServiceGuard],
  exports: [ExternalStoresService],
})
export class ExternalStoresModule {}
