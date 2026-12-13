import {
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

export class ChangePlanDto {
  @IsUUID()
  planVersionId!: string;

  /**
   * immediate (default): switch now, credit the unused portion of the
   * current plan, start a new period and invoice the new plan.
   * next_period: record a pending change the renewal job applies at period
   * end — no invoice, no switch yet.
   */
  @IsOptional()
  @IsIn(['immediate', 'next_period'])
  effectiveAt?: 'immediate' | 'next_period';

  /**
   * Trial conversion (trial-end design 2026-11-22): the add-on ids the
   * tenant chose to KEEP in the conversion review. Undefined = no
   * add-on choice (plain plan change — trial add-ons untouched).
   * Defined (possibly empty) = confirm the kept trial-granted add-ons
   * and end the dropped ones, and include the kept add-ons' fees in
   * the conversion invoice. Ids that are not attached trial add-ons
   * are ignored. Applied immediately even with effectiveAt
   * next_period — the choice is recorded now, billing starts at the
   * deferred renewal.
   */
  @IsOptional()
  @IsArray()
  @IsUUID('all', { each: true })
  keepAddOnIds?: string[];

  /**
   * Coupon code from plan checkout (plan-change request). Redeemed
   * on the plan invoice inside the change transaction: discount at
   * invoice creation, so a 100% coupon produces a zero-total PAID
   * invoice and the switch activates with no payment proof. Trial
   * switches create no invoice and do NOT redeem — the trial-end
   * job redeems on the conversion invoice. Immediate only.
   */
  @IsOptional()
  @IsString()
  @MaxLength(30)
  couponCode?: string;
}
