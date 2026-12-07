import { BadRequestException } from '@nestjs/common';
import {
  CHAT_UNSUPPORTED_TYPE_MESSAGE,
  CHAT_VIDEO_MAX_SECONDS,
  CHAT_VIDEO_TOO_LARGE_MESSAGE,
  CHAT_VIDEO_TOO_LONG_MESSAGE,
  CHAT_VOICE_MAX_SECONDS,
  CHAT_VOICE_TOO_LARGE_MESSAGE,
  CHAT_VOICE_TOO_LONG_MESSAGE,
  chatMediaMaxBytes,
  isAllowedChatMime,
} from './chat-media';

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

export interface InboxAttachment {
  kind: 'image' | 'video' | 'voice';
  url: string;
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
  if (v.kind !== 'image' && v.kind !== 'video' && v.kind !== 'voice') {
    throw new BadRequestException('attachment.kind must be image, video or voice');
  }
  const url = cleanUrl(v.url);
  if (!url) throw new BadRequestException('attachment.url is required');
  const mimeType =
    typeof v.mimeType === 'string' ? v.mimeType.slice(0, 120) : null;
  if (mimeType && !isAllowedChatMime(v.kind, mimeType)) {
    throw new BadRequestException(CHAT_UNSUPPORTED_TYPE_MESSAGE);
  }
  const sizeBytes =
    typeof v.sizeBytes === 'number' && v.sizeBytes > 0
      ? Math.floor(v.sizeBytes)
      : null;
  if (sizeBytes !== null && sizeBytes > chatMediaMaxBytes(v.kind)) {
    throw new BadRequestException(
      v.kind === 'video'
        ? CHAT_VIDEO_TOO_LARGE_MESSAGE
        : v.kind === 'voice'
          ? CHAT_VOICE_TOO_LARGE_MESSAGE
          : 'Photo is too large for live chat (max 5 MB)',
    );
  }
  const maxSeconds =
    v.kind === 'video'
      ? CHAT_VIDEO_MAX_SECONDS
      : v.kind === 'voice'
        ? CHAT_VOICE_MAX_SECONDS
        : null;
  const durationSeconds =
    typeof v.durationSeconds === 'number' && v.durationSeconds > 0
      ? Math.floor(v.durationSeconds)
      : null;
  if (durationSeconds !== null && maxSeconds !== null && durationSeconds > maxSeconds) {
    throw new BadRequestException(
      v.kind === 'video' ? CHAT_VIDEO_TOO_LONG_MESSAGE : CHAT_VOICE_TOO_LONG_MESSAGE,
    );
  }
  const status =
    v.status === 'expired' || v.status === 'blocked' || v.status === 'ok'
      ? (v.status as 'ok' | 'expired' | 'blocked')
      : null;
  return {
    kind: v.kind,
    url,
    mimeType,
    sizeBytes,
    durationSeconds,
    name: typeof v.name === 'string' ? v.name.slice(0, 160) : null,
    mediaId:
      typeof v.mediaId === 'string' && v.mediaId.trim()
        ? v.mediaId.trim().slice(0, 100)
        : null,
    status,
  };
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
  prisma: {
    inboxMessage: {
      findFirst: (args: unknown) => Promise<{
        id: string;
        body: string;
        direction: string;
        senderUserId?: string | null;
      } | null>;
    };
    userProfile?: {
      findFirst: (args: unknown) => Promise<{
        firstName: string;
        lastName: string;
      } | null>;
    };
    inboxConversation?: {
      findFirst: (args: unknown) => Promise<{ customerName?: string | null } | null>;
    };
  },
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
  const target = await prisma.inboxMessage.findFirst({
    where: { tenantId: opts.tenantId, conversationId: opts.conversationId, id } as never,
  });
  if (!target) throw new BadRequestException('Quoted message not found');
  if (opts.publicMessage && target.direction === 'INTERNAL_NOTE') {
    throw new BadRequestException('Internal notes cannot be quoted in a reply');
  }
  // The quoted author must be a real name, not the generic 'Store':
  // staff replies quote their colleague by name, customer messages by
  // the customer's name. This is what the thread's quote header shows.
  let quotedSenderLabel = opts.senderLabel ?? null;
  if (!quotedSenderLabel) {
    if (target.direction === 'INBOUND') {
      const conversation = await prisma.inboxConversation?.findFirst({
        where: { tenantId: opts.tenantId, id: opts.conversationId },
        select: { customerName: true },
      } as never);
      quotedSenderLabel = conversation?.customerName ?? 'Customer';
    } else if (target.senderUserId) {
      const author = await prisma.userProfile?.findFirst({
        where: { tenantId: opts.tenantId, id: target.senderUserId },
        select: { firstName: true, lastName: true },
      } as never);
      quotedSenderLabel = author
        ? `${author.firstName} ${author.lastName}`.trim() || 'Staff'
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
}

/** Merge rich content into the metadata JSON stored on the message row. */
export function contentMetadata(input: {
  clientMessageId?: string | null;
  attachment?: InboxAttachment | null;
  catalog?: { products: CatalogProductItem[] } | null;
  catalogOrder?: CatalogOrderInfo | null;
}): Record<string, unknown> | undefined {
  const metadata: Record<string, unknown> = {};
  if (input.clientMessageId) metadata.clientMessageId = input.clientMessageId;
  if (input.attachment) metadata.attachment = input.attachment;
  if (input.catalog) metadata.catalog = input.catalog;
  if (input.catalogOrder) metadata.catalogOrder = input.catalogOrder;
  return Object.keys(metadata).length ? metadata : undefined;
}

/** Short human preview for a rich message (list rows, notifications). */
export function richPreview(input: {
  body?: string;
  attachment?: InboxAttachment | null;
  catalog?: { products: CatalogProductItem[] } | null;
}): string {
  if (input.body?.trim()) return input.body.trim().slice(0, 200);
  if (input.attachment) {
    return input.attachment.kind === 'image'
      ? 'Photo'
      : input.attachment.kind === 'video'
        ? 'Video'
        : 'Voice message';
  }
  if (input.catalog) return `Catalog · ${input.catalog.products.length} products`;
  return '';
}
