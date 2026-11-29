import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { normalizeBdMobile } from './normalize';
import { smsSegments } from './sms-segments';
import {
  SmsBalanceResult,
  type SmsFetch,
  SmsGatewayError,
  SmsGatewayPublic,
  SmsProvider,
  SmsProviderId,
  SmsSendResult,
} from './sms-gateway.types';
import { AutomasProvider } from './providers/automas.provider';
import { BulksmsbdProvider } from './providers/bulksmsbd.provider';
import { MimsmsProvider } from './providers/mimsms.provider';
import { UmmahhostbdProvider } from './providers/ummahhostbd.provider';
import { SettingsService } from '../settings/settings.service';

/** DI token for the fetch implementation (tests inject a mock). */
export const SMS_FETCH = 'SMS_FETCH';

/**
 * Test / transactional SMS text for the console test-send button.
 * Machine-generated (not promotional), so English is fine under the
 * BTRC rule. Kept short and ASCII so it is always exactly 1 segment.
 */
export const SMS_TEST_MESSAGE =
  'EcoMate SMS gateway test — your gateway is working.';

/**
 * The platform-shared SMS gateway. Resolves the effective config from
 * the console `sms_gateway` setting with env overrides (env wins when
 * set, like SMTP_HOST), picks the provider adapter, and sends.
 * Fail-closed everywhere: no provider, missing credentials, or a
 * docs-pending provider means "not configured" — callers (the SMS
 * balance relay, the availability check) treat that as "phone OTP
 * unavailable" and never render a dead option or crash login.
 */
@Injectable()
export class SmsGatewayService {
  private readonly logger = new Logger(SmsGatewayService.name);

  constructor(
    private readonly settings: SettingsService,
    @Optional()
    @Inject(SMS_FETCH)
    private readonly fetchFn: SmsFetch = fetch,
  ) {}

  /** Effective config: stored setting merged with env overrides. */
  getEffectiveConfig(): SmsGatewayPublic {
    const stored = this.settings.getSmsGateway();
    const provider =
      (process.env['SMS_PROVIDER'] as SmsProviderId | undefined) ??
      stored.provider ??
      null;
    const apiKey = process.env['SMS_API_KEY'] ?? stored.apiKey ?? null;
    const username = process.env['SMS_USERNAME'] ?? stored.username ?? null;
    const senderId = process.env['SMS_SENDER_ID'] ?? stored.senderId ?? null;
    const endpoint =
      process.env['SMS_ENDPOINT'] ?? stored.endpoint ?? null;
    return {
      provider,
      hasApiKey: Boolean(apiKey),
      hasUsername: Boolean(username),
      senderId,
      endpoint,
      configured: this.isConfigured(provider, {
        apiKey,
        username,
        senderId,
        endpoint,
      }),
    };
  }

  /** Required credentials per provider (UmmahHostBD: never — docs pending). */
  private isConfigured(
    provider: SmsProviderId | null,
    creds: {
      apiKey: string | null;
      username: string | null;
      senderId: string | null;
      endpoint: string | null;
    },
  ): boolean {
    switch (provider) {
      case 'mimsms':
        return Boolean(creds.apiKey && creds.username && creds.senderId);
      case 'bulksmsbd':
        return Boolean(creds.apiKey && creds.senderId);
      case 'automas':
        return Boolean(creds.apiKey && creds.senderId && creds.endpoint);
      case 'ummahhostbd':
        return false;
      default:
        return false;
    }
  }

  /** Resolve the adapter + credentials for a send. Throws when unusable. */
  private resolveProvider(): {
    provider: SmsProvider;
    config: { apiKey: string; username?: string; senderId: string; endpoint?: string };
  } {
    const effective = this.getEffectiveConfig();
    if (!effective.provider || !effective.configured) {
      throw new SmsGatewayError(
        'not_configured',
        'No SMS gateway is configured. Select a provider and save its credentials in Settings → SMS gateway.',
      );
    }
    const stored = this.settings.getSmsGateway();
    const apiKey = process.env['SMS_API_KEY'] ?? stored.apiKey ?? '';
    const username =
      process.env['SMS_USERNAME'] ?? stored.username ?? undefined;
    const senderId = process.env['SMS_SENDER_ID'] ?? stored.senderId ?? '';
    const endpoint =
      process.env['SMS_ENDPOINT'] ?? stored.endpoint ?? undefined;
    return {
      provider: this.adapterFor(effective.provider),
      config: { apiKey, username, senderId, endpoint },
    };
  }

  private adapterFor(provider: SmsProviderId): SmsProvider {
    switch (provider) {
      case 'mimsms':
        return new MimsmsProvider(this.fetchFn);
      case 'bulksmsbd':
        return new BulksmsbdProvider(this.fetchFn);
      case 'automas':
        return new AutomasProvider(this.fetchFn);
      case 'ummahhostbd':
        return new UmmahhostbdProvider();
    }
  }

  /**
   * Send one SMS. Returns the provider message id + segments used.
   * Throws SmsGatewayError (never a raw provider body — secrets and
   * provider internals stay out of logs and API responses).
   */
  async send(input: { to: string; message: string }): Promise<SmsSendResult> {
    if (!input.message || input.message.length === 0) {
      throw new SmsGatewayError('provider_error', 'Message must not be empty.');
    }
    const to = normalizeBdMobile(input.to);
    const { provider, config } = this.resolveProvider();
    const result = await provider.send({ to, message: input.message }, config);
    return { ...result, segments: smsSegments(input.message) };
  }

  /**
   * Best-effort provider balance. Never throws — returns nulls when the
   * provider has no balance endpoint, the endpoint is unknown, or the
   * call fails. The console renders that as "unavailable".
   */
  async getBalance(): Promise<SmsBalanceResult & { provider: SmsProviderId | null }> {
    const effective = this.getEffectiveConfig();
    if (!effective.provider || !effective.configured) {
      return { balance: null, unit: null, provider: effective.provider };
    }
    try {
      const { provider, config } = this.resolveProvider();
      if (!provider.getBalance) return { balance: null, unit: null, provider: effective.provider };
      const result = await provider.getBalance(config);
      return { ...result, provider: effective.provider };
    } catch (error) {
      this.logger.warn(
        `SMS balance check failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { balance: null, unit: null, provider: effective.provider };
    }
  }

  /** Console test-send: one fixed machine-generated message, 1 segment. */
  async testSend(to: string): Promise<{
    sent: boolean;
    provider: SmsProviderId | null;
    messageId?: string;
    segments: number;
  }> {
    const result = await this.send({ to, message: SMS_TEST_MESSAGE });
    return {
      sent: true,
      provider: this.getEffectiveConfig().provider,
      messageId: result.messageId,
      segments: result.segments,
    };
  }
}
