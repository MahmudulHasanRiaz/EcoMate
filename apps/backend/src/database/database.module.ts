import { Inject, Module } from '@nestjs/common';
import { parseDatabaseConfig } from './database.config';
import { DatabaseService } from './database.service';

/**
 * Hand-rolled DI token (no @nestjs/drizzle). Only the context-mode
 * facade is exported; the pool and Drizzle instance stay module-private
 * (PLAN-v3 §3.4).
 *
 * Deliberately NOT imported into app.module yet: there are no consumers,
 * and not importing it is the strongest flag-off guarantee (zero boot
 * risk while Prisma serves everything). When the first module converts,
 * import DatabaseModule there and set DRIZZLE_DATABASE_ENABLED=true on
 * staging; with the flag off every with* call throws
 * DatabaseDisabledError. Companion env entries (docker-compose.yml,
 * .env.example, portainer/portainer-stack.json) landed default-off;
 * closure flips go through flags/ (ClosureFlagsModule, §9.8).
 *
 * Not @Global: consuming modules import it explicitly so the converted
 * surface stays visible in the import graph.
 */
export const DATABASE_SERVICE = Symbol('DATABASE_SERVICE');

export const InjectDatabase = (): ParameterDecorator =>
  Inject(DATABASE_SERVICE);

@Module({
  providers: [
    {
      provide: DATABASE_SERVICE,
      // Construction never connects; the pool is lazy (first with* call).
      useFactory: (): DatabaseService =>
        new DatabaseService({ config: parseDatabaseConfig() }),
    },
  ],
  exports: [DATABASE_SERVICE],
})
export class DatabaseModule {}
