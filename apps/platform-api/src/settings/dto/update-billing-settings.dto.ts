import {
  IsBoolean,
  IsInt,
  IsOptional,
  Min,
  Max,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export class UpdateRefundPolicyDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(3650)
  periodDays?: number | null;
}

export class UpdateBillingSettingsDto {
  /** Minimum flexible deposit in BDT (G12). Default seed ৳2,000. */
  @IsOptional()
  @IsInt()
  @Min(0)
  minDepositBdt?: number;

  /** Multi-year refund policy (G7/G8). Disabled = no refund by default. */
  @IsOptional()
  @ValidateNested()
  @Type(() => UpdateRefundPolicyDto)
  refundPolicy?: UpdateRefundPolicyDto;

  /** Default C2b POS grace orders when a plan sets none. */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10000)
  posGraceOrders?: number;
}
