import {
  ValidateNested,
  IsNumber,
  Min,
  IsBoolean,
  IsString,
  IsOptional,
  IsIn,
  MaxLength,
} from 'class-validator';
import { Type } from 'class-transformer';

class PhoneOrderRestrictionDto {
  @IsNumber()
  @Min(1)
  maxOrders: number;

  @IsNumber()
  @Min(1)
  timeWindowMinutes: number;

  @IsNumber()
  @Min(1)
  blockDurationMinutes: number;
}

class IpOrderRestrictionDto {
  @IsNumber()
  @Min(1)
  maxOrders: number;

  @IsNumber()
  @Min(1)
  timeWindowMinutes: number;

  @IsNumber()
  @Min(1)
  blockDurationMinutes: number;
}

class AutoBlockDto {
  @IsNumber()
  @Min(1)
  failedLoginThreshold: number;

  @IsNumber()
  @Min(1)
  failedLoginWindowMinutes: number;

  @IsBoolean()
  autoFullBlockIp: boolean;

  @IsBoolean()
  autoOrderBlockIp: boolean;

  @IsBoolean()
  autoOrderBlockPhone: boolean;
}

class BlockMessageDto {
  @IsString()
  title: string;

  @IsString()
  message: string;

  @IsString()
  ctaLabel: string;

  @IsString()
  ctaAction: string;
}

class BlockMessagesDto {
  @ValidateNested()
  @Type(() => BlockMessageDto)
  orderBlockPhone: BlockMessageDto;

  @ValidateNested()
  @Type(() => BlockMessageDto)
  orderBlockIp: BlockMessageDto;

  @ValidateNested()
  @Type(() => BlockMessageDto)
  fullBlockIp: BlockMessageDto;
}

class WpOrderRestrictionDto {
  @IsBoolean() enabled: boolean;
  // 'global' = EcoMate full order list; 'site_only' = WP local orders.
  @IsIn(['global', 'site_only']) mode: 'global' | 'site_only';
  @IsNumber() @Min(1) maxOrders: number;
  @IsNumber() @Min(1) timeWindowMinutes: number;
  @IsString() @MaxLength(500) message: string;
  @IsString() @MaxLength(32) supportPhone: string;
}
class WpToggleDto { @IsBoolean() enabled: boolean; }
class WpCodCeilingDto {
  @IsBoolean() enabled: boolean;
  @IsNumber() @Min(0) maxAmount: number;
}
class WordpressCompanionDto {
  @ValidateNested() @Type(() => WpOrderRestrictionDto)
  orderRestriction: WpOrderRestrictionDto;
  @ValidateNested() @Type(() => WpToggleDto)
  incompleteCapture: WpToggleDto;
  @ValidateNested() @Type(() => WpToggleDto)
  phoneValidation: WpToggleDto;
  @ValidateNested() @Type(() => WpCodCeilingDto)
  codCeiling: WpCodCeilingDto;
}

export class BlockSettingsDto {
  @ValidateNested()
  @Type(() => PhoneOrderRestrictionDto)
  phoneOrderRestriction: PhoneOrderRestrictionDto;

  @ValidateNested()
  @Type(() => IpOrderRestrictionDto)
  ipOrderRestriction: IpOrderRestrictionDto;

  @ValidateNested()
  @Type(() => AutoBlockDto)
  autoBlock: AutoBlockDto;

  @ValidateNested()
  @Type(() => BlockMessagesDto)
  blockMessages: BlockMessagesDto;

  // Optional: older admin builds that do not send it keep stored values
  // (service deep-merges), so a save can never wipe companion settings.
  @IsOptional()
  @ValidateNested()
  @Type(() => WordpressCompanionDto)
  wordpressCompanion?: WordpressCompanionDto;
}
