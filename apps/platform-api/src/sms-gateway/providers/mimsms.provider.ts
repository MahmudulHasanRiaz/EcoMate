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
 *   { apiKey, userName, campaignName, senderName,
 *     transactionType: "T", mobileNumber: "8801XXXXXXXXX", message }
 * campaignName is marked optional in the docs table but REQUIRED
 * (campaignName*) in the SendSMSTRequest schema/example, so it is
 * always sent. Response detail lives in responseResult /
 * error_Data[0].error; the accepted id in success_Data[0].trackingId
 * (trxnId at top level).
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
 * Balance: POST /api/V2/BalanceCheck (best-effort); the balance is
 * the numeric string in responseResult on statusCode 200, there is
 * no balance field. Delivery report:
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
    const senderName = config.senderId.trim();
    const body = JSON.stringify({
      apiKey: config.apiKey.trim(),
      userName: config.username?.trim(),
      campaignName: 'EcoMate',
      senderName,
      transactionType: 'T',
      mobileNumber: input.to,
      message: input.message,
    });
    const res = await this.post('/api/V2/SMS', body);
    const parsed = safeJson(res.text);
    const code = numericCode(parsed, res.text);
    const detail = providerDetail(parsed);
    if (code !== null && code !== 200) {
      const meaning = CODE_MEANINGS[code];
      const senderHint =
        code === 208 || code === 217 || code === 218
          ? ` Sender name sent: "${senderName}" — it must exactly match an active Sender ID in the MiMSMS panel (Utility → Sender ID).`
          : '';
      throw new SmsGatewayError(
        code === 216
          ? 'insufficient_balance'
          : code === 401
            ? 'auth_failed'
            : 'provider_error',
        `MiMSMS send failed (code ${code}${meaning ? `: ${meaning}` : ''}${detail && detail !== meaning ? ` — ${detail}` : ''}).${senderHint}`,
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
        `MiMSMS send failed (no success code in the provider response${detail ? `: ${detail}` : ''}).`,
      );
    }
    return {
      messageId: messageIdOf(parsed),
      segments: smsSegments(input.message),
    };
  }

  async getBalance(config: SmsProviderConfig): Promise<SmsBalanceResult> {
    try {
      const res = await this.post(
        '/api/V2/BalanceCheck',
        JSON.stringify({
          apiKey: config.apiKey.trim(),
          userName: config.username?.trim(),
        }),
      );
      if (!res.ok) return { balance: null, unit: null };
      const parsed = safeJson(res.text);
      const code = numericCode(parsed, res.text);
      const fromResult =
        code === 200 && typeof parsed?.responseResult === 'string'
          ? Number(parsed.responseResult.trim())
          : NaN;
      const balance = Number.isFinite(fromResult)
        ? fromResult
        : typeof parsed?.balance === 'number'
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

/** MiMSMS V2 response-code meanings (https://v2.smsapi.bd/). The
 * provider body often carries only "Failed" as its message, so the
 * code's documented meaning is what makes a rejection diagnosable:
 * 208 = the senderName sent is not a valid Sender ID for the account
 * (217 = not found, 218 = not active). */
const CODE_MEANINGS: Record<number, string> = {
  205: 'Invalid message content',
  206: 'Invalid mobile number',
  208: 'Invalid Sender ID',
  209: 'Message length exceeds maximum limit',
  213: 'Parameter mismatch',
  216: 'Insufficient balance',
  217: 'Sender ID not found',
  218: 'Sender ID not active',
  219: 'Account not active',
  220: 'Account expired',
  221: 'SMS sending failed',
  401: 'IP blacklisted or invalid username/API key',
  500: 'MiMSMS internal server error',
};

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

/** First numeric code-like field in the body, if any. MiMSMS V2 docs
 * name only the numeric code, not its JSON field; live bodies use
 * statusCode-style fields, so accept every known spelling, nested
 * data/result wrappers, and a bare numeric body. */
function numericCode(
  parsed: Record<string, unknown> | null,
  rawText: string,
): number | null {
  const keys = [
    'statusCode', 'StatusCode', 'code', 'Code', 'status', 'Status',
    'response_code', 'responseCode', 'ResponseCode', 'errorCode',
  ];
  const scopes = [parsed, nested(parsed, 'data'), nested(parsed, 'result')];
  for (const scope of scopes) {
    if (!scope) continue;
    for (const key of keys) {
      const value = scope[key];
      if (typeof value === 'number') return value;
      if (typeof value === 'string' && /^\d+$/.test(value.trim()))
        return Number(value.trim());
    }
  }
  const bare = rawText.trim();
  if (/^\d+$/.test(bare)) return Number(bare);
  return null;
}

function nested(
  parsed: Record<string, unknown> | null,
  key: string,
): Record<string, unknown> | null {
  const value = parsed?.[key];
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

/** Provider's own message/status text, surfaced so a rejection (IP not
 * whitelisted, sender inactive, …) is diagnosable instead of generic. */
function providerDetail(parsed: Record<string, unknown> | null): string | null {
  const errorData = parsed?.['error_Data'];
  if (Array.isArray(errorData)) {
    const first = errorData[0] as Record<string, unknown> | undefined;
    const err = first?.['error'];
    if (typeof err === 'string' && err.trim()) return err.trim().slice(0, 200);
  }
  for (const scope of [parsed, nested(parsed, 'data'), nested(parsed, 'result')]) {
    if (!scope) continue;
    for (const key of ['responseResult', 'message', 'Message', 'statusMessage', 'description', 'error', 'Error']) {
      const value = scope[key];
      if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 200);
    }
    const status = scope['status'] ?? scope['Status'];
    if (typeof status === 'string' && status.trim() && !/^\d+$/.test(status.trim()))
      return status.trim().slice(0, 200);
  }
  return null;
}

function messageIdOf(parsed: Record<string, unknown> | null): string | undefined {
  const successData = parsed?.['success_Data'];
  if (Array.isArray(successData)) {
    const first = successData[0] as Record<string, unknown> | undefined;
    const tid = first?.['trackingId'];
    if (typeof tid === 'string' && tid) return tid;
    if (typeof tid === 'number') return String(tid);
  }
  for (const scope of [parsed, nested(parsed, 'data'), nested(parsed, 'result')]) {
    if (!scope) continue;
    for (const key of ['trackingId', 'trxnId', 'messageId', 'id']) {
      const value = scope[key];
      if (typeof value === 'string' && value) return value;
      if (typeof value === 'number') return String(value);
    }
  }
  return undefined;
}
