import { IsString, MaxLength, MinLength } from 'class-validator';

/**
 * POST /internal/inbox-bindings/claim — the tenant backend claims a
 * Unified Inbox channel account for one tenant. Behind the
 * InternalServiceGuard like every internal route.
 */
export class ClaimInboxBindingDto {
  /** Channel id, e.g. "messenger" | "instagram" | "whatsapp" | "tiktok". */
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  channel!: string;

  /** Provider-side account id (page / IG account / phone number id / …). */
  @IsString()
  @MinLength(1)
  @MaxLength(512)
  externalAccountId!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(128)
  tenantId!: string;

  /** Tenant DB connection id this binding points at. */
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  connectionId!: string;
}

/**
 * POST /internal/inbox-bindings/release — only the owning tenant can
 * release its binding (a release naming another tenant is a no-op
 * 404, never a cross-tenant unbind).
 */
export class ReleaseInboxBindingDto {
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  channel!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(512)
  externalAccountId!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(128)
  tenantId!: string;
}
