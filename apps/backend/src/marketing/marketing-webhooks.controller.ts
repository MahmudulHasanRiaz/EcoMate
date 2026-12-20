import {
  Controller,
  Get,
  Post,
  Query,
  Headers,
  Body,
  Req,
  ConflictException,
  Inject,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  MarketingSecretDrizzleRepository,
  marketingDrizzleWebhookSecret,
} from './marketing-secret-drizzle.repository';
import { Logger } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'crypto';
import { Public } from '../common/decorators/public.decorator';
import { RateLimitPolicy } from '../common/rate-limit/rate-limit-policy.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { enqueueMarketingSync } from './marketing-sync.processor';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import {
  WEBHOOK_VERIFY_TOKEN_SETTING,
  WEBHOOK_APP_SECRET_SETTING,
  MARKETING_QUEUE,
} from './marketing.constants';

function timingSafeEqualText(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * Meta Graph webhook: `hub.mode=subscribe` verification (echo) + purchase
 * event delivery. Events are stored raw (MarketingRawPayload) and enqueue an
 * insights refresh so ROAS data stays current.
 *
 * SECURITY (2026-12-09 audit): delivery verification FAILS CLOSED. The
 * previous shape verified only `if (appSecret?.value)` — and nothing in
 * the codebase ever writes that setting, so in practice every delivery
 * was accepted unauthenticated (anyone could write raw payload rows and
 * enqueue a forced insights sync per tenant host). The HMAC also ran
 * over `JSON.stringify(parsedBody)`, which is not the byte string Meta
 * signed, so a configured secret would have rejected genuine deliveries
 * whose key order/whitespace differed. Verification now runs over the
 * captured raw body (stores/raw-body-capture.ts covers this exact route)
 * with a constant-time compare, exactly like the inbox Meta webhook.
 */
@Controller('marketing/webhooks')
export class MarketingWebhooksController {
  private readonly logger = new Logger(MarketingWebhooksController.name);
  private readonly drizzleSecret?: MarketingSecretDrizzleRepository;

  constructor(
    private prisma: PrismaService,
    @InjectQueue(MARKETING_QUEUE) private queue: Queue,
    // Packet38-C 'marketing.webhook-secret' dual-path (flag OFF;
    // secret checks return booleans, secret never leaves the
    // repository / is never returned or logged).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleSecret = database
      ? new MarketingSecretDrizzleRepository(database)
      : undefined;
  }

  private drizzle() {
    return marketingDrizzleWebhookSecret(this.flags, this.drizzleSecret);
  }

  @Public()
  @Get('meta')
  async verify(
    @Query('hub.mode') mode?: string,
    @Query('hub.verify_token') token?: string,
    @Query('hub.challenge') challenge?: string,
  ) {
    const selected = this.drizzle();
    const tokenOk = selected
      ? await selected.repository.verifyTokenMatches(
          selected.tenantId,
          WEBHOOK_VERIFY_TOKEN_SETTING,
          token,
        )
      : await (async () => {
          const setting = await this.prisma.systemSetting.findFirst({
            where: { key: WEBHOOK_VERIFY_TOKEN_SETTING },
          });
          return Boolean(
            setting?.value && token && timingSafeEqualText(token, setting.value),
          );
        })();
    if (mode === 'subscribe' && tokenOk) {
      return challenge;
    }
    throw new ConflictException('Verification failed');
  }

  @Public()
  @RateLimitPolicy('api')
  @Post('meta')
  async event(
    @Body() payload: any,
    @Headers('x-hub-signature-256') signature?: string,
    @Req() req?: any,
  ) {
    const raw: Buffer | undefined = Buffer.isBuffer(req?.rawBody)
      ? req.rawBody
      : undefined;
    const provided =
      typeof signature === 'string' && signature.startsWith('sha256=')
        ? signature.slice('sha256='.length)
        : '';
    const selected = this.drizzle();
    const signatureOk = selected
      ? await selected.repository.signatureMatches(
          selected.tenantId,
          WEBHOOK_APP_SECRET_SETTING,
          raw,
          provided,
        )
      : await (async () => {
          const appSecret = await this.prisma.systemSetting.findFirst({
            where: { key: WEBHOOK_APP_SECRET_SETTING },
          });
          const expected = appSecret?.value
            ? createHmac('sha256', appSecret.value)
                .update(raw ?? Buffer.alloc(0))
                .digest('hex')
            : '';
          return Boolean(
            appSecret?.value &&
              raw &&
              provided &&
              timingSafeEqualText(provided.toLowerCase(), expected),
          );
        })();
    if (!signatureOk) {
      throw new UnauthorizedException('Invalid signature');
    }

    // Replay dedupe: Meta retries/replays must not duplicate raw rows
    // or force a sync per replay. Identical payload for the same
    // object within 10 minutes is acknowledged without re-processing.
    {
      const recent = await this.prisma.marketingRawPayload.findMany({
        where: {
          provider: 'facebook',
          endpoint: 'webhook',
          objectId: typeof payload?.id === 'string' ? payload.id : null,
          receivedAt: { gte: new Date(Date.now() - 10 * 60_000) },
        },
        orderBy: { receivedAt: 'desc' },
        take: 20,
        select: { payloadJson: true },
      });
      const fingerprint = JSON.stringify(payload);
      if (
        recent.some((row) => JSON.stringify(row.payloadJson) === fingerprint)
      ) {
        return { received: true, duplicate: true };
      }
    }

    if (selected) {
      await selected.repository.createRawPayload(selected.tenantId, {
        provider: 'facebook',
        endpoint: 'webhook',
        objectType: payload?.object ?? 'unknown',
        objectId: typeof payload?.id === 'string' ? payload.id : null,
        payloadJson: payload,
      });
    } else {
      await this.prisma.marketingRawPayload.create({
        data: {
          provider: 'facebook',
          endpoint: 'webhook',
          objectType: payload?.object ?? 'unknown',
          objectId: typeof payload?.id === 'string' ? payload.id : null,
          payloadJson: payload as any,
        },
      });
    }

    if (payload?.object === 'ad_account' || payload?.object === 'page') {
      await enqueueMarketingSync(this.queue as any, {
        type: 'sync-all',
        forceInsights: true,
      });
    }

    return { received: true };
  }
}
