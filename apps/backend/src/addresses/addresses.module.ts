import { Module } from '@nestjs/common';
import { AddressesController } from './addresses.controller';
import { AddressesService } from './addresses.service';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle read path ('addresses.reads' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_ADDRESSES_READS, gated by
 * the DRIZZLE_DATABASE_ENABLED master switch). Reads only
 * (findAll/findOne); create/update/remove/setDefault stay on
 * Prisma. Safe while flags are off: DatabaseService construction
 * never connects — the pg pool is created lazily on the first
 * withTenant call, which only happens when the closure is enabled.
 * The 'addresses.reads' registry entry +
 * DRIZZLE_CLOSURE_ADDRESSES_READS (+_TENANTS) companions in
 * docker-compose.yml, .env.example, apps/backend/.env.example and
 * portainer/portainer-stack.json land in the integration packet
 * (coordinator, change-completeness rule); defaults are off
 * (fail-to-Prisma). PrismaModule is @Global (imported by AppModule),
 * so it is not re-imported here — same as the other converted
 * modules; re-importing it would force tenant DB config at
 * module-boot time in tests.
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [AddressesController],
  providers: [AddressesService],
})
export class AddressesModule {}
