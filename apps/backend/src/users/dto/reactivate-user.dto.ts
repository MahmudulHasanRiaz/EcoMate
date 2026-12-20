import { IsEnum, IsOptional } from 'class-validator';
import { UserRole } from '../../database/shared-types';

/**
 * Identity collapse (2026-12-07): deactivation deletes the central org
 * membership and the tenant profile stores no role, so the role to
 * restore must come from the caller (the admin sends the role it
 * displays). When omitted, the service falls back to a membership that
 * is still present, and fails closed otherwise.
 */
export class ReactivateUserDto {
  @IsOptional()
  @IsEnum(UserRole)
  role?: UserRole;
}
