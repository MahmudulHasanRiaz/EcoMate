import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * PATCH /settings/shopify-oauth. Every field is optional: omitted
 * keeps the stored value, an explicit empty string clears it (the
 * secret included). `enabled` omitted keeps its stored value.
 */
export class UpdateShopifyOAuthSettingsDto {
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
