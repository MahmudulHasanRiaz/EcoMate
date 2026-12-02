import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';

/**
 * Create a new rate-card version (2B console). The card is created as
 * DRAFT; publishing is a separate, two-person step
 * (POST /pricing/rate-cards/:id/publish) — the maker cannot publish
 * their own card. Rates here are EXAMPLE/placeholder until the first
 * measured card + Boss approval (G5).
 */
export class CreateRateCardEntryDto {
  @IsString()
  meterKey!: string;

  @IsNumber()
  @Min(0)
  unitCost!: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  mcIdle?: number | null;

  @IsOptional()
  @IsNumber()
  @Min(0)
  mcSat?: number | null;

  @IsOptional()
  @IsNumber()
  @Min(0)
  variableSharePct?: number | null;

  @IsOptional()
  @IsString()
  bindingPool?: string | null;

  @IsOptional()
  @IsString()
  utilisationBand?: string | null;

  @IsOptional()
  @IsNumber()
  @Min(0)
  stepCostBdt?: number | null;

  @IsOptional()
  @IsNumber()
  @Min(0)
  stepCapacity?: number | null;

  @IsOptional()
  @IsString()
  derivationMethod?: string;

  @IsOptional()
  @IsString()
  poolRef?: string | null;

  @IsOptional()
  @IsBoolean()
  retryFactorApplied?: boolean;

  @IsOptional()
  @IsEnum(['PROVISIONAL', 'STABILIZING', 'STABLE'])
  confidence?: 'PROVISIONAL' | 'STABILIZING' | 'STABLE';

  @IsOptional()
  @IsString()
  window?: string | null;

  @IsOptional()
  @IsNumber()
  derivedValue?: number | null;

  @IsOptional()
  @IsNumber()
  drift?: number | null;
}

export class CreateRateCardDto {
  @IsDateString()
  effectiveFrom!: string;

  @IsOptional()
  @IsDateString()
  effectiveTo?: string | null;

  @IsOptional()
  @IsString()
  source?: string;

  @ValidateNested({ each: true })
  @Type(() => CreateRateCardEntryDto)
  entries!: CreateRateCardEntryDto[];
}
