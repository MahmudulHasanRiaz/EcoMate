import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { SignupModuleDto } from './create-signup.dto';

/**
 * Public coupon quote for the signup wizard: validate a coupon
 * against the exact purchase basket (plan + modules + billing
 * period) and return the discount the provisioning invoice will
 * carry. Nothing monetary is taken from the client — the basket is
 * re-resolved from the console catalogue, same as signup itself.
 */
export class ValidateCouponDto {
  @IsString()
  @Length(1, 64)
  code!: string;

  @IsString()
  @MaxLength(100)
  planSlug!: string;

  @IsOptional()
  @IsInt()
  @IsIn([1, 12, 24])
  billingMonths?: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => SignupModuleDto)
  modules?: SignupModuleDto[];
}
