import { isGsm7, smsSegments } from '../sms-segments';
import {
  SmsBalanceResult,
  SmsFetch,
  SmsGatewayError,
  SmsProvider,
  SmsProviderConfig,
  SmsSendInput,
  SmsSendResult,
} from '../sms-gateway.types';
import { postWithTimeout } from './http';

/**
 * BulkSMSBD adapter.
 *
 * Docs: https://bulksmsbd.com/bulksms-api-bangladesh.php (renders only
 * the error-code table; endpoint/params corroborated by the provider's
 * WordPress plugin + Laravel/Django wrappers).
 * Send: GET|POST https://bulksmsbd.net/api/smsapi (form params)
 *   api_key, type=text|unicode, number=8801XXXXXXXXX, senderid, message
 * Success: response_code 202 ONLY — a 2xx body with no readable
 * response_code is not proof of acceptance and fails as
 * provider_error (never a false "sent"). Error codes include 1007 insufficient
 * balance and 1032 IP not whitelisted (full table on the docs page).
 * Balance: GET|POST /api/getBalanceApi. No documented delivery-report
 * endpoint.
 * Unicode: type=unicode when the message has non-GSM-7 characters
 * (Bengali), type=text otherwise — the provider segments Unicode at
 * 70 chars, so the balance service bills segments (see sms-segments).
 */
export class BulksmsbdProvider implements SmsProvider {
  readonly id = 'bulksmsbd' as const;
  private readonly baseUrl = 'https://bulksmsbd.net';

  constructor(private readonly fetchFn: SmsFetch) {}

  async send(
    input: SmsSendInput,
    config: SmsProviderConfig,
  ): Promise<SmsSendResult> {
    const params = new URLSearchParams({
      api_key: config.apiKey,
      type: isGsm7(input.message) ? 'text' : 'unicode',
      number: input.to,
      senderid: config.senderId,
      message: input.message,
    });
    const res = await postWithTimeout(
      this.fetchFn,
      `${this.baseUrl}/api/smsapi`,
      {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
      },
    );
    const parsed = safeJson(res.text);
    const code = numericCode(parsed);
    if (code !== null && code !== 202) {
      throw new SmsGatewayError(
        code === 1007
          ? 'insufficient_balance'
          : code === 1032
            ? 'auth_failed'
            : 'provider_error',
        `BulkSMSBD send failed (response_code ${code}).`,
      );
    }
    if (!res.ok) {
      throw new SmsGatewayError(
        'provider_error',
        `BulkSMSBD send failed (HTTP ${res.status}).`,
      );
    }
    if (code !== 202) {
      throw new SmsGatewayError(
        'provider_error',
        'BulkSMSBD send failed (no success response_code in the provider response).',
      );
    }
    return {
      messageId:
        typeof parsed?.message_id === 'string' ? parsed.message_id : undefined,
      segments: smsSegments(input.message),
    };
  }

  async getBalance(config: SmsProviderConfig): Promise<SmsBalanceResult> {
    try {
      const params = new URLSearchParams({ api_key: config.apiKey });
      const res = await postWithTimeout(
        this.fetchFn,
        `${this.baseUrl}/api/getBalanceApi`,
        {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: params.toString(),
        },
      );
      if (!res.ok) return { balance: null, unit: null };
      const parsed = safeJson(res.text);
      const balance =
        typeof parsed?.balance === 'number'
          ? parsed.balance
          : typeof parsed?.Balance === 'number'
            ? parsed.Balance
            : null;
      return { balance, unit: balance === null ? null : 'sms' };
    } catch {
      return { balance: null, unit: null };
    }
  }
}

function safeJson(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function numericCode(parsed: Record<string, unknown> | null): number | null {
  if (!parsed) return null;
  for (const key of ['response_code', 'code', 'status']) {
    const value = parsed[key];
    if (typeof value === 'number') return value;
    if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  }
  return null;
}
