import {
  IsNotEmpty,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

/**
 * POST /internal/tenant-sms/send — tenant order SMS (order
 * confirmation / status update to the customer), called by the tenant
 * backend. Metered per segment from the tenant's prepaid SMS balance
 * via the shared platform gateway.
 *
 * `reference` is the idempotency key: pass a deterministic value per
 * order event (e.g. `<orderId>:confirmed`). A retry with the same
 * reference never re-sends and never re-charges
 * (`reason:'duplicate_reference'`). After a `send_failed` result the
 * segments are refunded; retrying then requires a NEW reference.
 */
export class TenantSmsSendDto {
  @IsUUID()
  tenantId!: string;

  /** Destination BD mobile (+880... / 880... / 01...). */
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  to!: string;

  /** Plain-text message (transactional order text; may be Bengali Unicode). */
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  message!: string;

  /** Deterministic idempotency reference per order event. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  reference!: string;
}
