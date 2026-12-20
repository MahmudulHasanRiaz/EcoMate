import {
  IsArray,
  IsString,
  IsEnum,
  IsOptional,
  IsObject,
} from 'class-validator';
import { UserRole, UserStatus } from '../../database/shared-types';

export class BulkDeleteUsersDto {
  @IsArray()
  @IsString({ each: true })
  ids: string[];
}

export class BulkUpdateUsersDto {
  @IsArray()
  @IsString({ each: true })
  ids: string[];

  @IsEnum(UserStatus)
  status: UserStatus;

  /**
   * Identity collapse (2026-12-07): bulk reactivation needs the role to
   * restore per user (user id → role), because deactivation deleted the
   * membership and the profile stores no role. The admin sends the roles
   * it displays. Users without an entry fail per-user with a clear
   * message (reported in `failures`, the rest still apply).
   */
  @IsOptional()
  @IsObject()
  roles?: Record<string, UserRole>;
}
