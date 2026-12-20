import { Module } from '@nestjs/common';
import {
  CLOSURE_FLAGS,
  ClosureFlagsModule,
  type ClosureFlagsService,
} from '../flags';
import { ShadowCompareService } from './shadow.service';

/**
 * Shadow/soak DI (DEC-27, packet33-A). Packet39-C imports this into
 * DepartmentsModule (first soak candidate, departments.reads);
 * construction only parses env and cannot fail in production
 * (garbled config warns and stays OFF; a garbled kill-switch fails
 * killed). All companion defaults are empty/OFF, so importing it
 * changes no behaviour until an operator enables shadow on staging.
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

