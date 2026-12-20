import { BadRequestException } from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';
import { CHAT_UNSUPPORTED_TYPE_MESSAGE, CHAT_VIDEO_MAX_SECONDS, CHAT_VIDEO_TOO_LONG_MESSAGE, CHAT_VOICE_MAX_SECONDS, CHAT_VOICE_TOO_LONG_MESSAGE, chatMediaMaxBytes, chatMediaTooLargeMessage, isAllowedChatMime, type ChatMediaKind } from './chat-media';

/**
 * Rich Inbox message content: reply quotes, media attachments and product
 * catalogs. All three ride the existing InboxMessage row: the quote FK +
 * snapshot live in columns (migration 20261207093000), while attachment /
 * catalog / catalog-order payloads live in metadata JSON so the realtime
 * wire stays self-contained and resume/list need no joins.
 *
 * HYBRID-BACKEND BOUNDARY (decided architecture, finalised by Boss): this module is the transport-
 * neutral contract for rich messages. The Socket.IO/HTTP wire carries
 * plain JSON ({replyToMessageId, quoted, attachment, catalog,
 * catalogOrder}) — a future Go realtime/webhook service can emit and
 * consume the same payloads without knowing Nest internals. Media
 * bytes never flow through here: upload/ingest lives behind
 * MediaService (Rust extraction candidate: transcode/thumbnail/search),
 * and provider webhook intake (Go extraction candidate) only needs to
 * produce these same payload shapes.
 */

export type InboxAttachmentKind =
  | 'image'
  | 'video'
  | 'voice'
  | 'file'
  | 'sticker'
  | 'location'
  | 'contact';

export interface InboxAttachment {
  kind: InboxAttachmentKind;
  /** Absent for location/contact (structured payloads, no bytes). */
  url?: string;
  /** Location payload. */
  latitude?: number | null;
  longitude?: number | null;
  address?: string | null;
  /** Contact-card payload. */
  contact?: {
    name: string;
    phone: string;
    email?: string | null;
    organization?: string | null;
  } | null;
  mimeType?: string | null;
  sizeBytes?: number | null;
  durationSeconds?: number | null;
  name?: string | null;
  /** Media library row the bytes came from. Lets readers tell an
   * expired/deleted file from a live one instead of rendering a
   * broken link. Absent on legacy / provider-supplied attachments. */
  mediaId?: string | null;
  /** 'ok' (or absent) = render normally; 'expired' = the Media row
   * is gone; 'blocked' = staff removed the media. Clients render a
   * clean placeholder for anything but 'ok', never the raw URL. */
  status?: 'ok' | 'expired' | 'blocked' | null;
}

export interface CatalogProductItem {
  productId: string;
  variantId?: string | null;
  variantName?: string | null;
  name: string;
  price: number;
  imageUrl?: string | null;
  url?: string | null;
  /** All active variants, so the customer can pick in chat. */
  variants?: Array<{ variantId: string; variantName: string; price: number }> | null;
}

export interface CatalogOrderInfo {
  orderId: string;
  displayId?: string | null;
  total: number;
}

export interface MessageTemplate {
  name: string;
  language: string;
  parameters?: string[];
}

export interface MessageContent {
  replyToMessageId?: string | null;
  quotedBody?: string | null;
  quotedDirection?: string | null;
  quotedSenderLabel?: string | null;
  attachment?: InboxAttachment | null;
  catalog?: { products: CatalogProductItem[] } | null;
  catalogOrder?: CatalogOrderInfo | null;
}

const MAX_URL = 2000;

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function cleanUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const url = value.trim().slice(0, MAX_URL);
  // Only same-origin / app-hosted media or https product links. Never
  // javascript: / data: URLs from a client.
  if (!/^(https?:\/\/|\/)/i.test(url)) return null;
  return url || null;
}

/** Validate a client-supplied attachment; returns null when absent.
 * Chat guardrails (Slice 1): per-kind MIME allow-list, per-kind size
 * caps (image 5 MB, video 10 MB, voice 5 MB) and duration caps
 * (video 60 s, voice 120 s). A client can only attach a URL the
 * server issued (upload) or a provider URL — it cannot smuggle an
 * oversized / wrong-type file past the upload endpoint. */
export function parseAttachment(raw: unknown): InboxAttachment | null {
  const v = asRecord(raw);
  if (!v.kind && !v.url) return null;
  const kinds: InboxAttachmentKind[] = [
    'image', 'video', 'voice', 'file', 'sticker', 'location', 'contact',
  ];
  // Legacy WhatsApp rows/clients used the provider's plural
  // 'contacts'; normalise to the one internal kind, 'contact'.
  if (v.kind === 'contacts') v.kind = 'contact';
  if (!kinds.includes(v.kind as InboxAttachmentKind)) {
    throw new BadRequestException(
      'attachment.kind must be image, video, voice, file, sticker, location or contact',
    );
  }
  const kind = v.kind as InboxAttachmentKind;
  const name = typeof v.name === 'string' ? v.name.trim().slice(0, 160) || null : null;

  // Structured kinds carry no bytes and no URL.
  if (kind === 'location') {
    const latitude = typeof v.latitude === 'number' ? v.latitude : NaN;
    const longitude = typeof v.longitude === 'number' ? v.longitude : NaN;
    if (
      !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180
    ) {
      throw new BadRequestException(
        'attachment.latitude/longitude must be valid coordinates',
      );
    }
    return {
      kind,
      latitude,
      longitude,
      name,
      address:
        typeof v.address === 'string' ? v.address.trim().slice(0, 300) || null : null,
    };
  }
  if (kind === 'contact') {
    const c = asRecord(v.contact);
    const wa = asRecord(Array.isArray(v.contacts) ? v.contacts[0] : null);
    const waName = asRecord(wa.name);
    const waPhone = asRecord(Array.isArray(wa.phones) ? wa.phones[0] : null);
    const waEmail = asRecord(Array.isArray(wa.emails) ? wa.emails[0] : null);
    const contactName =
      (typeof c.name === 'string' ? c.name.trim() : '') ||
      (typeof waName.formatted_name === 'string' ? waName.formatted_name.trim() : '') ||
      name || '';
    const phone = (
      typeof c.phone === 'string'
        ? c.phone
        : typeof waPhone.phone === 'string'
          ? waPhone.phone
          : typeof waPhone.wa_id === 'string'
            ? waPhone.wa_id
            : ''
    ).trim().slice(0, 40);
    if (!contactName || !phone) {
      throw new BadRequestException('attachment.contact needs name and phone');
    }
    return {
      kind,
      name: contactName.slice(0, 160),
      contact: {
        name: contactName.slice(0, 160),
        phone,
        email:
          (typeof c.email === 'string' ? c.email.trim() : '') ||
          (typeof waEmail.email === 'string' ? waEmail.email.trim() : '')
            ? ((typeof c.email === 'string' ? c.email.trim() : '') ||
                (typeof waEmail.email === 'string' ? waEmail.email.trim() : '')).slice(0, 200)
            : null,
        organization:
          typeof c.organization === 'string'
            ? c.organization.trim().slice(0, 160) || null
            : typeof asRecord(wa.org).company === 'string'
              ? String(asRecord(wa.org).company).trim().slice(0, 160) || null
              : null,
      },
    };
  }

  const mediaKind = kind as ChatMediaKind;
  const url = cleanUrl(v.url);
  if (!url) throw new BadRequestException('attachment.url is required');
  const mimeType =
    typeof v.mimeType === 'string' ? v.mimeType.slice(0, 120) : null;
  if (mimeType && !isAllowedChatMime(mediaKind, mimeType)) {
    throw new BadRequestException(CHAT_UNSUPPORTED_TYPE_MESSAGE);
  }
  const sizeBytes =
    typeof v.sizeBytes === 'number' && v.sizeBytes > 0
      ? Math.floor(v.sizeBytes)
      : null;
  if (sizeBytes !== null && sizeBytes > chatMediaMaxBytes(mediaKind)) {
    throw new BadRequestException(chatMediaTooLargeMessage(mediaKind));
  }
  const maxSeconds =
    kind === 'video'
      ? CHAT_VIDEO_MAX_SECONDS
      : kind === 'voice'
        ? CHAT_VOICE_MAX_SECONDS
        : null;
  const durationSeconds =
    typeof v.durationSeconds === 'number' && v.durationSeconds > 0
      ? Math.floor(v.durationSeconds)
      : null;
  if (durationSeconds !== null && maxSeconds !== null && durationSeconds > maxSeconds) {
    throw new BadRequestException(
      kind === 'video' ? CHAT_VIDEO_TOO_LONG_MESSAGE : CHAT_VOICE_TOO_LONG_MESSAGE,
    );
  }
  const status =
    v.status === 'expired' || v.status === 'blocked' || v.status === 'ok'
      ? (v.status as 'ok' | 'expired' | 'blocked')
      : null;
  return {
    kind,
    url,
    mimeType,
    sizeBytes,
    durationSeconds,
    name,
    mediaId:
      typeof v.mediaId === 'string' && v.mediaId.trim()
        ? v.mediaId.trim().slice(0, 100)
        : null,
    status,
  };
}

/** Validate quick-reply chips: trimmed, deduped, <=13, each <=80 chars. */
export function parseQuickReplies(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) throw new BadRequestException('quickReplies must be an array');
  const out = [...new Set(raw.map((r) => String(r ?? '').trim()).filter(Boolean))];
  if (!out.length) return null;
  if (out.length > 13) throw new BadRequestException('At most 13 quick replies');
  if (out.some((r) => r.length > 80)) {
    throw new BadRequestException('Each quick reply must be at most 80 characters');
  }
  return out;
}

/** Validate a WhatsApp template payload (name/language/parameters). */
export function parseTemplate(raw: unknown): MessageTemplate | null {
  if (raw === undefined || raw === null) return null;
  const v = asRecord(raw);
  const name = typeof v.name === 'string' ? v.name.trim().slice(0, 200) : '';
  const language = typeof v.language === 'string' ? v.language.trim().slice(0, 20) : '';
  if (!name || !language) {
    throw new BadRequestException('template needs name and language');
  }
  let parameters: string[] | undefined;
  if (v.parameters !== undefined) {
    if (!Array.isArray(v.parameters) || v.parameters.length > 20) {
      throw new BadRequestException('template.parameters must be at most 20 strings');
    }
    parameters = v.parameters.map((param) => String(param ?? '').slice(0, 500));
  }
  return { name, language, ...(parameters ? { parameters } : {}) };
}

/**
 * Stamp availability onto a wire attachment: when the attachment
 * references a Media row that no longer exists, mark it expired so
 * clients render the placeholder instead of a broken link. Attachments
 * without a mediaId (legacy / provider URLs) are left untouched.
 */
export function withAttachmentStatus(
  attachment: InboxAttachment | null | undefined,
  existingMediaIds: ReadonlySet<string>,
): InboxAttachment | null {
  if (!attachment) return null;
  if (attachment.status === 'blocked') return attachment;
  if (attachment.mediaId && !existingMediaIds.has(attachment.mediaId)) {
    return { ...attachment, status: 'expired' };
  }
  return attachment;
}

export function parseCatalog(raw: unknown): { products: CatalogProductItem[] } | null {
  const v = asRecord(raw);
  const list = Array.isArray(v.products) ? v.products : [];
  if (!list.length) return null;
  if (list.length > 20) throw new BadRequestException('At most 20 products per catalog');
  const products: CatalogProductItem[] = [];
  for (const item of list) {
    const p = asRecord(item);
    if (typeof p.productId !== 'string' || !p.productId.trim()) {
      throw new BadRequestException('catalog products need productId');
    }
    const price = Number(p.price);
    if (!Number.isFinite(price) || price < 0) {
      throw new BadRequestException('catalog product price is invalid');
    }
    products.push({
      productId: p.productId.trim().slice(0, 100),
      variantId:
        typeof p.variantId === 'string' ? p.variantId.slice(0, 100) : null,
      variantName:
        typeof p.variantName === 'string' ? p.variantName.slice(0, 160) : null,
      name: typeof p.name === 'string' ? p.name.trim().slice(0, 200) : 'Product',
      price,
      imageUrl: cleanUrl(p.imageUrl),
      url: cleanUrl(p.url),
      variants: Array.isArray(p.variants)
        ? (p.variants as unknown[])
            .map((v) => asRecord(v))
            .filter((v) => typeof v.variantId === 'string' && Number.isFinite(Number(v.price)))
            .slice(0, 20)
            .map((v) => ({
              variantId: String(v.variantId).slice(0, 100),
              variantName: typeof v.variantName === 'string' ? v.variantName.slice(0, 160) : '',
              price: Number(v.price),
            }))
        : null,
    });
  }
  return { products };
}

/**
 * Resolve a reply target: same tenant + same conversation, and never an
 * internal note quoted into a public message (visitors must never see
 * notes). Returns the FK + snapshot to store atomically at create time.
 */
export async function resolveQuote(
  database: Pick<DatabaseService, 'withTenant'>,
  opts: {
    tenantId: string;
    conversationId: string;
    replyToMessageId?: string | null;
    /** True when the quoting message itself is public (OUTBOUND/INBOUND). */
    publicMessage: boolean;
    senderLabel?: string | null;
  },
): Promise<Pick<MessageContent, 'replyToMessageId' | 'quotedBody' | 'quotedDirection' | 'quotedSenderLabel'>> {
  const id = opts.replyToMessageId?.trim();
  if (!id) return {};
  if (id.length > 100) throw new BadRequestException('replyToMessageId is invalid');
  return database.withTenant(
    opts.tenantId,
    async (tx) => {
      const targets = await tx.query(
        'SELECT m.id, m.body, m.direction, m."senderUserId", ' +
          `(m."deletedAt" AT TIME ZONE 'UTC') AS "deletedAt" ` +
          'FROM "InboxMessage" m WHERE m.tenant_id = $1 ' +
          'AND m."conversationId" = $2 AND m.id = $3 LIMIT 1',
        [opts.tenantId, opts.conversationId, id],
      );
      const target = targets[0] as
        | {
            id: string;
            body: string;
            direction: string;
            senderUserId: string | null;
            deletedAt: unknown;
          }
        | undefined;
      if (!target) throw new BadRequestException('Quoted message not found');
      if (target.deletedAt) throw new BadRequestException('Deleted messages cannot be quoted');
      if (opts.publicMessage && target.direction === 'INTERNAL_NOTE') {
        throw new BadRequestException('Internal notes cannot be quoted in a reply');
      }
      // The quoted author must be a real name, not the generic 'Store':
      // staff replies quote their colleague by name, customer messages by
      // the customer's name. This is what the thread's quote header shows.
      let quotedSenderLabel = opts.senderLabel ?? null;
      if (!quotedSenderLabel) {
        if (target.direction === 'INBOUND') {
          const conversations = await tx.query(
            'SELECT c."customerName" FROM "InboxConversation" c ' +
              'WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1',
            [opts.tenantId, opts.conversationId],
          );
          quotedSenderLabel =
            (conversations[0]?.customerName as string | null | undefined) ??
            'Customer';
        } else if (target.senderUserId) {
          const authors = await tx.query(
            'SELECT u."firstName", u."lastName" FROM "User" u ' +
              'WHERE u.tenant_id = $1 AND u.id = $2 LIMIT 1',
            [opts.tenantId, target.senderUserId],
          );
          const author = authors[0];
          quotedSenderLabel = author
            ? `${author.firstName as string} ${author.lastName as string}`.trim() || 'Staff'
            : 'Staff';
        } else {
          quotedSenderLabel = 'Store';
        }
      }
      return {
        replyToMessageId: target.id,
        quotedBody: target.body.slice(0, 2000),
        quotedDirection: target.direction,
        quotedSenderLabel,
      };
    },
    { accessMode: 'read-only', operationClass: 'read' },
  );
}

/** Merge rich content into the metadata JSON stored on the message row. */
export function contentMetadata(input: {
  clientMessageId?: string | null;
  attachment?: InboxAttachment | null;
  catalog?: { products: CatalogProductItem[] } | null;
  catalogOrder?: CatalogOrderInfo | null;
  quickReplies?: string[] | null;
  template?: MessageTemplate | null;
  autoReplyRuleId?: string | null;
}): Record<string, unknown> | undefined {
  const metadata: Record<string, unknown> = {};
  if (input.clientMessageId) metadata.clientMessageId = input.clientMessageId;
  if (input.attachment) metadata.attachment = input.attachment;
  if (input.catalog) metadata.catalog = input.catalog;
  if (input.catalogOrder) metadata.catalogOrder = input.catalogOrder;
  if (input.quickReplies?.length) metadata.quickReplies = input.quickReplies;
  if (input.template) metadata.template = input.template;
  if (input.autoReplyRuleId) metadata.autoReplyRuleId = input.autoReplyRuleId;
  return Object.keys(metadata).length ? metadata : undefined;
}

/** Short human preview for a rich message (list rows, notifications). */
export function richPreview(input: {
  body?: string;
  attachment?: InboxAttachment | null;
  catalog?: { products: CatalogProductItem[] } | null;
  template?: MessageTemplate | null;
}): string {
  // Provider placeholder bodies ('[image]', '[video]', …) are not
  // words — the attachment kind label below is the preview
  // (Boss 2026-12-16: list showed raw '[image]').
  const body = input.body?.trim() ?? '';
  if (body && !/^\[(image|video|audio|voice|file|sticker)\]$/i.test(body)) {
    return body.slice(0, 200);
  }
  if (input.template) return `Template · ${input.template.name}`.slice(0, 200);
  if (input.attachment) {
    const a = input.attachment;
    return a.kind === 'image'
      ? 'Photo'
      : a.kind === 'video'
        ? 'Video'
        : a.kind === 'voice'
          ? 'Voice message'
          : a.kind === 'file'
            ? `Document${a.name ? ` · ${a.name}` : ''}`.slice(0, 200)
            : a.kind === 'sticker'
              ? 'Sticker'
              : a.kind === 'location'
                ? `Location${a.name ? ` · ${a.name}` : ''}`.slice(0, 200)
                : `Contact${a.contact?.name ? ` · ${a.contact.name}` : ''}`.slice(0, 200);
  }
  if (input.catalog) return `Catalog · ${input.catalog.products.length} products`;
  return '';
}
