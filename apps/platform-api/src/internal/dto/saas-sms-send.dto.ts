import {
  IsNotEmpty,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

/** POST /internal/saas-sms/send — the auth service's OTP SMS relay. */
export class SaasSmsSendDto {
  @IsUUID()
  tenantId!: string;

  /** Destination BD mobile (+880... / 880... / 01...). */
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  to!: string;

  /** Plain-text message (OTP text; may be Bengali Unicode). */
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  message!: string;

  /** OTP request id — the idempotency reference for the consume. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  reference!: string;
}
