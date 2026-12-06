import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';

/**
 * One channel's fields in PATCH /settings/inbox-channel-apps. Every
 * field is optional: omitted keeps the stored value, an explicit
 * empty string clears it (secrets included). `enabled` omitted keeps
 * its stored value.
 */
export class UpdateInboxMetaChannelAppDto {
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

  @IsOptional()
  @IsString()
  @MaxLength(512)
  configId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  verifyToken?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  graphVersion?: string;
}

export class UpdateInboxWhatsAppChannelAppDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  configId?: string;
}

export class UpdateInboxTikTokChannelAppDto {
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
  @MaxLength(2048)
  authUrl?: string;
}

/**
 * PATCH /settings/inbox-channel-apps. Every channel is optional:
 * omitted channels keep their stored config entirely.
 */
export class UpdateInboxChannelAppsSettingsDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => UpdateInboxMetaChannelAppDto)
  meta?: UpdateInboxMetaChannelAppDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => UpdateInboxWhatsAppChannelAppDto)
  whatsapp?: UpdateInboxWhatsAppChannelAppDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => UpdateInboxTikTokChannelAppDto)
  tiktok?: UpdateInboxTikTokChannelAppDto;
}
