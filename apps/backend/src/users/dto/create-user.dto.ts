import {
  IsString,
  IsEmail,
  MinLength,
  IsEnum,
  IsOptional,
  IsArray,
  IsIn,
} from 'class-validator';
import { UserRole } from '../../database/shared-types';
import { MODULE_ACCESS_VALUES } from '../../common/permissions/module-access';

export class CreateUserDto {
  @IsString()
  @MinLength(1)
  firstName: string;

  @IsString()
  @MinLength(1)
  lastName: string;

  @IsString()
  @MinLength(1)
  username: string;

  @IsEmail()
  email: string;

  @IsString()
  @MinLength(1)
  phoneNumber: string;

  @IsString()
  @MinLength(6)
  password: string;

  @IsEnum(UserRole)
  role: UserRole;

  /**
   * Module-access marks (Packing Assistant / POS Manager / Order
   * Manager toggles). Only meaningful for employee role in tenants
   * without HR/employee management — enforced in UsersService.
   */
  @IsOptional()
  @IsArray()
  @IsIn(MODULE_ACCESS_VALUES as unknown as string[], { each: true })
  moduleAccess?: string[];
}
