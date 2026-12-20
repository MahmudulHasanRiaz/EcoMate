import {
  IsString,
  IsEmail,
  MinLength,
  IsOptional,
  IsEnum,
  IsArray,
  IsIn,
} from 'class-validator';
import { UserRole, UserStatus } from '../../database/shared-types';
import { MODULE_ACCESS_VALUES } from '../../common/permissions/module-access';

export class UpdateUserDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  firstName?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  lastName?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  username?: string;

  @IsOptional()
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  phoneNumber?: string;

  @IsOptional()
  @IsEnum(UserStatus)
  status?: UserStatus;

  @IsOptional()
  @IsEnum(UserRole)
  role?: UserRole;

  @IsOptional()
  @IsString()
  @MinLength(6)
  password?: string;

  /** Module-access marks; see CreateUserDto. */
  @IsOptional()
  @IsArray()
  @IsIn(MODULE_ACCESS_VALUES as unknown as string[], { each: true })
  moduleAccess?: string[];
}
