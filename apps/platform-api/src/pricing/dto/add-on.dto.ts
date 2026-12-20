import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { PricingMeteringDto } from './pricing-document.dto';
import type { PlanLimits } from '@ecomate/shared-types';

export class CreateAddOnDto {
  @IsString()
  @Matches(/^[a-z0-9](?:[a-z0-9-]{1,58}[a-z0-9])$/, {
    message:
      'slug must be 3–60 lowercase letters, numbers or hyphens, starting and ending with a letter or number',
  })
  slug!: string;

  @IsString()
  @MinLength(2)
  name!: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsNumber()
  @Min(0)
  price!: number;

  @IsOptional()
  @IsString()
  currency?: string;

  @IsOptional()
  @IsIn(['MONTHLY', 'YEARLY', 'CUSTOM', 'ONE_TIME'])
  interval?: 'MONTHLY' | 'YEARLY' | 'CUSTOM' | 'ONE_TIME';

  @IsOptional()
  @IsInt()
  @Min(1)
  intervalDays?: number;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  features?: string[];

  @IsOptional()
  @IsObject()
  /** Plan-limit grants — see PlanLimits in @ecomate/shared-types/limits. */
  limits?: PlanLimits;

  @IsOptional()
  @IsBoolean()
  isPublic?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  sortOrder?: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => PricingMeteringDto)
  metering?: PricingMeteringDto;
}

export class UpdateAddOnDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  name?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  price?: number;

  @IsOptional()
  @IsString()
  currency?: string;

  @IsOptional()
  @IsIn(['MONTHLY', 'YEARLY', 'CUSTOM', 'ONE_TIME'])
  interval?: 'MONTHLY' | 'YEARLY' | 'CUSTOM' | 'ONE_TIME';

  @IsOptional()
  @IsInt()
  @Min(1)
  intervalDays?: number | null;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  features?: string[];

  @IsOptional()
  @IsObject()
  /** Plan-limit grants — see PlanLimits in @ecomate/shared-types/limits. */
  limits?: PlanLimits;

  @IsOptional()
  @IsBoolean()
  isPublic?: boolean;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  sortOrder?: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => PricingMeteringDto)
  metering?: PricingMeteringDto | null;
}

export class AttachAddOnDto {
  @IsOptional()
  @IsIn(['immediate', 'next_period'])
  effectiveAt?: 'immediate' | 'next_period';
}

export class DetachAddOnDto {
  @IsOptional()
  @IsIn(['immediate', 'next_period'])
  effectiveAt?: 'immediate' | 'next_period';
}

export class ConvertFeatureDto {
  @IsString()
  featureKey!: string;

  @IsNumber()
  @Min(0)
  price!: number;

  @IsOptional()
  @IsString()
  @MinLength(2)
  name?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;

  @IsOptional()
  @IsIn(['MONTHLY', 'YEARLY', 'CUSTOM', 'ONE_TIME'])
  interval?: 'MONTHLY' | 'YEARLY' | 'CUSTOM' | 'ONE_TIME';

  @IsOptional()
  @IsInt()
  @Min(1)
  intervalDays?: number;
}

/**
 * Per-tenant add-on pricing override (PATCH
 * tenants/:id/add-ons/:addOnId/pricing). Every field is optional;
 * an explicit null clears that override back to the catalog value.
 * DAILY/WEEKLY are API sugar stored as CUSTOM + 1/7 days.
 * ONE_TIME is rejected in the service: it would silently zero the
 * renewal charge without minting the one-time fee.
 */
export class UpdateTenantAddOnPricingDto {
  @IsOptional()
  @IsNumber()
  @Min(0)
  price?: number | null;

  @IsOptional()
  @IsIn(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY', 'CUSTOM', 'ONE_TIME'])
  interval?:
    | 'DAILY'
    | 'WEEKLY'
    | 'MONTHLY'
    | 'YEARLY'
    | 'CUSTOM'
    | 'ONE_TIME'
    | null;

  /** Required with interval=CUSTOM; alone it implies CUSTOM. */
  @IsOptional()
  @IsInt()
  @Min(1)
  intervalDays?: number | null;

  @IsOptional()
  @ValidateNested()
  @Type(() => PricingMeteringDto)
  metering?: PricingMeteringDto | null;

  /** Reset every override field to catalog. Cannot combine. */
  @IsOptional()
  @IsBoolean()
  clearAll?: boolean;
}
