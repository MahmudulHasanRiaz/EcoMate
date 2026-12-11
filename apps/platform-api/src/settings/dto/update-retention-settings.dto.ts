import { IsInt, IsOptional, Max, Min } from 'class-validator';

/** Body for PATCH /settings/retention (Slice 3). */
export class UpdateRetentionSettingsDto {
  /**
   * Platform-owned media retention in whole months (1–120, default 12).
   * Tenant media retention is NOT set here — it resolves per tenant
   * (tenant override > plan > 30-day default).
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(120)
  platformMediaRetentionMonths?: number;
}
