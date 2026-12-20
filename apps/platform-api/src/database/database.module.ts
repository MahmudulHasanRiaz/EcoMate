import { Global, Inject, Module } from '@nestjs/common';
import { parseDatabaseConfig } from './database.config';
import { PlatformDatabaseService } from './database.service';

/**
 * Hand-rolled DI token (no @nestjs/drizzle). Only the withPlatform
 * facade is exported; the pool and Drizzle instance stay
 * module-private (PLATFORM-INFRA-DESIGN §1).
 *
 * Deliberately NOT imported into app.module by this packet and not
 * @Global: the coordinator/first converted module imports it
 * explicitly so the converted surface stays visible in the import
 * graph, and not importing it is the strongest flag-off guarantee
 * (zero boot risk while Prisma serves everything). Closure flips go
 * through flags/ (ClosureFlagsModule, design §6).
 */
export const PLATFORM_DATABASE_SERVICE = Symbol('PLATFORM_DATABASE_SERVICE');

export const InjectPlatformDatabase = (): ParameterDecorator =>
  Inject(PLATFORM_DATABASE_SERVICE);

@Global()
@Module({
  providers: [
    {
      provide: PLATFORM_DATABASE_SERVICE,
      // Construction never connects; the pool is lazy (first call).
      useFactory: (): PlatformDatabaseService =>
        new PlatformDatabaseService({ config: parseDatabaseConfig() }),
    },
  ],
  exports: [PLATFORM_DATABASE_SERVICE],
})
export class PlatformDatabaseModule {}
