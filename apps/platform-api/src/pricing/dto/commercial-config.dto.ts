import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';

/**
 * Propose a new CommercialConfig version (add.2 §4.1.2). Every P-value
 * is required — a config with a missing parameter is not a config.
 * The DTO guards shape only; the strict bounds (margin < 90%, P4 ≥ 0,
 * 0% margin time-boxed) are enforced by validateConfigParams in the
 * service, which is the authority.
 */
export class ProposeCommercialConfigDto {
  @IsNumber()
  @Min(0)
  minimumMarginPct!: number; // P1

  @IsNumber()
  @Min(0)
  safetyBufferPct!: number; // P2

  @IsNumber()
  @Min(0)
  tierMarginPct!: number; // P3

  @IsNumber()
  @Min(0)
  absoluteMarginFloorPct!: number; // P4

  @IsEnum(['OVERAGE', 'BLOCK'])
  defaultOverageMode!: 'OVERAGE' | 'BLOCK'; // P5

  @IsNumber()
  @Min(0)
  defaultSoftCeilingMultiple!: number; // P6

  @IsNumber()
  @Min(0)
  defaultHardCeilingMultiple!: number; // P7

  @IsNumber()
  @Min(0)
  consistencyDivergencePct!: number; // P8

  @IsInt()
  @Min(1)
  overrideDefaultExpiryDays!: number; // P9

  @IsNumber()
  @Min(0)
  paygIdleRatioAssumptionPct!: number; // P10

  @IsInt()
  @Min(1)
  paygDormancyDays!: number; // P11

  @IsInt()
  @Min(1)
  configChangeGraceDays!: number; // P12

  @IsEnum(['INCLUSIVE', 'EXCLUSIVE'])
  vatMode!: 'INCLUSIVE' | 'EXCLUSIVE'; // G3

  @IsOptional()
  @IsNumber()
  @Min(0)
  vatRatePct?: number | null;

  @IsOptional()
  @IsNumber()
  @Min(0)
  overheadBudgetBdt?: number | null; // G2 placeholder

  @IsString()
  changeReason!: string;

  /** Absent = 1st of next calendar month (Dhaka). Never in the past. */
  @IsOptional()
  @IsDateString()
  effectiveFrom?: string | null;

  /** Required when minimumMarginPct is 0 (time-boxed 0% margin). */
  @IsOptional()
  @IsDateString()
  effectiveTo?: string | null;

  @IsOptional()
  @IsBoolean()
  immediate?: boolean;

  /** Separate emergency reason — required when immediate is true. */
  @IsOptional()
  @IsString()
  emergencyReason?: string | null;
}

export class ApproveCommercialConfigDto {
  /**
   * Single-admin fallback (§4.2.2): the sole SUPERADMIN re-confirms
   * the preview's failure count. Required for self-approval; checked
   * against the preview when provided for two-person approval too.
   */
  @IsOptional()
  @IsInt()
  @Min(0)
  confirmFailureCount?: number;
}

export class CancelCommercialConfigDto {
  @IsString()
  reason!: string;
}

export class RejectCommercialConfigDto {
  @IsString()
  reason!: string;
}
