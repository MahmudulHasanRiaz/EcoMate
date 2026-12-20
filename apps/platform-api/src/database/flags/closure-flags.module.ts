import { Inject, Module } from '@nestjs/common';
import { ClosureFlagsService } from './closure-flags.service';

/**
 * Platform closure-flag DI (PLATFORM-INFRA-DESIGN §6). Deliberately
 * NOT imported into app.module by this packet and not @Global — same
 * stance as PlatformDatabaseModule: the first converted module
 * imports it explicitly. Construction only parses env and emits the
 * boot audit lines; it cannot fail in production (unknown/garbled
 * config warns and fails to Prisma).
 */
export const PLATFORM_CLOSURE_FLAGS = Symbol('PLATFORM_CLOSURE_FLAGS');

/** Backend-shape alias. */
export const CLOSURE_FLAGS = PLATFORM_CLOSURE_FLAGS;

export const InjectPlatformClosureFlags = (): ParameterDecorator =>
  Inject(PLATFORM_CLOSURE_FLAGS);

/** Backend-shape alias. */
export const InjectClosureFlags = InjectPlatformClosureFlags;

@Module({
  providers: [
    {
      provide: PLATFORM_CLOSURE_FLAGS,
      useFactory: (): ClosureFlagsService => new ClosureFlagsService(),
    },
  ],
  exports: [PLATFORM_CLOSURE_FLAGS],
})
export class ClosureFlagsModule {}
