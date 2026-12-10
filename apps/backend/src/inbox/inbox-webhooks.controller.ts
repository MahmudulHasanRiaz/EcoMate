/**
 * Unified Inbox provider webhooks + OAuth callbacks + public website
 * chat. Public, signature-verified, rate-limited:
 *   GET/POST /api/webhooks/inbox/meta      (Messenger + Instagram)
 *   GET/POST /api/webhooks/inbox/whatsapp
 *   POST     /api/webhooks/inbox/tiktok
 *   GET      /api/inbox/oauth/:channel/callback
 *   /api/inbox/public/website/*            (tenant host resolved)
 * Meta verification: hub.mode/hub.verify_token/hub.challenge echo.
 * Event POSTs: X-Hub-Signature-256 HMAC over the RAW body (captured
 * by the route-scoped preParsing hook). TikTok: TikTok-Signature
 * t=..,s=HMAC(t + '.' + raw body). Tenant resolves from the platform
 * account binding BEFORE any tenant-DB query; unknown account or bad
 * signature = generic 401, no oracle.
 * Event POSTs answer 200 (not Nest's POST-default 201) for parity
 * with the Go go-api webhook front door (shadow-verified).
 */
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { Public } from '../common/decorators/public.decorator';
import { SkipTenant } from '../tenancy/skip-tenant.decorator';
import { SkipSubscription } from '../tenancy/skip-subscription.decorator';
import { RateLimitPolicy } from '../common/rate-limit/rate-limit-policy.decorator';
import { runWithTenant } from '../tenancy/tenant-context';
import { ChannelAppsClient } from './channel-apps.client';
import { InboxChannelsService } from './inbox-channels.service';
import { verifyHmacSha256Hex } from './inbox-state';
import { createHmac, timingSafeEqual } from 'crypto';

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec =>
  v && typeof v === 'object' ? (v as Rec) : {};
const arr = (v: unknown): Rec[] =>
  Array.isArray(v) ? v.map((x) => rec(x)) : [];
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

@Controller()
export class InboxWebhooksController {
  constructor(
    private readonly channels: InboxChannelsService,
    private readonly apps: ChannelAppsClient,
  ) {}

  // ── Meta / WhatsApp verification handshake ─────────────────────────
  @Public()
  @SkipTenant()
  @SkipSubscription()
  @Get('webhooks/inbox/meta')
  async verifyMeta(@Query() q: Record<string, string>, @Res() res: any) {
    return this.verifyHub(q, res);
  }

  @Public()
  @SkipTenant()
  @SkipSubscription()
  @Get('webhooks/inbox/whatsapp')
  async verifyWhatsApp(@Query() q: Record<string, string>, @Res() res: any) {
    return this.verifyHub(q, res);
  }

  private async verifyHub(q: Record<string, string>, res: any) {
    const apps = await this.apps.getApps();
    const expected = apps.meta.verifyToken ?? '';
    const provided = q['hub.verify_token'] ?? '';
    const ok =
      q['hub.mode'] === 'subscribe' &&
      expected.length > 0 &&
      provided.length === expected.length &&
      timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
    if (!ok) throw new UnauthorizedException('Webhook verification failed');
    return res.status(200).send(q['hub.challenge'] ?? '');
  }

  // ── Meta Messenger + Instagram events ──────────────────────────────
  @Public()
  @SkipTenant()
  @SkipSubscription()
  @RateLimitPolicy('store_webhook')
  @HttpCode(HttpStatus.OK)
  @Post('webhooks/inbox/meta')
  async metaEvents(
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Req() req: any,
    @Body() body: unknown,
  ) {
    await this.assertMetaSignature(headers, req);
    const payload = rec(body);
    const object = str(payload['object']);
    const channel = object === 'instagram' ? 'INSTAGRAM' : 'MESSENGER';
    for (const entry of arr(payload['entry'])) {
      const accountId = str(entry['id']);
      for (const event of arr(entry['messaging'])) {
        await this.handleMetaEvent(channel, accountId, event);
      }
    }
    return { received: true };
  }

  private async handleMetaEvent(
    channel: 'MESSENGER' | 'INSTAGRAM',
    accountId: string,
    event: Rec,
  ) {
    const senderId = str(rec(event['sender'])['id']);
    const message = rec(event['message']);
    const binding = await this.apps.resolveBinding(channel, accountId);
    if (!binding) return;
    await runWithTenant(
      { tenantId: binding.tenantId, slug: 'inbox-webhook', status: 'ACTIVE' },
      async () => {
        if (message['mid'] && !message['is_echo']) {
          await this.channels.ingestInbound({
            channel,
            connectionId: binding.connectionId,
            externalThreadId: senderId,
            externalMessageId: str(message['mid']),
            body: str(message['text']) || '[attachment]',
            providerEventId: `${channel}:${str(message['mid'])}`,
          });
        }
        const delivery = rec(event['delivery']);
        for (const mid of Array.isArray(delivery['mids']) ? delivery['mids'] : []) {
          await this.channels.ingestStatus(String(mid), 'DELIVERED');
        }
        // message_reads / messaging_seen carry a watermark, not mids;
        // per-message read state is not derivable — recorded nowhere
        // rather than fabricated.
      },
    );
  }

  // ── WhatsApp events ────────────────────────────────────────────────
  @Public()
  @SkipTenant()
  @SkipSubscription()
  @RateLimitPolicy('store_webhook')
  @HttpCode(HttpStatus.OK)
  @Post('webhooks/inbox/whatsapp')
  async whatsappEvents(
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Req() req: any,
    @Body() body: unknown,
  ) {
    await this.assertMetaSignature(headers, req);
    const payload = rec(body);
    for (const entry of arr(payload['entry'])) {
      for (const change of arr(entry['changes'])) {
        const value = rec(change['value']);
        const phoneNumberId = str(rec(value['metadata'])['phone_number_id']);
        const binding = await this.apps.resolveBinding('WHATSAPP', phoneNumberId);
        if (!binding) continue;
        const contacts = arr(value['contacts']);
        const profileName = str(rec(contacts[0]?.['profile'])['name']);
        await runWithTenant(
          { tenantId: binding.tenantId, slug: 'inbox-webhook', status: 'ACTIVE' },
          async () => {
            for (const msg of arr(value['messages'])) {
              const from = str(msg['from']);
              const text = str(rec(msg['text'])['body']);
              await this.channels.ingestInbound({
                channel: 'WHATSAPP',
                connectionId: binding.connectionId,
                externalThreadId: from,
                externalMessageId: str(msg['id']),
                body: text || `[${str(msg['type']) || 'message'}]`,
                customerName: profileName || null,
                customerPhone: from ? `+${from}` : null,
                providerEventId: `WHATSAPP:${str(msg['id'])}`,
              });
            }
            for (const status of arr(value['statuses'])) {
              const mapped = (
                {
                  sent: 'SENT',
                  delivered: 'DELIVERED',
                  read: 'READ',
                  failed: 'FAILED',
                } as const
              )[str(status['status']) as 'sent'];
              if (mapped) {
                const errors = arr(status['errors']);
                await this.channels.ingestStatus(
                  str(status['id']),
                  mapped,
                  errors[0] ? str(errors[0]['title'] ?? errors[0]['message']) : undefined,
                );
              }
            }
          },
        );
      }
    }
    return { received: true };
  }

  // ── TikTok events ──────────────────────────────────────────────────
  @Public()
  @SkipTenant()
  @SkipSubscription()
  @RateLimitPolicy('store_webhook')
  @HttpCode(HttpStatus.OK)
  @Post('webhooks/inbox/tiktok')
  async tiktokEvents(
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Req() req: any,
    @Body() body: unknown,
  ) {
    const apps = await this.apps.getApps();
    const secret = apps.tiktok.clientSecret ?? '';
    const header = String(headers['tiktok-signature'] ?? '');
    const parts = Object.fromEntries(
      header.split(',').map((p) => p.split('=').map((x) => x.trim())),
    );
    const t = parts['t'] ?? '';
    const s = parts['s'] ?? '';
    const raw: Buffer = req.rawBody ?? Buffer.from(JSON.stringify(body ?? {}));
    const fresh = Math.abs(Date.now() / 1000 - Number(t)) < 300;
    const expected = secret
      ? createHmac('sha256', secret).update(`${t}.`).update(raw).digest('hex')
      : '';
    const ok =
      fresh &&
      expected.length > 0 &&
      s.length === expected.length &&
      timingSafeEqual(Buffer.from(s.toLowerCase()), Buffer.from(expected));
    if (!ok) throw new UnauthorizedException('Invalid webhook signature');

    const payload = rec(body);
    const eventType = str(payload['event'] ?? payload['event_type']);
    const data = rec(payload['data'] ?? payload['content']);
    if (eventType === 'im_receive_msg') {
      const businessId = str(data['business_id'] ?? payload['business_id']);
      const binding = await this.apps.resolveBinding('TIKTOK', businessId);
      if (binding) {
        await runWithTenant(
          { tenantId: binding.tenantId, slug: 'inbox-webhook', status: 'ACTIVE' },
          () =>
            this.channels.ingestInbound({
              channel: 'TIKTOK',
              connectionId: binding.connectionId,
              externalThreadId: str(data['conversation_id']),
              externalMessageId: str(data['message_id']),
              body: str(rec(data['text'])['body'] ?? data['body']) || '[message]',
              providerEventId: `TIKTOK:${str(data['message_id'])}`,
            }),
        );
      }
    }
    return { received: true };
  }

  private async assertMetaSignature(
    headers: Record<string, string | string[] | undefined>,
    req: any,
  ) {
    const apps = await this.apps.getApps();
    const secret = apps.meta.appSecret ?? '';
    const header = String(headers['x-hub-signature-256'] ?? '');
    const provided = header.startsWith('sha256=') ? header.slice(7) : '';
    const raw: Buffer | undefined = req.rawBody;
    if (!raw || !verifyHmacSha256Hex(raw, secret, provided)) {
      throw new UnauthorizedException('Invalid webhook signature');
    }
  }

  // ── OAuth callback ─────────────────────────────────────────────────
  @Public()
  @SkipTenant()
  @SkipSubscription()
  @Get('inbox/oauth/:channel/callback')
  async oauthCallback(
    @Param('channel') channel: string,
    @Query() query: Record<string, string | undefined>,
    @Res() res: any,
  ) {
    try {
      await this.channels.handleCallback(channel, query);
      return res
        .status(200)
        .header('content-type', 'text/html')
        .send(
          '<!doctype html><title>EcoMate</title><p>Channel connected. You can close this tab and return to EcoMate Unified Inbox.</p>',
        );
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Connection failed';
      return res
        .status(400)
        .header('content-type', 'text/html')
        .send(
          `<!doctype html><title>EcoMate</title><p>Connection failed: ${message.replace(/[<>&]/g, '')}</p>`,
        );
    }
  }
}

/**
 * Public website live chat. Tenant resolves from the storefront host
 * (TenantMiddleware); no auth, visitor token guards each conversation.
 * Rate-limited as strict public traffic.
 */
@Controller('inbox/public/website')
@Public()
@SkipSubscription()
@RateLimitPolicy('strict_public')
export class InboxPublicController {
  constructor(private readonly channels: InboxChannelsService) {}

  @Get('status')
  status() {
    return this.channels.websiteStatus();
  }

  @Post('conversations')
  start(@Body() body: { name?: string; phone?: string }) {
    return this.channels.startVisitorConversation(body ?? {});
  }

  @Post('conversations/:id/profile')
  profile(
    @Param('id') id: string,
    @Body() body: { visitorToken?: string; name?: string },
  ) {
    return this.channels.updateVisitorProfile(id, body?.visitorToken ?? '', {
      name: body?.name,
    });
  }

  @Post('conversations/:id/messages')
  send(
    @Param('id') id: string,
    @Body()
    body: {
      visitorToken?: string;
      body?: string;
      clientMessageId?: string;
      replyToMessageId?: string;
      attachment?: Record<string, unknown>;
    },
  ) {
    return this.channels.visitorSend(
      id,
      body?.visitorToken ?? '',
      body?.body ?? '',
      body?.clientMessageId,
      {
        replyToMessageId: body?.replyToMessageId,
        attachment: body?.attachment,
      },
    );
  }

  /** Visitor media upload: multipart file + visitorToken in a field,
   * optional durationSeconds field for voice/video length checks.
   *
   * ORDERING MATTERS: @fastify/multipart yields the file part as soon as
   * its header is seen, and `file.fields` is a live view of the multipart
   * body parsed *so far*. Fields appended after the file part (the widget
   * sends visitorToken/durationSeconds after the file) are NOT present
   * yet when `req.file()` resolves — for a real phone photo they arrive
   * megabytes later. Reading them before `toBuffer()` therefore always
   * yields an empty token and every visitor upload failed with
   * "Invalid visitor token". Drain the file stream FIRST, then read the
   * fields. The widget also appends the token first as belt-and-braces,
   * but the server must not depend on part order. */
  @Post('conversations/:id/upload')
  async upload(
    @Param('id') id: string,
    @Req() req: any,
  ) {
    const file = await req.file();
    if (!file) throw new BadRequestException('No file uploaded');
    const buffer = await file.toBuffer();
    const token =
      file.fields?.visitorToken && typeof file.fields.visitorToken === 'object'
        ? String((file.fields.visitorToken as { value?: unknown }).value ?? '')
        : '';
    const durationSeconds =
      file.fields?.durationSeconds && typeof file.fields.durationSeconds === 'object'
        ? Number((file.fields.durationSeconds as { value?: unknown }).value ?? NaN)
        : null;
    return this.channels.visitorUpload(id, token, {
      buffer,
      mimetype: file.mimetype ?? '',
      filename: file.filename ?? 'upload',
      size: buffer.length,
      durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : null,
    });
  }

  /** Order from a catalog message, right in the chat. */
  @Post('conversations/:id/catalog-order')
  catalogOrder(
    @Param('id') id: string,
    @Body()
    body: {
      visitorToken?: string;
      messageId?: string;
      items?: Array<{ productId?: string; variantId?: string | null; quantity?: number }>;
      address?: string;
      clientOrderId?: string;
    },
  ) {
    return this.channels.visitorCatalogOrder(id, body?.visitorToken ?? '', {
      messageId: body?.messageId,
      items: body?.items,
      address: body?.address,
      clientOrderId: body?.clientOrderId,
    });
  }

  /** 60s Socket.IO ticket; visitor token travels in the POST body only. */
  @Post('conversations/:id/realtime-ticket')
  realtimeTicket(
    @Param('id') id: string,
    @Body() body: { visitorToken?: string },
  ) {
    return this.channels.visitorRealtimeTicket(id, body?.visitorToken ?? '');
  }

  @Get('conversations/:id/messages')
  messages(
    @Param('id') id: string,
    @Query('visitorToken') visitorToken?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.channels.visitorMessages(
      id,
      visitorToken ?? '',
      cursor,
      limit ? parseInt(limit, 10) : undefined,
    );
  }
}
