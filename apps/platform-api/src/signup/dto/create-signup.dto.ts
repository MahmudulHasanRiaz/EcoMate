import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  Equals,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { SLUG_PATTERN } from '../signup-slug';

/** One module (add-on) chosen in the pricing builder. `id` is the
 * public add-on id (slug also accepted); quantity > 1 is only valid
 * for Unified Inbox / POS and is enforced against the catalogue in
 * SignupService — the DTO only bounds the shape. */
export class SignupModuleDto {
  @IsString()
  @Length(1, 100)
  id!: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  quantity?: number;
}

export class CreateSignupDto {
  @IsString()
  @Length(2, 80)
  tenantName!: string;

  @IsString()
  @Matches(SLUG_PATTERN, {
    message:
      'slug must be 3–30 lowercase letters, numbers or hyphens (no leading/trailing hyphen)',
  })
  slug!: string;

  @IsEmail()
  @MaxLength(254)
  ownerEmail!: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  ownerPhone?: string;

  // Minimum 12, matching the platform-user minimum
  // (PLATFORM_MIN_PASSWORD_LENGTH) and the landing signup form. The owner
  // account is the tenant's root of trust; 8 was too short.
  @IsString()
  @Length(12, 72)
  password!: string;

  @IsOptional()
  @IsString()
  captchaToken?: string;

  /** Honeypot: must stay empty (bots fill it). */
  @IsOptional()
  @IsString()
  website?: string;

  @IsBoolean()
  @Equals(true, { message: 'You must accept the terms' })
  acceptTerms!: boolean;

  /**
   * Direct-purchase signup (2026-12-13). Omitted = 'trial' (the free
   * trial package — a normal console-configured plan, chosen, never
   * forced). 'purchase' buys planSlug + modules for billingMonths
   * (1, or 12/24 with the advance free-month discount) and provisions
   * pending payment: the owner logs in and pays the invoice by manual
   * proof, or a 100% coupon activates immediately. Cross-field rules
   * (purchase needs a paid public plan, trial takes no modules/coupon,
   * quantity only for Inbox/POS) are enforced in SignupService
   * against the catalogue.
   */
  @IsOptional()
  @IsIn(['trial', 'purchase'])
  intent?: 'trial' | 'purchase';

  @IsOptional()
  @IsString()
  @MaxLength(100)
  planSlug?: string;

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

  @IsOptional()
  @IsString()
  @MaxLength(64)
  couponCode?: string;
}
