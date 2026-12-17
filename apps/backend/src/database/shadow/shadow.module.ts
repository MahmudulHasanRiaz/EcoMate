import { Module } from '@nestjs/common';
import {
  CLOSURE_FLAGS,
  ClosureFlagsModule,
  type ClosureFlagsService,
} from '../flags';
import { ShadowCompareService } from './shadow.service';

/**
 * Shadow/soak DI (DEC-27, packet33-A). Deliberately NOT imported into
 * app.module or any feature module yet — same stance as
 * ClosureFlagsModule/DatabaseModule. Coordinator wiring (Boss-gated,
 * with the proposed DRIZZLE_SHADOW_* env pass-throughs) imports this
 * module into the first shadowed feature module; construction only
 * parses env and cannot fail in production (garbled config warns and
 * stays OFF; a garbled kill-switch fails killed).
 */
export const SHADOW_COMPARE = Symbol('SHADOW_COMPARE');

@Module({
  imports: [ClosureFlagsModule],
  providers: [
    {
      provide: SHADOW_COMPARE,
      useFactory: (
        closureFlags?: ClosureFlagsService,
      ): ShadowCompareService =>
        new ShadowCompareService({ closureFlags }),
      inject: [{ token: CLOSURE_FLAGS, optional: true }],
    },
  ],
  exports: [SHADOW_COMPARE],
})
export class ShadowModule {}

