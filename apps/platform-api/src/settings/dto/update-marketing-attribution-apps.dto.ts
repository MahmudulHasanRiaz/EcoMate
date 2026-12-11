import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';

/**
 * One provider's fields in PATCH /settings/marketing-attribution-apps.
 * Every field is optional: omitted keeps the stored value, an explicit
 * empty string clears it (secrets included). `enabled` omitted keeps
 * its stored value. Each provider is independent — a patch may carry
 * any subset of providers.
 */
export class UpdateMarketingMetaAppDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  appId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  appSecret?: string;
}

export class UpdateMarketingGoogleAppDto {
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

  @IsOptional()
  @IsString()
  @MaxLength(512)
  developerToken?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  loginCustomerId?: string;
}

export class UpdateMarketingTikTokAppDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  appId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  appSecret?: string;
}

/**
 * PATCH /settings/marketing-attribution-apps. Every provider is
 * optional: omitted providers keep their stored config entirely.
 */
export class UpdateMarketingAttributionAppsSettingsDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => UpdateMarketingMetaAppDto)
  meta?: UpdateMarketingMetaAppDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => UpdateMarketingGoogleAppDto)
  google?: UpdateMarketingGoogleAppDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => UpdateMarketingTikTokAppDto)
  tiktok?: UpdateMarketingTikTokAppDto;
}
