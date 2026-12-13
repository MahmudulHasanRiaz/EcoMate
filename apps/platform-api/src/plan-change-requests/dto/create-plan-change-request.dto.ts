import {
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export class PlanChangePaymentDto {
  /** 'manual' = proof-based (current); 'verified' = automatic gateway
   * (FUTURE — the service rejects it until a gateway lands). */
  @IsIn(['manual', 'verified'])
  method!: 'manual' | 'verified';

  @IsOptional()
  @IsUUID()
  proofId?: string;
}

/**
 * Internal create body (tenant backend → platform). The tenant id comes
 * from the path, never the body; requestedBy is the tenant user id from
 * the backend JWT, forwarded by the trusted backend caller.
 */
export class CreatePlanChangeRequestDto {
  @IsUUID()
  targetPlanId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  requestedBy?: string;

  /**
   * Trial conversion review (trial-end design 2026-11-22): the add-on
   * ids the tenant chose to KEEP. Omitted = no add-on choice (plain
   * plan change). The service validates every id against the tenant's
   * attached trial add-ons.
   */
  @IsOptional()
  @IsArray()
  @IsUUID('all', { each: true })
  addOnIds?: string[];

  /** C3 payment: only relevant when the target costs more than the
   * current plan. Omitted = manual (proof-based) when a payment is due. */
  @IsOptional()
  @ValidateNested()
  @Type(() => PlanChangePaymentDto)
  payment?: PlanChangePaymentDto;

  /** Coupon code from plan checkout — validated against the target
   * plan by the service; a full-coverage coupon approves payment. */
  @IsOptional()
  @IsString()
  @MaxLength(30)
  couponCode?: string;
}
