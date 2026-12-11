import {
  SmsBalanceResult,
  SmsGatewayError,
  SmsProvider,
  SmsProviderConfig,
  SmsSendInput,
  SmsSendResult,
} from '../sms-gateway.types';

/**
 * UmmahHostBD adapter — DOCS PENDING.
 *
 * The provider's site (https://ummahhostbd.com) only claims "Easy API
 * Integration" — no public API documentation, endpoint, auth scheme or
 * params could be found (checked 2026-11-29). This adapter therefore
 * refuses every call with a clear error instead of guessing an
 * endpoint. Wire it for real once UmmahHostBD supplies their API docs
 * (or Boss pastes the endpoint + params from the panel) — the provider
 * stays selectable in the console with a "docs pending" note until then.
 */
export class UmmahhostbdProvider implements SmsProvider {
  readonly id = 'ummahhostbd' as const;

  async send(
    _input: SmsSendInput,
    _config: SmsProviderConfig,
  ): Promise<SmsSendResult> {
    throw new SmsGatewayError(
      'docs_pending',
      'UmmahHostBD API documentation is not available yet — the endpoint and parameters must come from the provider before this gateway can send.',
    );
  }

  async getBalance(
    _config: SmsProviderConfig,
  ): Promise<SmsBalanceResult> {
    return { balance: null, unit: null };
  }
}
