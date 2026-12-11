import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';
import { TRIAL_END_POLICIES } from '../settings.service';

export class UpdateTrialSettingsDto {
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  trialDays?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(90)
  graceDays?: number;

  /**
   * Add-on slugs a new trial includes (trial-plan signups only).
   * null (or omitted) = unset: every active add-on except custom-domain
   * and external-stores. [] = a trial with no add-ons. Unknown/inactive
   * slugs are ignored at attach time. Changing this affects NEW signups
   * only.
   */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  trialAddOnSlugs?: string[] | null;

  /** What happens when a trial-plan trial ends. Default grace_then_suspend. */
  @IsOptional()
  @IsIn(TRIAL_END_POLICIES)
  trialEndPolicy?: (typeof TRIAL_END_POLICIES)[number];

  /** F4: signup email must be verified to start a trial (default true). */
  @IsOptional()
  @IsBoolean()
  requireEmailVerification?: boolean;

  /**
   * F4: future SMS/phone verification toggle. When true, provisioning
   * requires a verified phone too (fails closed while SMS is
   * unconfigured). Default false.
   */
  @IsOptional()
  @IsBoolean()
  requirePhoneVerification?: boolean;
}
