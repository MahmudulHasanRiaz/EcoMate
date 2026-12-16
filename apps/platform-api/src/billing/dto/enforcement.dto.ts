import {
  IsArray,
  IsDateString,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';

/** Postpaid exception (C2): grant or revoke a per-tenant, per-metric postpaid grant. */
export class GrantPostpaidDto {
  @IsString()
  tenantId!: string;

  /** A MeterKey, or '*' for every meter. */
  @IsString()
  metric!: string;

  @IsOptional()
  @IsString()
  reason?: string;
}

/**
 * Trusted-tenant postpaid (Boss 2026-12-16): console-enabled only.
 * `initialDeposit` is the estimated deposit held upfront; it seeds
 * the peak the held deposit must always equal.
 */
export class EnableTrustedPostpaidDto {
  @IsString()
  tenantId!: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(999_999_999)
  initialDeposit!: number;

  @IsOptional()
  @IsString()
  reason?: string;
}

export class DisableTrustedPostpaidDto {
  @IsString()
  tenantId!: string;
}

/** Offers (F3): coupon / flat campaign / free months / time-limited promo. */
export class CreateOfferDto {
  @IsIn(['coupon', 'flat_campaign', 'free_months', 'promo'])
  kind!: 'coupon' | 'flat_campaign' | 'free_months' | 'promo';

  @IsString()
  code!: string;

  @IsIn(['PERCENT', 'FIXED'])
  type!: 'PERCENT' | 'FIXED';

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(999_999_999)
  value!: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(120)
  durationMonths?: number;

  @IsOptional()
  @IsDateString()
  expiresAt?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  planIds?: string[];

  @IsOptional()
  @IsInt()
  @Min(1)
  maxRedemptions?: number;
}

export class ApplyOfferDto {
  @IsString()
  code!: string;
}

/** Formal quotes (F2). */
export class CreateQuoteDto {
  @IsString()
  planId!: string;

  @IsOptional()
  @IsString()
  planVersionId?: string;

  /** Tailored package: { pricing?: PricingDocument, overrides?: [{key, value}] }. */
  @IsOptional()
  pricing?: Record<string, unknown>;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  validDays?: number;

  @IsOptional()
  @IsString()
  note?: string;
}

export class DeclineQuoteDto {
  @IsString()
  reason!: string;
}

/** Operator review (G7/G8 refunds, G12 deposits). */
export class ReviewDecisionDto {
  @IsIn(['APPROVED', 'REJECTED'])
  decision!: 'APPROVED' | 'REJECTED';

  @IsOptional()
  @IsString()
  rejectionReason?: string;
}
