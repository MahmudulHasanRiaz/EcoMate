import { Type } from 'class-transformer';
import {
  IsArray,
  IsDateString,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';
import { PricingDocumentDto } from '../../pricing/dto/pricing-document.dto';

export class CreatePlanVersionDto {
  @IsNumber()
  @Min(0)
  price!: number;

  @IsOptional()
  @IsString()
  currency?: string;

  @IsOptional()
  @IsIn(['MONTHLY', 'YEARLY', 'CUSTOM'])
  interval?: 'MONTHLY' | 'YEARLY' | 'CUSTOM';

  @IsOptional()
  @IsInt()
  @Min(1)
  intervalDays?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  trialDays?: number;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  features?: string[];

  /**
   * Numeric plan limits. Slice 3: `mediaRetentionDays` (30–3650) extends
   * inbox media retention for every tenant on this plan version beyond
   * the 30-day default; absent = default. A per-tenant override wins
   * over this value.
   */
  @IsOptional()
  @IsObject()
  limits?: Record<string, number>;

  @IsOptional()
  @IsInt()
  @Min(0)
  graceDays?: number;

  /**
   * E2 rate-change notice: when this version changes the base fee or
   * the metering rate vs the latest version, the effective date must
   * be at least 30 days out and on a Dhaka month boundary (00:00 on
   * the 1st). Unchanged rates need no date (defaults to now).
   */
  @IsOptional()
  @IsDateString()
  effectiveFrom?: string;

  /**
   * Structured pricing document (§3). When supplied, price is derived
   * from pricing.baseFee.amount. When omitted, the previous version's
   * pricing is inherited (with baseFee re-pointed at the new price, so
   * price and pricing.baseFee.amount can never drift).
   */
  @IsOptional()
  @ValidateNested()
  @Type(() => PricingDocumentDto)
  pricing?: PricingDocumentDto;
}
