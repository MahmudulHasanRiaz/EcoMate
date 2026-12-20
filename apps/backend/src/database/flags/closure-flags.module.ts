import { Inject, Module } from '@nestjs/common';
import { ClosureFlagsService } from './closure-flags.service';

/**
 * Closure-flag DI (PLAN-v3 §9.8). Deliberately NOT imported into
 * app.module yet and not @Global — same stance as DatabaseModule: the
 * first converted module imports it explicitly, keeping the converted
 * surface visible in the import graph. Construction only parses env
 * and emits the boot audit lines; it cannot fail in production
 * (unknown/garbled config warns and fails to Prisma).
 */
export const CLOSURE_FLAGS = Symbol('CLOSURE_FLAGS');

export const InjectClosureFlags = (): ParameterDecorator =>
  Inject(CLOSURE_FLAGS);

@Module({
  providers: [
    {
      provide: CLOSURE_FLAGS,
      useFactory: (): ClosureFlagsService => new ClosureFlagsService(),
    },
  ],
  exports: [CLOSURE_FLAGS],
})
export class ClosureFlagsModule {}
