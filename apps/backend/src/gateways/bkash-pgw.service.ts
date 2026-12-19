import { Inject, Injectable, Logger, BadRequestException, Optional } from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  PgwClaimDrizzleRepository,
  gatewaysDrizzlePgwClaim,
} from './pgw-claim-drizzle.repository';

import { PrismaService } from '../prisma/prisma.service';
import { decryptGatewayCredentials } from './gateway-credentials';

@Injectable()
export class BkashPgwService {
  private readonly logger = new Logger(BkashPgwService.name);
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
      ? await selected.repository.gatewayConfig(selected.tenantId, 'bkash_pgw')
      : await this.prisma.paymentGateway.findFirst({
          where: { code: 'bkash_pgw' },
        });
    if (!config || !config.enabled)
      throw new BadRequestException('bKash PGW is not enabled');

    const creds = decryptGatewayCredentials<any>(config.credentials);
    const env = config.mode || 'sandbox';
    const baseUrl =
      env === 'production'
        ? 'https://tokenized.pay.bka.sh/v1.2.0-beta'
        : 'https://tokenized.sandbox.bka.sh/v1.2.0-beta';

    if (
      !creds.appKey ||
      !creds.appSecret ||
      !creds.username ||
      !creds.password
    ) {
      throw new BadRequestException('bKash PGW credentials not configured');
    }
    return { ...creds, baseUrl, phoneNumber: config.phoneNumber };
  }

  async grantToken() {
    const creds = await this.getCredentials();
    try {
      const res = await fetch(
        `${creds.baseUrl}/tokenized/checkout/token/grant`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            username: creds.username,
            password: creds.password,
          },
          body: JSON.stringify({
            app_key: creds.appKey,
            app_secret: creds.appSecret,
          }),
        },
      );
      const data = await res.json();
      if (data.statusCode !== '0000')
        throw new BadRequestException(
          data.statusMessage || 'bKash grant token failed',
        );
      return {
        token: data.id_token,
        refreshToken: data.refresh_token,
        expiresIn: data.expires_in,
      };
    } catch (e: any) {
      throw new BadRequestException(e.message || 'bKash token error');
    }
  }

  async createPayment(amount: number, payerReference: string, invoiceNo: string) {
    const creds = await this.getCredentials();
    const { token } = await this.grantToken();

    const callbackBase =
      process.env['APP_URL'] ||
      `http://localhost:${process.env['PORT'] || 4000}`;

    try {
      const res = await fetch(`${creds.baseUrl}/tokenized/checkout/create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: token,
          'X-APP-Key': creds.appKey,
        },
        body: JSON.stringify({
          mode: '0011',
          payerReference,
          callbackURL: `${callbackBase}/api/payments/bkash/callback`,
          amount: String(amount),
          currency: 'BDT',
          intent: 'sale',
          merchantInvoiceNumber: `ECO-${invoiceNo}`,
        }),
      });
      const data = await res.json();
      if (data.statusCode !== '0000')
        throw new BadRequestException(
          data.statusMessage || 'bKash create payment failed',
        );
      return { paymentID: data.paymentID, bkashURL: data.bkashURL };
    } catch (e: any) {
      throw new BadRequestException(e.message || 'bKash create error');
    }
  }

  async executePayment(paymentID: string, token: string) {
    const creds = await this.getCredentials();
    try {
      const res = await fetch(`${creds.baseUrl}/tokenized/checkout/execute`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: token,
          'X-APP-Key': creds.appKey,
        },
        body: JSON.stringify({ paymentID }),
      });
      const data = await res.json();
      if (data.statusCode !== '0000')
        throw new BadRequestException(
          data.statusMessage || 'bKash execute failed',
        );
      return data;
    } catch (e: any) {
      throw new BadRequestException(e.message || 'bKash execute error');
    }
  }

  async queryPayment(paymentID: string, token: string) {
    const creds = await this.getCredentials();
    try {
      const res = await fetch(
        `${creds.baseUrl}/tokenized/checkout/payment/status`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: token,
            'X-APP-Key': creds.appKey,
          },
          body: JSON.stringify({ paymentID }),
        },
      );
      return await res.json();
    } catch (e: any) {
      throw new BadRequestException(e.message || 'bKash query error');
    }
  }
}
