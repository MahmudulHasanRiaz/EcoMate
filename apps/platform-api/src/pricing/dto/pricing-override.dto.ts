import {
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Min,
} from 'class-validator';

export class SetPricingOverrideDto {
  /** Closed keys + feature:<featureKey> (validated in the service). */
  @IsString()
  @Matches(/^(per_order_rate|minimum_monthly|base_fee|feature:[a-z0-9_]+)$/)
  key!: string;

  /** BDT. 0 for minimum_monthly means "no floor". */
  @IsNumber()
  @Min(0)
  value!: number;

  @IsOptional()
  @IsString()
  note?: string;
}
