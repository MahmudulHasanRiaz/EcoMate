import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';

/**
 * One provider's fields in PATCH /settings/oauth. Every field is
 * optional: omitted keeps the stored value, an explicit empty string
 * clears it (secrets included). `enabled` omitted keeps its stored
 * value.
 */
export class UpdateOAuthProviderDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  clientId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  clientSecret?: string;
}

/**
 * PATCH /settings/oauth. Every provider is optional: omitted providers
 * keep their stored config entirely.
 */
export class UpdateOAuthSettingsDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => UpdateOAuthProviderDto)
  google?: UpdateOAuthProviderDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => UpdateOAuthProviderDto)
  github?: UpdateOAuthProviderDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => UpdateOAuthProviderDto)
  facebook?: UpdateOAuthProviderDto;
}
