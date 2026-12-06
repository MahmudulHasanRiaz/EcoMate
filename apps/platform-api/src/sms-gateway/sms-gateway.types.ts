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
  /**
   * Fields currently overridden by SMS_* env vars on the platform-api
   * (env wins over the stored console setting). Field names only —
   * never values — so the console can badge the override instead of
   * letting an operator edit a setting that has no effect.
   */
  envOverrides: string[];
}

/** SMS_* env vars that override the stored gateway setting, by field. */
export const SMS_ENV_OVERRIDES: Record<string, string> = {
  provider: 'SMS_PROVIDER',
  apiKey: 'SMS_API_KEY',
  username: 'SMS_USERNAME',
  senderId: 'SMS_SENDER_ID',
  endpoint: 'SMS_ENDPOINT',
};

/** Field names whose SMS_* env override is set (non-empty) right now. */
export function smsEnvOverrides(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return Object.entries(SMS_ENV_OVERRIDES)
    .filter(([, varName]) => (env[varName] ?? '').trim() !== '')
    .map(([field]) => field);
}

function isPrivateOrReservedIp(host: string): boolean {
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 169 && b === 254) || // link-local / cloud metadata
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) || // CGNAT
      (a === 198 && (b === 18 || b === 19)) // benchmarking
    );
  }
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    h === '::1' || h === '::' ||
    h.startsWith('fe8') || h.startsWith('fe9') ||
    h.startsWith('fea') || h.startsWith('feb') || // fe80::/10
    h.startsWith('fc') || h.startsWith('fd') // fc00::/7 unique-local
  );
}

/**
 * The Automas endpoint is fetched server-side with the API key in the
 * request body, so it must be https (no key over plaintext) on a
 * public host (no SSRF into localhost/private/metadata addresses, no
 * embedded credentials). DNS rebinding is out of scope here — the
 * operator copies this URL from the provider panel.
 */
export function isPublicHttpsUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !host || host === 'localhost' ||
    host.endsWith('.localhost') || host.endsWith('.local') ||
    host.endsWith('.internal') || !host.includes('.')
  ) {
    return false;
  }
  return !isPrivateOrReservedIp(host);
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
