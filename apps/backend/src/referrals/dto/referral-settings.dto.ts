import { IsBoolean, IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';

/** Reward rules. Money is integer poisha (1 BDT = 100 poisha) — never float. */
export class ReferralSettingsDto {
  @IsOptional() @IsBoolean() enabled?: boolean;
  /** Coupon value for the referrer on a qualifying order. 0 = no reward issued. */
  @IsOptional() @IsInt() @Min(0) @Max(10_000_000) rewardAmountPoisha?: number;
  /** Coupon value for the referred friend on their qualifying order. 0 = none. */
  @IsOptional() @IsInt() @Min(0) @Max(10_000_000) friendRewardAmountPoisha?: number;
  /**
   * When the reward is issued: on 'delivered' (default — COD-safe, a placed
   * order can still be refused/returned unpaid) or on 'placed'.
   */
  @IsOptional() @IsIn(['delivered', 'placed']) rewardTrigger?: 'delivered' | 'placed';
  /** Minimum qualifying order total. 0 = any order qualifies. */
  @IsOptional() @IsInt() @Min(0) @Max(100_000_000) minOrderPoisha?: number;
}

export class SetReferralActiveDto {
  @IsBoolean() isActive: boolean;
}
