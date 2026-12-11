import { IsString, IsOptional, IsIn } from 'class-validator';

export class HoldOrderDto {
  @IsString()
  @IsIn([
    'Product Missing',
    'Stock Issue',
    'Damaged Product',
    'Waiting for Approval',
    'Customer Request',
    'Other',
  ])
  reason: string;

  @IsOptional()
  @IsString()
  notes?: string;
}

export class PackingQueueQueryDto {
  @IsOptional()
  @IsString()
  search?: string;
}

export class ScanOrderDto {
  @IsString()
  code: string;
}

/**
 * How the pack was verified. A real union type, not a plain `string`:
 * the service signature, the PACKED event and any future caller all
 * see the same two values the DTO validates. Declared above the DTO
 * because the `@IsIn` decorator reads it at class-definition time.
 */
export const VERIFICATION_MODES = ['strict_scan', 'manual_allowed'] as const;
export type VerificationMode = (typeof VERIFICATION_MODES)[number];

export class MarkDoneDto {
  @IsString()
  @IsIn(VERIFICATION_MODES)
  verificationMode: VerificationMode;
}
