import { Type } from 'class-transformer';
import {
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';

/** What-if simulation input (B6): proposed plan prices / unit costs. */
export class WhatIfPlanChangeDto {
  @IsString()
  planVersionId!: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  baseFeeBdt?: number | null;

  @IsOptional()
  @IsNumber()
  @Min(0)
  ratePerUnitBdt?: number | null;
}

export class WhatIfDto {
  @IsOptional()
  @ValidateNested({ each: true })
  @Type(() => WhatIfPlanChangeDto)
  planChanges?: WhatIfPlanChangeDto[];

  @IsOptional()
  unitCostOverrides?: Record<string, number>;
}

export class FloorCheckDto {
  @IsEnum(['rate', 'baseFee'])
  kind!: 'rate' | 'baseFee';

  @IsNumber()
  @Min(0)
  priceOrRateBdt!: number;

  @IsOptional()
  @IsString()
  meterKey?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  includedUnits?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  unitCostBdt?: number | null;
}
