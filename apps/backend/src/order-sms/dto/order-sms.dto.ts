import {
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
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
