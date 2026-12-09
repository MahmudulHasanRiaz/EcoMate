import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsBoolean,
  IsIn,
  IsObject,
} from 'class-validator';

export class CreateNotificationSettingDto {
  @IsString()
  @IsNotEmpty()
  @IsIn(['email', 'sms'])
  channel: string;

  @IsString()
  @IsNotEmpty()
  type: string;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsObject()
  config?: Record<string, any>;
}
