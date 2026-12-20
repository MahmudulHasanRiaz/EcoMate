import { Inject, Injectable, BadRequestException, Optional } from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  PgwClaimDrizzleRepository,
  gatewaysDrizzlePgwClaim,
} from './pgw-claim-drizzle.repository';

import { PrismaService } from '../prisma/prisma.service';
import { isPipraPayConfigured } from './gateway-feature';
import { decryptGatewayCredentials } from './gateway-credentials';

/**
 * PipraPay (per-provider API gateway, gateway_piprapay).
 *
 * PipraPay is a brand/instance-hosted gateway: there is no single
 * platform host to hardcode, so the merchant configures their instance
 * base URL + API key in Settings → Payment Gateways (credentials
 * { baseUrl, apiKey }). Unconfigured = hidden from customers and every
 * call here fails closed. V3 API shape: POST {base}/api/checkout/redirect
 * -> { pp_id, pp_url }; POST {base}/api/verify-payment { pp_id } ->
 * { status: 'completed'|..., amount, currency, transaction_id, metadata }.
 * Auth header: MHS-PIPRAPAY-API-KEY. Webhooks are unsigned, so callers
 * must re-verify server-side (the controller does).
 */
@Injectable()
export class PipraPayService {
  private readonly drizzleClaim?: PgwClaimDrizzleRepository;

  constructor(
    private readonly prisma: PrismaService,
    // Packet38-C 'gateways.pgw-claim' dual-path (flag OFF,
    // fail-to-Prisma; registry/env coordinator-owned).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleClaim = database
      ? new PgwClaimDrizzleRepository(database)
      : undefined;
  }

  private drizzle() {
    return gatewaysDrizzlePgwClaim(this.flags, this.drizzleClaim);
  }

  private async getCredentials() {
    const selected = this.drizzle();
    const config: any = selected
      ? await selected.repository.gatewayConfig(selected.tenantId, 'piprapay')
      : await this.prisma.paymentGateway.findFirst({
          where: { code: 'piprapay' },
        });
    if (!config || !config.enabled)
      throw new BadRequestException('PipraPay is not enabled');
    if (!isPipraPayConfigured(config.credentials))
      throw new BadRequestException('PipraPay credentials not configured');
    const creds = decryptGatewayCredentials<{ baseUrl: string; apiKey: string }>(config.credentials);
    return { baseUrl: creds.baseUrl.replace(/\/+$/, ''), apiKey: creds.apiKey };
  }

  private async post(path: string, body: Record<string, unknown>) {
    const { baseUrl, apiKey } = await this.getCredentials();
    let res: Response;
    try {
      res = await fetch(`${baseUrl}/api/${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'MHS-PIPRAPAY-API-KEY': apiKey,
        },
        body: JSON.stringify(body),
      });
    } catch (e: any) {
      throw new BadRequestException(e?.message || 'PipraPay request failed');
    }
    const data: any = await res.json().catch(() => null);
    if (!res.ok || !data) {
      throw new BadRequestException(
        data?.error?.message || data?.message || `PipraPay ${path} failed`,
      );
    }
    return data;
  }

  async createPayment(input: {
    amount: number;
    fullName: string;
    emailAddress: string;
    mobileNumber: string;
    returnUrl: string;
    webhookUrl: string;
    metadata: Record<string, string>;
  }): Promise<{ ppId: string; ppUrl: string }> {
    const data = await this.post('checkout/redirect', {
      full_name: input.fullName,
      email_address: input.emailAddress,
      mobile_number: input.mobileNumber,
      amount: input.amount.toFixed(2),
      currency: 'BDT',
      return_url: input.returnUrl,
      webhook_url: input.webhookUrl,
      metadata: input.metadata,
    });
    if (!data.pp_id || !data.pp_url)
      throw new BadRequestException('PipraPay create payment failed');
    return { ppId: String(data.pp_id), ppUrl: String(data.pp_url) };
  }

  async verifyPayment(ppId: string): Promise<any> {
    return this.post('verify-payment', { pp_id: ppId });
  }
}
