import { IsInt, IsOptional, Max, Min } from 'class-validator';

/**
 * Body for PATCH /tenants/:id/media-retention (Slice 3).
 * `mediaRetentionDays` null clears the override (the tenant inherits
 * plan > 30-day default again). A set value must be an extension:
 * 30–3650 days, never below the 30-day default.
 */
export class UpdateTenantMediaRetentionDto {
  @IsOptional()
  @IsInt()
  @Min(30)
  @Max(3650)
  mediaRetentionDays?: number | null;
}
