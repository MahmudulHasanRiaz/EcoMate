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
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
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
const num = (v: unknown): number => {
  const n = typeof v === 'string' ? Number(v) : (v as number);
  return typeof n === 'number' && Number.isFinite(n) ? n : 0;
};

/** Best-effort audio MIME from a provider URL extension. Meta audio
 * webhooks carry no mime_type, so without this the admin could not
 * tell a voice note from a file and rendered a download card
 * (Boss 2026-12-16). Query strings are ignored; unknown = null. */
export function audioMimeFromUrl(url: string): string | null {
  const ext = (url.split(/[?#]/)[0].match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toLowerCase();
  const byExt: Record<string, string> = {
    mp4: 'audio/mp4',
    m4a: 'audio/x-m4a',
    ogg: 'audio/ogg',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    aac: 'audio/aac',
    amr: 'audio/amr',
    webm: 'audio/webm',
  };
  return byExt[ext] ?? null;
}

/** Normalize one Meta attachment (image/video/audio/file/sticker/
 * location/story_mention/share) into message metadata. Provider
 * 'audio' is our internal 'voice' kind everywhere (admin player,
 * parseAttachment, send guard) — never store the provider word. */
export function metaAttachment(a: Rec): Record<string, unknown> & { kind: string } {
  const type = str(a['type']) || 'file';
  const payload = rec(a['payload']);
  const coords = rec(payload['coordinates']);
  const url = str(payload['url']);
  return {
    kind: type === 'audio' ? 'voice' : type,
    url,
    ...(type === 'audio'
      ? {
          mimeType:
            str(payload['mime_type']) || str(a['mime_type']) || audioMimeFromUrl(url),
        }
      : {}),
    ...(payload['sticker_id'] ? { stickerId: String(payload['sticker_id']) } : {}),
    ...(type === 'location'
      ? {
          latitude: num(coords['lat'] ?? payload['lat']),
          longitude: num(coords['long'] ?? payload['long']),
          name: str(a['title']) || null,
        }
      : {}),
    ...(type === 'story_mention' ? { storyMention: true } : {}),
    ...(a['title'] ? { title: str(a['title']) } : {}),
  };
}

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
        await this.handleMetaEvent(channel, accountId, event, false);
      }
      // Standby channel: we are a secondary receiver; messages still
      // ingest (dedupe makes primary+standby double delivery safe)
      // and the standby state is audit-recorded.
      for (const event of arr(entry['standby'])) {
        await this.handleMetaEvent(channel, accountId, event, true);
      }
    }
    return { received: true };
  }

  private async handleMetaEvent(
    channel: 'MESSENGER' | 'INSTAGRAM',
    accountId: string,
    event: Rec,
    standby: boolean,
  ) {
    const senderId = str(rec(event['sender'])['id']);
    const recipientId = str(rec(event['recipient'])['id']);
    const timestamp = num(event['timestamp']);
    const providerTimestamp = timestamp ? new Date(timestamp) : null;
    const binding = await this.apps.resolveBinding(channel, accountId);
    if (!binding) return;
    await runWithTenant(
      { tenantId: binding.tenantId, slug: 'inbox-webhook', status: 'ACTIVE' },
      async () => {
        const base = {
          channel,
          connectionId: binding.connectionId,
          // Echoes are addressed TO the customer: thread is recipient.
          externalThreadId: senderId,
        };
        if (standby) {
          await this.channels.recordProviderEvent({
            ...base,
            kind: 'handover.standby',
            detail: { recipientId },
          });
        }
        // Handover protocol events (messaging_handovers).
        for (const key of [
          'pass_thread_control',
          'take_thread_control',
          'request_thread_control',
          'app_roles',
        ]) {
          if (event[key]) {
            await this.channels.recordProviderEvent({
              ...base,
              kind: `handover.${key}`,
              detail: rec(event[key]) as Record<string, unknown>,
            });
          }
        }
        if (event['optin'] || event['referral']) {
          await this.channels.recordProviderEvent({
            ...base,
            kind: event['optin'] ? 'messaging.optin' : 'messaging.referral',
            detail: rec(event['optin'] ?? event['referral']) as Record<string, unknown>,
          });
        }

        const message = rec(event['message']);
        const edit = rec(event['message_edit']);
        if (edit['mid'] || message['is_deleted']) {
          await this.channels.ingestMessageEdit({
            channel,
            externalMessageId: str(edit['mid'] ?? message['mid']),
            body: typeof edit['text'] === 'string' ? edit['text'] : null,
            deleted: Boolean(message['is_deleted'] ?? edit['is_deleted']),
          });
        } else if (message['mid']) {
          const isEcho = Boolean(message['is_echo']);
          const attachments = arr(message['attachments']);
          const attachmentMeta = attachments.map((a) => metaAttachment(a));
          const quickReply = rec(message['quick_reply']);
          const replyTo = rec(message['reply_to']);
          // Diagnostic (no PII): echo reply_to proves native quote.
          console.log(`meta-echo channel=${channel} echo=${isEcho} reply_to=${Boolean(replyTo['mid'])}`);
          const body =
            str(message['text']) ||
            (attachmentMeta[0] ? `[${attachmentMeta[0].kind}]` : '[message]');
          await this.channels.ingestInbound({
            ...base,
            externalThreadId: isEcho ? recipientId : senderId,
            externalMessageId: str(message['mid']),
            body,
            direction: isEcho ? 'OUTBOUND' : 'INBOUND',
            providerEventId: `${channel}:${str(message['mid'])}`,
            providerTimestamp,
            replyToExternalMessageId: str(replyTo['mid']) || null,
            metadata: {
              ...(attachmentMeta[0] ? { attachment: attachmentMeta[0] } : {}),
              ...(attachmentMeta.length > 1 ? { attachments: attachmentMeta } : {}),
              ...(quickReply['payload']
                ? { quickReplyPayload: str(quickReply['payload']) }
                : {}),
              ...(message['sticker_id']
                ? { stickerId: String(message['sticker_id']) }
                : {}),
              ...(standby ? { standby: true } : {}),
              ...(isEcho ? { echo: true, appId: str(message['app_id']) || null } : {}),
            },
          });
        }

        const postback = rec(event['postback']);
        if (postback['payload'] || postback['title']) {
          const mid =
            str(postback['mid']) ||
            `postback:${senderId}:${timestamp}:${str(postback['payload'])}`;
          await this.channels.ingestInbound({
            ...base,
            externalMessageId: mid,
            body: str(postback['title']) || str(postback['payload']),
            providerEventId: `${channel}:${mid}`,
            providerTimestamp,
            metadata: {
              postback: {
                title: str(postback['title']),
                payload: str(postback['payload']),
                referral: rec(postback['referral']),
              },
            },
          });
        }

        const reaction = rec(event['reaction']);
        if (reaction['mid']) {
          const action = str(reaction['action']);
          // IG sends reaction:'love'; Messenger sends the emoji.
          const raw = str(reaction['emoji'] ?? reaction['reaction']);
          await this.channels.ingestReaction({
            ...base,
            targetExternalMessageId: str(reaction['mid']),
            emoji: action === 'unreact' ? '' : raw === 'love' ? '❤️' : raw,
            actorKey: senderId,
          });
        }

        const read = rec(event['read']);
        if (read['watermark'] || read['mid']) {
          await this.channels.ingestReadWatermark({
            ...base,
            watermark: num(read['watermark'])
              ? new Date(num(read['watermark']))
              : null,
            seenExternalMessageId: str(read['mid']) || null,
          });
        }
        // Instagram messaging_seen arrives as event.read {mid} on some
        // payloads and event.seen on others — accept both.
        const seen = rec(event['seen']);
        if (seen['mid'] || seen['watermark']) {
          await this.channels.ingestReadWatermark({
            ...base,
            watermark: num(seen['watermark'])
              ? new Date(num(seen['watermark']))
              : null,
            seenExternalMessageId: str(seen['mid']) || null,
          });
        }

        const delivery = rec(event['delivery']);
        const mids = Array.isArray(delivery['mids']) ? delivery['mids'] : [];
        for (const mid of mids) {
          await this.channels.ingestStatus(String(mid), 'DELIVERED');
        }
        if (!mids.length && num(delivery['watermark'])) {
          await this.channels.ingestDeliveryWatermark({
            ...base,
            watermark: new Date(num(delivery['watermark'])),
          });
        }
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
              await this.handleWhatsAppMessage(
                binding.connectionId,
                msg,
                profileName,
              );
            }
            for (const status of arr(value['statuses'])) {
              const mapped = (
                {
                  sent: 'SENT',
                  delivered: 'DELIVERED',
                  read: 'READ',
                  played: 'PLAYED',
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

  private async handleWhatsAppMessage(
    connectionId: string,
    msg: Rec,
    profileName: string,
  ) {
    const from = str(msg['from']);
    const type = str(msg['type']) || 'text';
    const ts = num(msg['timestamp']);
    const providerTimestamp = ts ? new Date(ts * 1000) : null;
    const base = {
      channel: 'WHATSAPP' as const,
      connectionId,
      externalThreadId: from,
    };
    // Reaction / edit / revoke target an earlier message; they are
    // not new thread messages.
    if (type === 'reaction') {
      const reaction = rec(msg['reaction']);
      await this.channels.ingestReaction({
        ...base,
        targetExternalMessageId: str(reaction['message_id']),
        emoji: str(reaction['emoji']),
        actorKey: from,
      });
      return;
    }
    if (type === 'edit' || type === 'revoke') {
      const inner = rec(msg[type]);
      const edited = rec(inner['message']);
      await this.channels.ingestMessageEdit({
        channel: 'WHATSAPP',
        externalMessageId: str(
          inner['original_message_id'] ?? msg['original_message_id'],
        ),
        body:
          str(rec(edited['text'])['body']) ||
          str(rec(msg['text'])['body']) ||
          null,
        deleted: type === 'revoke',
      });
      return;
    }
    const context = rec(msg['context']);
    const metadata: Record<string, unknown> = {};
    let body = '';
    if (type === 'text') {
      body = str(rec(msg['text'])['body']);
    } else if (
      ['image', 'video', 'audio', 'voice', 'document', 'sticker'].includes(type)
    ) {
      const media = rec(msg[type]);
      body = str(media['caption']) || `[${type === 'audio' ? 'voice' : type}]`;
      metadata.attachment = {
        // WhatsApp 'audio' (and legacy 'voice') = our 'voice' kind.
        kind: type === 'voice' || type === 'audio' ? 'voice' : type,
        // Provider media id, not a URL: bytes need an authenticated
        // Graph fetch (media ingest slice); never fabricate a link.
        url: '',
        providerMediaId: str(media['id']),
        mimeType: str(media['mime_type']) || null,
        caption: str(media['caption']) || null,
        name: str(media['filename']) || null,
        sha256: str(media['sha256']) || null,
        animated: Boolean(media['animated']),
      };
    } else if (type === 'location') {
      const loc = rec(msg['location']);
      body = str(loc['name']) || str(loc['address']) || '[location]';
      metadata.attachment = {
        kind: 'location',
        url: '',
        latitude: num(loc['latitude']),
        longitude: num(loc['longitude']),
        name: str(loc['name']) || null,
        address: str(loc['address']) || null,
      };
      metadata.location = metadata.attachment;
    } else if (type === 'contacts') {
      // Provider type is plural; our attachment kind is 'contact'
      // everywhere (Go ingest, parseAttachment, admin, widget).
      const list = arr(msg['contacts']);
      const first = rec(list[0]);
      const name = rec(first['name']);
      const phones = arr(first['phones']);
      const emails = arr(first['emails']);
      body = str(name['formatted_name']) || '[contact]';
      metadata.contacts = list;
      metadata.attachment = {
        kind: 'contact',
        url: '',
        contacts: list,
        contact: {
          name: str(name['formatted_name']),
          phone: str(phones[0]?.['phone']) || str(phones[0]?.['wa_id']),
          email: str(emails[0]?.['email']) || null,
          organization: str(rec(first['org'])['company']) || null,
        },
      };
    } else if (type === 'interactive') {
      const interactive = rec(msg['interactive']);
      const reply = rec(
        interactive['button_reply'] ?? interactive['list_reply'],
      );
      body = str(reply['title']) || '[interactive]';
      metadata.interactive = {
        type: str(interactive['type']),
        replyId: str(reply['id']),
        title: str(reply['title']),
        description: str(reply['description']) || null,
      };
    } else if (type === 'button') {
      const button = rec(msg['button']);
      body = str(button['text']) || '[button]';
      metadata.button = {
        text: str(button['text']),
        payload: str(button['payload']),
      };
    } else if (type === 'order') {
      const order = rec(msg['order']);
      body = str(order['text']) || '[order]';
      metadata.order = order;
    } else {
      body = `[${type}]`;
      metadata.providerType = type;
      if (msg[type]) metadata[type] = msg[type];
    }
    await this.channels.ingestInbound({
      ...base,
      externalMessageId: str(msg['id']),
      body: body || `[${type}]`,
      customerName: profileName || null,
      customerPhone: from ? `+${from}` : null,
      providerEventId: `WHATSAPP:${str(msg['id'])}`,
      providerTimestamp,
      replyToExternalMessageId: str(context['id']) || null,
      metadata,
    });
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
    const businessId = str(data['business_id'] ?? payload['business_id']);
    const binding = businessId
      ? await this.apps.resolveBinding('TIKTOK', businessId)
      : null;
    if (!binding) return { received: true };
    const conversationId = str(data['conversation_id']);
    const base = {
      channel: 'TIKTOK' as const,
      connectionId: binding.connectionId,
      externalThreadId: conversationId,
    };
    await runWithTenant(
      { tenantId: binding.tenantId, slug: 'inbox-webhook', status: 'ACTIVE' },
      async () => {
        if (eventType === 'im_mark_read_msg' || eventType.includes('mark_read')) {
          await this.channels.ingestReadWatermark({
            ...base,
            seenExternalMessageId:
              str(data['message_id'] ?? data['read_message_id']) || null,
            watermark: num(data['timestamp'])
              ? new Date(num(data['timestamp']) * 1000)
              : null,
          });
          return;
        }
        const reaction = rec(data['reaction']);
        if (
          eventType.includes('reaction') ||
          reaction['message_id'] ||
          data['reaction_emoji']
        ) {
          await this.channels.ingestReaction({
            ...base,
            targetExternalMessageId: str(
              reaction['message_id'] ?? data['message_id'],
            ),
            emoji:
              str(reaction['action']) === 'unreact'
                ? ''
                : str(reaction['emoji'] ?? data['reaction_emoji'] ?? data['emoji']),
            actorKey: str(data['sender_id'] ?? data['from_user_id'] ?? conversationId),
          });
          return;
        }
        if (eventType !== 'im_receive_msg') return;
        const messageType = str(data['message_type'] ?? data['type']).toUpperCase();
        const metadata: Record<string, unknown> = {};
        let body = str(rec(data['text'])['body'] ?? data['body']);
        // Sticker / video / image metadata (provider ids/urls as sent).
        for (const kind of ['image', 'video', 'sticker', 'audio', 'file']) {
          const media = rec(data[kind]);
          if (messageType === kind.toUpperCase() || media['url'] || media['media_id'] || media['sticker_id']) {
            const mediaUrl = str(media['url'] ?? media['media_url']);
            metadata.attachment = {
              // TikTok 'audio' = our 'voice' kind (player, not file card).
              kind: kind === 'audio' ? 'voice' : kind,
              url: mediaUrl,
              providerMediaId: str(media['media_id'] ?? media['sticker_id']) || null,
              mimeType:
                str(media['mime_type']) ||
                (kind === 'audio' ? audioMimeFromUrl(mediaUrl) : null),
              width: num(media['width']) || null,
              height: num(media['height']) || null,
              durationSeconds: num(media['duration']) || null,
            };
            if (!body) body = `[${kind === 'audio' ? 'voice' : kind}]`;
            break;
          }
        }
        const referenced = rec(
          data['referenced_message_info'] ?? data['referenced_message'],
        );
        const sender = rec(data['sender'] ?? data['from_user'] ?? data['user']);
        const tiktokName =
          str(data['sender_name'] ?? data['nickname'] ?? data['username']) ||
          str(sender['nickname'] ?? sender['display_name'] ?? sender['username'] ?? sender['name']);
        await this.channels.ingestInbound({
          ...base,
          customerName: tiktokName || null,
          externalMessageId: str(data['message_id']),
          body: body || '[message]',
          providerEventId: `TIKTOK:${str(data['message_id'])}`,
          providerTimestamp: num(data['timestamp'])
            ? new Date(num(data['timestamp']) * 1000)
            : null,
          replyToExternalMessageId:
            str(
              referenced['referenced_message_id'] ??
                referenced['message_id'] ??
                data['referenced_message_id'],
            ) || null,
          metadata,
        });
      },
    );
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

  // ── Central WhatsApp Embedded Signup page ────────────────────────
  // Single platform origin whitelisted in Meta (JS SDK Allowed
  // Domains is exact-origin, no wildcard): every tenant subdomain
  // and custom domain connects through here. Signed state only.
  @Public()
  @SkipTenant()
  @SkipSubscription()
  @RateLimitPolicy('strict_public')
  @Get('inbox/oauth/whatsapp/connect')
  async whatsappConnect(
    @Query('state') state: string,
    @Res() res: any,
  ) {
    try {
      const html = await this.channels.whatsappConnectPage(state ?? '');
      return res.status(200)
        .header('content-type', 'text/html')
        // Never cached anywhere: a stale copy of this page is a stale
        // Embedded Signup implementation (2026-12-14 old-code incident).
        .header('cache-control', 'no-store, no-cache, must-revalidate')
        .header('pragma', 'no-cache')
        .header('x-ecomate-connect-page', 'whatsapp-v24')
        .header('referrer-policy', 'no-referrer')
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy',
          "default-src 'none'; script-src 'unsafe-inline' https://connect.facebook.net; connect-src 'self' https://connect.facebook.net https://www.facebook.com https://graph.facebook.com; frame-src https://www.facebook.com https://connect.facebook.net https://staticxx.facebook.com; img-src https: data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'")
        .send(html);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Connection failed';
      return res.status(400).header('content-type', 'text/html')
        .header('cache-control', 'no-store')
        .send(`<!doctype html><title>EcoMate</title><p>${message.replace(/[<>&]/g, '')}</p>`);
    }
  }

  // Full-page redirect fallback (popup returned no session/code).
  @Public()
  @SkipTenant()
  @SkipSubscription()
  @RateLimitPolicy('strict_public')
  @Get('inbox/oauth/whatsapp/connect/redirect')
  async whatsappConnectRedirect(
    @Query('state') state: string,
    @Res() res: any,
  ) {
    try {
      const url = await this.channels.whatsappRedirectUrl(state ?? '');
      return res.status(302).header('location', url)
        .header('cache-control', 'no-store').send();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Connection failed';
      return res.status(400).header('content-type', 'text/html')
        .header('cache-control', 'no-store')
        .send(`<!doctype html><title>EcoMate</title><p>${message.replace(/[<>&]/g, '')}</p>`);
    }
  }

  @Public()
  @SkipTenant()
  @SkipSubscription()
  @RateLimitPolicy('strict_public')
  @HttpCode(HttpStatus.OK)
  @Post('inbox/oauth/whatsapp/embedded-signup')
  async whatsappEmbeddedSignupPublic(@Body() body: any) {
    const str = (v: unknown, max: number) =>
      typeof v === 'string' && v.length > 0 && v.length <= max ? v : undefined;
    const code = str(body?.code, 2048);
    const state = str(body?.state, 4096);
    if (!code || !state) {
      throw new UnauthorizedException('Invalid connect request');
    }
    return this.channels.handleWhatsAppEmbeddedSignup({
      code, state,
      wabaId: str(body?.wabaId, 64),
      phoneNumberId: str(body?.phoneNumberId, 64),
      businessId: str(body?.businessId, 64),
    });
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

  /** Visitor reaction: empty emoji removes the visitor's reaction. */
  @Post('conversations/:id/messages/:messageId/reactions')
  react(
    @Param('id') id: string,
    @Param('messageId') messageId: string,
    @Body() body: { visitorToken?: string; emoji?: string },
  ) {
    return this.channels.visitorReact(
      id,
      body?.visitorToken ?? '',
      messageId,
      body?.emoji ?? '',
    );
  }

  /** Visitor edits their own message (website channel only). */
  @Patch('conversations/:id/messages/:messageId')
  editMessage(
    @Param('id') id: string,
    @Param('messageId') messageId: string,
    @Body() body: { visitorToken?: string; body?: string },
  ) {
    return this.channels.visitorEdit(
      id,
      body?.visitorToken ?? '',
      messageId,
      body?.body ?? '',
    );
  }

  /** Visitor soft-deletes their own message (website channel only). */
  @Delete('conversations/:id/messages/:messageId')
  deleteMessage(
    @Param('id') id: string,
    @Param('messageId') messageId: string,
    @Body() body: { visitorToken?: string },
  ) {
    return this.channels.visitorDelete(id, body?.visitorToken ?? '', messageId);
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
