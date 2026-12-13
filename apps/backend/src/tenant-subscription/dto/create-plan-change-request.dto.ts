import {
  IsArray,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

export class CreatePlanChangeRequestDto {
  @IsUUID()
  targetPlanId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  /**
   * Trial conversion review (trial-end design 2026-11-22): the add-on
   * ids the tenant chose to KEEP. Omitted = no add-on choice (plain
   * plan change). The platform validates every id against the tenant's
   * attached trial add-ons.
   */
  @IsOptional()
  @IsArray()
  @IsUUID('all', { each: true })
  addOnIds?: string[];

  /**
   * Coupon code entered at plan checkout. The platform validates it
   * against the target plan before filing the request and applies
   * it when the plan invoice is created (100% = zero-total invoice,
   * auto-PAID + activated, no payment proof needed).
   */
  @IsOptional()
  @IsString()
  @MaxLength(30)
  couponCode?: string;
}
