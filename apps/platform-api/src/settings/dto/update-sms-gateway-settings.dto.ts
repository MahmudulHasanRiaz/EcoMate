import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { SMS_PROVIDERS } from '../../sms-gateway/sms-gateway.types';

/**
 * PATCH /settings/sms-gateway. Every field is optional: omitted keeps
 * the stored value, an explicit empty string clears it (secrets
 * included). `provider: null` clears the provider selection.
 */
export class UpdateSmsGatewaySettingsDto {
  @IsOptional()
  @IsIn([...SMS_PROVIDERS, null])
  provider?: (typeof SMS_PROVIDERS)[number] | null;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  apiKey?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  username?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  senderId?: string;

  /**
   * Automas only: the JSON API endpoint URL (not published in its public
   * docs — copy it from the Automas panel; required for Automas).
   * Empty string clears it. The service validates it as an https URL
   * on a public host — the DTO must not, so '' can mean "clear".
   */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  endpoint?: string;
}
