import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';

/** Record one basket price (renewal only — promos are rejected). */
export class RecordBasketPriceDto {
  @IsString()
  provider!: string;

  @IsString()
  specKey!: string;

  @IsNumber()
  @Min(0)
  amountBdt!: number;

  @IsOptional()
  @IsString()
  currency?: string;

  @IsEnum(['API', 'MANUAL', 'QUOTE'])
  source!: 'API' | 'MANUAL' | 'QUOTE';

  @IsOptional()
  @IsBoolean()
  isRenewalPrice?: boolean;

  @IsOptional()
  @IsString()
  notes?: string | null;
}

class HetznerFetchDto {
  @IsString()
  token!: string;

  @IsString()
  serverType!: string;

  @IsString()
  specKey!: string;

  @IsNumber()
  @Min(0)
  fxRateBdtPerEur!: number;
}

class DigitalOceanFetchDto {
  @IsString()
  token!: string;

  @IsString()
  slug!: string;

  @IsString()
  specKey!: string;

  @IsNumber()
  @Min(0)
  fxRateBdtPerUsd!: number;
}

class VultrFetchDto {
  @IsString()
  planId!: string;

  @IsString()
  specKey!: string;

  @IsNumber()
  @Min(0)
  fxRateBdtPerUsd!: number;
}

/**
 * Fetch plan for the three API providers. Tokens come from the
 * operator per call — they are never logged or stored.
 */
export class BasketFetchDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => HetznerFetchDto)
  hetzner?: HetznerFetchDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => DigitalOceanFetchDto)
  digitalocean?: DigitalOceanFetchDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => VultrFetchDto)
  vultr?: VultrFetchDto;
}
