/**
 * SMS gateway types + provider contract.
 *
 * Model: ONE platform-shared gateway configured from the console (like
 * the platform SMTP transport). Tenants spend a prepaid SMS balance
 * against it; per-tenant BYO gateway is a separate future feature for
 * upper packages — the config type is already per-tenant-capable
 * (provider + credentials travel together), so BYO slots in without a
 * remodel. Masking sender IDs are FUTURE — start non-masking only.
 *
 * BTRC rule (MiMSMS notice, 2026-11-29): promotional SMS MUST be
 * Bengali (Unicode). Only machine-generated SMS (OTP, financial /
 * banking / transactional) may be English or Bangla — otherwise the
 * account may be suspended. The OTP path is machine-generated English
 * (allowed); any future promotional template MUST be Bengali Unicode,
 * and the adapters below set the provider's Unicode flag whenever the
 * message needs it. No promotional text is hardcoded anywhere here.
 */

export type SmsProviderId = 'mimsms' | 'bulksmsbd' | 'ummahhostbd' | 'automas';

export const SMS_PROVIDERS: readonly SmsProviderId[] = [
  'mimsms',
  'bulksmsbd',
  'ummahhostbd',
  'automas',
];

/** Stored `sms_gateway` PlatformSetting (secrets encrypted at rest). */
export interface SmsGatewaySettings {
  provider: SmsProviderId | null;
  /** Provider API key / token. Never returned to clients. */
  apiKey?: string | null;
  /** MiMSMS only: panel login email (the V2 auth pair is userName + apiKey). */
  username?: string | null;
  /** Non-masking sender name / sender ID, as approved in the panel. */
  senderId?: string | null;
  /**
   * Automas only: the JSON API endpoint URL, copied from the Automas
   * panel/docs. The public docs page (https://sms.automas.com.bd/api)
   * publishes the request/response shapes but NOT the endpoint URL, so
   * it is configuration, not a constant — never guess it.
   */
  endpoint?: string | null;
}

/** Public view of the gateway config (what GET /settings returns). */
export interface SmsGatewayPublic {
  provider: SmsProviderId | null;
  hasApiKey: boolean;
  hasUsername: boolean;
  senderId: string | null;
  endpoint: string | null;
  configured: boolean;
}

/** What an adapter needs for one send (already resolved + normalized). */
export interface SmsSendInput {
  /** Normalized BD number: 8801XXXXXXXXX. */
  to: string;
  /** Plain-text message. May contain Bengali Unicode. */
  message: string;
}

export interface SmsSendResult {
  /** Provider-side message id, when the provider returns one. */
  messageId?: string;
  /** Segments the message was billed as (see sms-segments). */
  segments: number;
}

export interface SmsBalanceResult {
  /** Remaining balance, or null when the provider has no balance endpoint or the call failed. */
  balance: number | null;
  /** 'sms' = remaining message count, 'bdt' = remaining money (Automas reports BDT). */
  unit: 'sms' | 'bdt' | null;
}

/** Credentials an adapter receives (resolved config, secrets included). */
export interface SmsProviderConfig {
  apiKey: string;
  username?: string;
  senderId: string;
  /** Automas only. */
  endpoint?: string;
}

/** Error thrown by adapters / the gateway service (never leaks secrets). */
export class SmsGatewayError extends Error {
  constructor(
    readonly code:
      | 'not_configured'
      | 'docs_pending'
      | 'invalid_number'
      | 'insufficient_balance'
      | 'auth_failed'
      | 'provider_error'
      | 'timeout',
    message: string,
  ) {
    super(message);
    this.name = 'SmsGatewayError';
  }
}

export interface SmsProvider {
  readonly id: SmsProviderId;
  send(input: SmsSendInput, config: SmsProviderConfig): Promise<SmsSendResult>;
  /** Best-effort balance; null when unsupported or the call fails. */
  getBalance?(config: SmsProviderConfig): Promise<SmsBalanceResult>;
}

/** Minimal fetch shape (injectable for tests). */
export type SmsFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;
