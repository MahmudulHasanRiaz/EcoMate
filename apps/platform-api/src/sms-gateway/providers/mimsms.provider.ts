import { smsSegments } from '../sms-segments';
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
 * MiMSMS V2 adapter.
 *
 * Docs: https://v2.smsapi.bd/ and https://apidoc.mimsms.com.
 * Base: https://api.mimsms.com
 * Send: POST /api/V2/SMS, JSON body
 *   { apiKey, userName, senderName, transactionType: "T",
 *     mobileNumber: "8801XXXXXXXXX", message }
 * Auth: userName (panel login email) + apiKey in the body (key from the
 * panel Utility → Developer, must be activated). transactionType "T" =
 * transactional (no DND restriction) — the OTP use-case.
 * Response codes are numeric only (200 success; 216 insufficient
 * balance; 401 invalid user/key or IP blacklisted; …). Success is
 * reported ONLY on an explicit numeric success code (200) over HTTP
 * 2xx: a 2xx body with no readable code is NOT proof the SMS was
 * accepted, so it fails as provider_error (the balance relay then
 * refunds) rather than claiming a send that may never have happened.
 * Unicode: the message travels as JSON UTF-8; the API auto-detects
 * Unicode content (no separate unicode flag in the V2 docs).
 * Balance: POST /api/V2/BalanceCheck (best-effort). Delivery report:
 * POST /api/V2/DlrApi (not polled in this round).
 *
 * GOTCHA: MiMSMS requires static-IP + domain whitelisting — the
 * staging/production server IP must be whitelisted in the MiMSMS panel
 * or sends fail with 401 even with a valid key.
 */
export class MimsmsProvider implements SmsProvider {
  readonly id = 'mimsms' as const;
  private readonly baseUrl = 'https://api.mimsms.com';

  constructor(private readonly fetchFn: SmsFetch) {}

  async send(
    input: SmsSendInput,
    config: SmsProviderConfig,
  ): Promise<SmsSendResult> {
    const body = JSON.stringify({
      apiKey: config.apiKey,
      userName: config.username,
      senderName: config.senderId,
      transactionType: 'T',
      mobileNumber: input.to,
      message: input.message,
    });
    const res = await this.post('/api/V2/SMS', body);
    const parsed = safeJson(res.text);
    const code = numericCode(parsed);
    if (code !== null && code !== 200) {
      throw new SmsGatewayError(
        code === 216
          ? 'insufficient_balance'
          : code === 401
            ? 'auth_failed'
            : 'provider_error',
        `MiMSMS send failed (code ${code}).`,
      );
    }
    if (!res.ok) {
      throw new SmsGatewayError(
        res.status === 401 ? 'auth_failed' : 'provider_error',
        `MiMSMS send failed (HTTP ${res.status}).`,
      );
    }
    if (code !== 200) {
      throw new SmsGatewayError(
        'provider_error',
        'MiMSMS send failed (no success code in the provider response).',
      );
    }
    return {
      messageId:
        typeof parsed?.messageId === 'string'
          ? parsed.messageId
          : typeof parsed?.id === 'string'
            ? parsed.id
            : undefined,
      segments: smsSegments(input.message),
    };
  }

  async getBalance(config: SmsProviderConfig): Promise<SmsBalanceResult> {
    try {
      const res = await this.post(
        '/api/V2/BalanceCheck',
        JSON.stringify({ apiKey: config.apiKey, userName: config.username }),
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

  private async post(path: string, body: string) {
    return postWithTimeout(this.fetchFn, `${this.baseUrl}${path}`, {
      headers: { 'Content-Type': 'application/json' },
      body,
    });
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

/** First numeric code-like field in the body, if any. */
function numericCode(parsed: Record<string, unknown> | null): number | null {
  if (!parsed) return null;
  for (const key of ['code', 'status', 'response_code', 'responseCode']) {
    const value = parsed[key];
    if (typeof value === 'number') return value;
    if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  }
  return null;
}
