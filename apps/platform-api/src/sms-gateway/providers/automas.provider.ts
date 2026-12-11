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
 * Automas adapter.
 *
 * Docs: https://sms.automas.com.bd/api (read 2026-11-29).
 * Send: POST JSON
 *   { api_key, senderid, type: "text", scheduledDateTime: "",
 *     msg, contacts: "01886888816" }
 * Response: { response: [{ status: 0, id, msisdn }] } — status 0 =
 * success, and ONLY an explicit status 0 counts: a 2xx body with no
 * readable per-recipient status fails as provider_error (never a
 * false "sent"). Status codes: 0 success; 101 invalid message length; 102
 * sender not valid; 103 authentication failed; 104 invalid user; 105
 * invalid MSISDN; 106 incorrect API key; 107 account suspended; 108 IP
 * not allowed; 109 API access not allowed; 110 DND; 111 spam word; 1000
 * insufficient balance; 2300 destination route issue; 2400 API access
 * not allowed; 3300 system error; 2000/3000/4000 destination provider
 * unavailable.
 * Unicode: smsformat=8 for Unicode SMS (omitted for ASCII).
 * Balance: the docs show a balance API ({ api_key } → { response:
 * "xxxx.xx" }, a BDT balance) but its URL is likewise unpublished, so
 * getBalance() reports unavailable until the URL is known.
 *
 * ENDPOINT: the docs page publishes the request/response shapes but
 * the "API URL" lines render blank — no endpoint URL is published
 * there. The URL therefore comes from the stored config (`endpoint`,
 * copied from the Automas panel), and this adapter refuses to send
 * without it. Do NOT use the api.sms.net.bd/sendsms URL from the code
 * samples at the bottom of that docs page — it belongs to a different
 * service (sms.net.bd) and is stale copy-paste on their page.
 */
export class AutomasProvider implements SmsProvider {
  readonly id = 'automas' as const;

  constructor(private readonly fetchFn: SmsFetch) {}

  async send(
    input: SmsSendInput,
    config: SmsProviderConfig,
  ): Promise<SmsSendResult> {
    if (!config.endpoint) {
      throw new SmsGatewayError(
        'not_configured',
        'Automas API endpoint is not configured — copy it from the Automas panel into the SMS gateway settings.',
      );
    }
    const unicode = !isGsm7(input.message);
    const body: Record<string, unknown> = {
      api_key: config.apiKey,
      senderid: config.senderId,
      type: 'text',
      scheduledDateTime: '',
      msg: input.message,
      contacts: localForm(input.to),
    };
    if (unicode) body['smsformat'] = 8;
    const res = await postWithTimeout(this.fetchFn, config.endpoint, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const parsed = safeJson(res.text);
    const status = firstStatus(parsed);
    if (status !== null && status !== 0) {
      throw new SmsGatewayError(
        status === 1000
          ? 'insufficient_balance'
          : status === 103 || status === 106
            ? 'auth_failed'
            : 'provider_error',
        `Automas send failed (status ${status}).`,
      );
    }
    if (!res.ok) {
      throw new SmsGatewayError(
        'provider_error',
        `Automas send failed (HTTP ${res.status}).`,
      );
    }
    if (status !== 0) {
      throw new SmsGatewayError(
        'provider_error',
        'Automas send failed (no success status in the provider response).',
      );
    }
    return {
      messageId: firstId(parsed),
      segments: smsSegments(input.message),
    };
  }

  /**
   * Balance check is NOT attempted: the docs publish the balance
   * response shape ({ response: "xxxx.xx" }, BDT) but, like the send
   * URL, no balance-check URL is published on the docs page. The
   * console shows "unavailable" until the balance URL is known — the
   * send endpoint is never reused for this, because its shape differs.
   */
  async getBalance(
    _config: SmsProviderConfig,
  ): Promise<SmsBalanceResult> {
    return { balance: null, unit: null };
  }
}

/** Automas docs show contacts in local form (018...). */
function localForm(normalized880: string): string {
  return `0${normalized880.slice(3)}`;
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

function firstStatus(parsed: Record<string, unknown> | null): number | null {
  const response = parsed?.['response'];
  if (!Array.isArray(response) || response.length === 0) return null;
  const first = response[0] as Record<string, unknown>;
  const status = first?.['status'];
  if (typeof status === 'number') return status;
  if (typeof status === 'string' && /^\d+$/.test(status)) return Number(status);
  return null;
}

function firstId(parsed: Record<string, unknown> | null): string | undefined {
  const response = parsed?.['response'];
  if (!Array.isArray(response) || response.length === 0) return undefined;
  const first = response[0] as Record<string, unknown>;
  const id = first?.['id'];
  return typeof id === 'number' || typeof id === 'string'
    ? String(id)
    : undefined;
}
