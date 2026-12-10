import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import {
  ORDER_SMS_EVENT_TYPES,
  ORDER_SMS_MAX_TEMPLATE_LENGTH,
  type OrderSmsEventType,
} from '../order-sms-template';

export class UpdateOrderSmsSettingDto {
  @IsIn(ORDER_SMS_EVENT_TYPES as unknown as string[])
  eventType: OrderSmsEventType;

  @IsBoolean()
  enabled: boolean;

  /** Omit to keep the stored/default template. Validated in the service. */
  @IsOptional()
  @IsString()
  @MaxLength(ORDER_SMS_MAX_TEMPLATE_LENGTH)
  template?: string;

  /** order_status only: statuses that trigger the SMS. */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  statuses?: string[];
}

export class OrderSmsStatusSettingItemDto {
  @IsString()
  @MaxLength(100)
  status: string;

  @IsBoolean()
  enabled: boolean;

  /** Omit to use the ready default template for this status. */
  @IsOptional()
  @IsString()
  @MaxLength(ORDER_SMS_MAX_TEMPLATE_LENGTH)
  template?: string;
}

/** Full per-status list from Settings → SMS Notifications (one save). */
export class UpdateOrderSmsStatusSettingsDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OrderSmsStatusSettingItemDto)
  settings: OrderSmsStatusSettingItemDto[];
}
