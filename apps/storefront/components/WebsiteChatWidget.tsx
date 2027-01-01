"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { CornerUpLeft, ImagePlus, MessageCircle, Mic, Pencil, Send, SmilePlus, Trash2, X } from "lucide-react";
import { useStorefrontConfig } from "@/context/StorefrontConfigContext";
import { usePathname } from "next/navigation";
import { isWebsiteLiveChatSettingOn } from "@/lib/api/storefront-config";
import { foldBanglaDigits } from "@/lib/phone-utils";

/**
 * Website live chat (Unified Inbox). Renders nothing unless the public
 * status endpoint says chat is enabled (Unified Inbox + Storefront
 * feature + website channel on) AND the tenant's contact-widget
 * setting is not off (default ON). Calls are same-origin `/api/...`,
 * matching the storefront API pattern. The visitor token + conversation
 * id persist in localStorage so a returning visitor keeps their thread
 * and skips the conversational start. New visitors are greeted in
 * chat bubbles and asked only for a phone number in the composer;
 * name is an optional next message step with Skip — never a form.
 * Sits bottom-right (Boss preference). While it renders it publishes
 * --ecomate-live-chat-offset so the FloatingWidgets contact button
 * stacks above it instead of overlapping; when chat is disabled the
 * contact button keeps its original bottom-right spot.
 */

const CONVERSATION_KEY = "ecomate.websiteChat.conversationId";
const TOKEN_KEY = "ecomate.websiteChat.visitorToken";

interface ChatQuote {
  messageId: string;
  body: string;
  direction: string;
  senderLabel: string;
}

interface ChatAttachment {
  kind: string;
  url: string;
  mimeType?: string | null;
  durationSeconds?: number | null;
  name?: string | null;
  mediaId?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  address?: string | null;
  label?: string | null;
  contactName?: string | null;
  contactPhone?: string | null;
  contactEmail?: string | null;
  /** 'expired' (file deleted) / 'blocked' (removed by the store):
   * render the placeholder, never the raw URL. Absent = available. */
  status?: 'ok' | 'expired' | 'blocked' | null;
}

interface CatalogItem {
  productId: string;
  variantId?: string | null;
  variantName?: string | null;
  name: string;
  price: number;
  imageUrl?: string | null;
  url?: string | null;
  variants?: Array<{ variantId: string; variantName: string; price: number }> | null;
}

interface ChatReaction {
  emoji: string;
  actorType?: string | null;
  actorKey?: string | null;
  actorUserId?: string | null;
}

/** Same fixed picker the admin thread uses. */
const REACTION_EMOJIS = ["❤️", "👍", "😂", "😮", "😢", "🙏"];

interface ChatMessage {
  id: string;
  body: string;
  /** true = sent by this visitor, false = store reply. */
  mine: boolean;
  createdAt?: string;
  clientMessageId?: string;
  pending?: boolean;
  failed?: boolean;
  status?: string;
  quoted?: ChatQuote | null;
  attachment?: ChatAttachment | null;
  catalog?: { products: CatalogItem[] } | null;
  catalogOrder?: { orderId: string; displayId?: string | null; total: number } | null;
  reactions?: ChatReaction[];
  editedAt?: string | null;
  deletedAt?: string | null;
  quickReplies?: string[] | null;
}

type Raw = Record<string, unknown>;
type StartStep = "phone" | "name" | "chat";
interface IntroMessage { id: string; body: string; mine: boolean }

/** Same BD-mobile rule the backend enforces; returns +880 form. */
function normalizeBdPhone(input: string): string | null {
  const cleaned = foldBanglaDigits(input).replace(/[^\d+]/g, "");
  let digits = "";
  if (cleaned.startsWith("+8801") && cleaned.length === 14) digits = cleaned.slice(1);
  else if (cleaned.startsWith("8801") && cleaned.length === 13) digits = cleaned;
  else if (cleaned.startsWith("01") && cleaned.length === 11) digits = "880" + cleaned.slice(1);
  else if (/^1[3-9]\d{8}$/.test(cleaned)) digits = "880" + cleaned;
  const normalized = digits ? `+${digits}` : "";
  return /^\+8801[3-9]\d{8}$/.test(normalized) ? normalized : null;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Client mirror of the server chat-media guardrails (chat-media.ts).
 * Instant feedback only — the server re-validates everything.
 * Photos ≤ 5 MB, voice ≤ 5 MB / 2 min, video ≤ 10 MB / 60 s.
 */
const CHAT_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const CHAT_VIDEO_MAX_BYTES = 10 * 1024 * 1024;
const CHAT_VOICE_MAX_BYTES = 5 * 1024 * 1024;
const CHAT_VIDEO_MAX_SECONDS = 60;
const CHAT_VOICE_MAX_SECONDS = 120;
const CHAT_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);
const CHAT_VIDEO_TYPES = new Set(['video/mp4', 'video/webm', 'video/quicktime']);
const CHAT_VOICE_TYPES = new Set(['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/wav', 'audio/x-m4a']);
const CHAT_FILE_ACCEPT =
  'image/jpeg,image/png,image/webp,image/gif,image/avif,video/mp4,video/webm,video/quicktime,audio/webm,audio/ogg,audio/mp4,audio/mpeg,audio/wav,audio/x-m4a';

function chatFileError(file: File, durationSeconds?: number | null): string | null {
  const type = file.type.split(';')[0].trim().toLowerCase();
  if (CHAT_IMAGE_TYPES.has(type)) {
    if (file.size > CHAT_IMAGE_MAX_BYTES) return 'That photo is too large for live chat (max 5 MB). Please send a smaller photo.';
    return null;
  }
  if (CHAT_VIDEO_TYPES.has(type)) {
    if (file.size > CHAT_VIDEO_MAX_BYTES || (durationSeconds != null && durationSeconds > CHAT_VIDEO_MAX_SECONDS)) {
      return 'Videos in live chat must be under 10 MB and 60 seconds. Please send a shorter clip, or message us on Messenger or WhatsApp instead.';
    }
    return null;
  }
  if (CHAT_VOICE_TYPES.has(type)) {
    if (file.size > CHAT_VOICE_MAX_BYTES) return 'That voice message is too large for live chat (max 5 MB). Please record a shorter message (up to 2 minutes).';
    if (durationSeconds != null && durationSeconds > CHAT_VOICE_MAX_SECONDS) return 'Voice messages in live chat must be 2 minutes or shorter. Please record a shorter message.';
    return null;
  }
  return 'Only photos (JPG, PNG, WebP, GIF, AVIF), short videos (MP4, WebM, up to 10 MB / 60 seconds) and voice messages are allowed in live chat.';
}

/** Clean placeholder for expired/deleted/blocked media — never a broken link. */
function MediaUnavailable({ kind, blocked }: { kind: string; blocked: boolean }) {
  const label = kind === 'voice' ? 'voice message' : kind === 'video' ? 'video' : 'photo';
  return (
    <span className="mb-1 block rounded-lg bg-gray-50 px-2.5 py-2 text-xs text-gray-500">
      {blocked ? `This ${label} was removed by the store.` : `This ${label} is no longer available.`}
    </span>
  );
}

function WidgetAttachment({ attachment }: { attachment: ChatAttachment }) {
  const [failed, setFailed] = useState(false);
  if (attachment.status === 'expired' || attachment.status === 'blocked' || failed) {
    return <MediaUnavailable kind={attachment.kind} blocked={attachment.status === 'blocked'} />;
  }
  if (attachment.kind === 'location') {
    const hasCoords = attachment.latitude != null && attachment.longitude != null;
    const label = attachment.label || attachment.name || attachment.address || (hasCoords ? `${attachment.latitude}, ${attachment.longitude}` : 'Location');
    return hasCoords ? (
      <a href={`https://maps.google.com/?q=${attachment.latitude},${attachment.longitude}`} target="_blank" rel="noreferrer" className="mb-1 block rounded-lg bg-black/5 px-2.5 py-2 text-xs underline">
        Location: {label}{attachment.address && attachment.address !== label ? ` · ${attachment.address}` : ''}
      </a>
    ) : (
      <span className="mb-1 block rounded-lg bg-black/5 px-2.5 py-2 text-xs">Location: {label}</span>
    );
  }
  if (attachment.kind === 'contact') {
    return (
      <span className="mb-1 block rounded-lg bg-black/5 px-2.5 py-2 text-xs">
        <span className="block font-semibold">{attachment.contactName || attachment.name || 'Contact'}</span>
        {attachment.contactPhone && <span className="block">{attachment.contactPhone}</span>}
        {attachment.contactEmail && <span className="block">{attachment.contactEmail}</span>}
      </span>
    );
  }
  if ((attachment.kind === 'file' || attachment.kind === 'document') && attachment.url) {
    return (
      <a href={attachment.url} target="_blank" rel="noreferrer" className="mb-1 block rounded-lg bg-black/5 px-2.5 py-2 text-xs underline">
        {attachment.name || 'Download file'}
      </a>
    );
  }
  if (attachment.kind === 'image' || attachment.kind === 'sticker') {
    return (
      <a href={attachment.url} target="_blank" rel="noreferrer" className="mb-1 block">
        <img src={attachment.url} alt={attachment.name ?? 'Photo'} width={640} height={480} className="max-h-48 max-w-full rounded-lg object-cover" loading="lazy" onError={() => setFailed(true)} />
      </a>
    );
  }
  if (attachment.kind === 'video') {
    return (
      <video src={attachment.url} controls preload="metadata" className="mb-1 max-h-48 max-w-full rounded-lg" onError={() => setFailed(true)} />
    );
  }
  return (
    <audio src={attachment.url} controls preload="metadata" className="mb-1 h-9 w-56 max-w-full" onError={() => setFailed(true)} />
  );
}

function asRecord(value: unknown): Raw {
  return value && typeof value === "object" ? (value as Raw) : {};
}

function normalizeReactions(raw: unknown): ChatReaction[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      const r = asRecord(item);
      return {
        emoji: String(r.emoji ?? ""),
        actorType: typeof r.actorType === "string" ? r.actorType : null,
        actorKey: typeof r.actorKey === "string" ? r.actorKey : null,
        actorUserId: typeof r.actorUserId === "string" ? r.actorUserId : null,
      };
    })
    .filter((r) => r.emoji);
}

function normalizeQuickReplies(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out = raw
    .map((item) =>
      typeof item === "string"
        ? item.trim()
        : String(asRecord(item).title ?? asRecord(item).label ?? asRecord(item).text ?? "").trim(),
    )
    .filter(Boolean)
    .slice(0, 13);
  return out.length ? out : null;
}

function normalizeMessage(input: unknown): ChatMessage | null {
  const raw = asRecord(input);
  const metadata = asRecord(raw.metadata);
  const direction = String(raw.direction ?? raw.kind ?? raw.type ?? "").toUpperCase();
  if (direction === "INTERNAL_NOTE" || direction === "NOTE" || raw.isNote === true) {
    return null; // internal notes are never shown to visitors
  }
  const deletedAt =
    typeof raw.deletedAt === "string" ? raw.deletedAt : typeof metadata.deletedAt === "string" ? metadata.deletedAt : null;
  const editedAt =
    typeof raw.editedAt === "string" ? raw.editedAt : typeof metadata.editedAt === "string" ? metadata.editedAt : null;
  const body = deletedAt ? "" : typeof raw.body === "string" ? raw.body : typeof raw.text === "string" ? raw.text : "";
  const attachment = asRecord(raw.attachment ?? metadata.attachment);
  const catalog = asRecord(raw.catalog ?? metadata.catalog);
  const catalogOrder = asRecord(raw.catalogOrder ?? metadata.catalogOrder);
  // Legacy WhatsApp rows used kind "contacts"; normalise to "contact".
  const attachmentKind = attachment.kind === "contacts" ? "contact" : attachment.kind;
  const hasAttachment = Boolean(
    attachment.url || attachmentKind === "location" || attachmentKind === "contact",
  );
  // Media / catalog messages may carry no text body — keep them.
  // Deleted tombstones keep their place in the thread too.
  if (!body && !hasAttachment && !Array.isArray(catalog.products) && !catalogOrder.orderId && !deletedAt) return null;
  const quoted = asRecord(raw.quoted);
  const location = asRecord(attachment.location);
  const contact = asRecord(attachment.contact);
  const waContact = asRecord(Array.isArray(attachment.contacts) ? attachment.contacts[0] : null);
  const waName = asRecord(waContact.name);
  const waPhone = asRecord(Array.isArray(waContact.phones) ? waContact.phones[0] : null);
  const waEmail = asRecord(Array.isArray(waContact.emails) ? waContact.emails[0] : null);
  return {
    id: String(raw.id ?? raw.messageId ?? `${body}-${String(raw.createdAt ?? "")}`),
    body,
    mine: direction === "INBOUND" || direction === "INCOMING" || direction === "VISITOR" || direction === "CUSTOMER",
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : undefined,
    clientMessageId:
      typeof raw.clientMessageId === "string"
        ? raw.clientMessageId
        : typeof metadata.clientMessageId === "string"
          ? String(metadata.clientMessageId)
          : undefined,
    status: typeof raw.status === "string" ? raw.status : undefined,
    reactions: normalizeReactions(raw.reactions ?? metadata.reactions),
    editedAt,
    deletedAt,
    quickReplies: normalizeQuickReplies(raw.quickReplies ?? metadata.quickReplies),
    quoted:
      !deletedAt && (quoted.body || raw.replyToMessageId)
        ? {
            messageId: String(raw.replyToMessageId ?? quoted.messageId ?? ""),
            body: String(quoted.body ?? ""),
            direction: String(quoted.direction ?? ""),
            senderLabel: String(quoted.senderLabel ?? ""),
          }
        : null,
    attachment:
      !deletedAt && hasAttachment
        ? {
            kind: String(attachmentKind ?? ""),
            url: typeof attachment.url === "string" ? attachment.url : "",
            mimeType: typeof attachment.mimeType === "string" ? attachment.mimeType : null,
            durationSeconds: typeof attachment.durationSeconds === "number" ? attachment.durationSeconds : null,
            name: typeof attachment.name === "string" ? attachment.name : null,
            mediaId: typeof attachment.mediaId === "string" ? attachment.mediaId : null,
            latitude: typeof attachment.latitude === "number" ? attachment.latitude : typeof location.latitude === "number" ? location.latitude : null,
            longitude: typeof attachment.longitude === "number" ? attachment.longitude : typeof location.longitude === "number" ? location.longitude : null,
            address: typeof attachment.address === "string" ? attachment.address : typeof location.address === "string" ? location.address : null,
            label: typeof attachment.label === "string" ? attachment.label : typeof location.name === "string" ? location.name : null,
            contactName: typeof attachment.contactName === "string" ? attachment.contactName : typeof contact.name === "string" && contact.name ? contact.name : typeof waName.formatted_name === "string" ? waName.formatted_name : null,
            contactPhone: typeof attachment.contactPhone === "string" ? attachment.contactPhone : typeof contact.phone === "string" && contact.phone ? contact.phone : typeof waPhone.phone === "string" ? waPhone.phone : typeof waPhone.wa_id === "string" ? waPhone.wa_id : null,
            contactEmail: typeof attachment.contactEmail === "string" ? attachment.contactEmail : typeof contact.email === "string" && contact.email ? contact.email : typeof waEmail.email === "string" ? waEmail.email : null,
            status:
              attachment.status === "expired" || attachment.status === "blocked" || attachment.status === "ok"
                ? attachment.status
                : null,
          }
        : null,
    catalog: !deletedAt && Array.isArray(catalog.products)
      ? {
          products: (catalog.products as unknown[]).map((p) => {
            const item = asRecord(p);
            return {
              productId: String(item.productId ?? ""),
              variantId: typeof item.variantId === "string" ? item.variantId : null,
              variantName: typeof item.variantName === "string" ? item.variantName : null,
              name: String(item.name ?? "Product"),
              price: Number(item.price ?? 0) || 0,
              imageUrl: typeof item.imageUrl === "string" ? item.imageUrl : null,
              url: typeof item.url === "string" ? item.url : null,
              variants: Array.isArray(item.variants)
                ? (item.variants as unknown[]).map((v) => {
                    const variant = asRecord(v);
                    return {
                      variantId: String(variant.variantId ?? ""),
                      variantName: String(variant.variantName ?? ""),
                      price: Number(variant.price ?? 0) || 0,
                    };
                  })
                : null,
            };
          }),
        }
      : null,
    catalogOrder: !deletedAt && catalogOrder.orderId
      ? {
          orderId: String(catalogOrder.orderId),
          displayId: typeof catalogOrder.displayId === "string" ? catalogOrder.displayId : null,
          total: Number(catalogOrder.total ?? 0) || 0,
        }
      : null,
  };
}

/** Staff read watermark: ISO time, "<ISO>|<messageId>", or a bare id. */
interface ReadWatermark { at?: string; id?: string }

function parseWatermark(raw: unknown): ReadWatermark | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const value = raw.trim();
  const [head, tail] = value.split("|");
  if (!Number.isNaN(Date.parse(head))) return { at: head, id: tail || undefined };
  return { id: value };
}

function messageSeen(message: ChatMessage, watermark: ReadWatermark | null): boolean {
  if (message.status === "READ" || message.status === "SEEN") return true;
  if (!watermark) return false;
  if (watermark.id && message.id === watermark.id) return true;
  if (watermark.at && message.createdAt) {
    if (message.createdAt < watermark.at) return true;
    if (message.createdAt === watermark.at && (!watermark.id || message.id <= watermark.id)) return true;
  }
  return false;
}

function formatTime(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function formatFullTime(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
}

function isOwnReaction(reaction: ChatReaction): boolean {
  return (
    reaction.actorKey === "customer:visitor" ||
    String(reaction.actorType ?? "").toUpperCase() === "CUSTOMER" ||
    String(reaction.actorType ?? "").toUpperCase() === "VISITOR"
  );
}

/** Best-effort video duration probe; server re-validates either way. */
function probeVideoDuration(file: File): Promise<number | null> {
  return new Promise((resolve) => {
    try {
      const url = URL.createObjectURL(file);
      const video = document.createElement("video");
      video.preload = "metadata";
      video.onloadedmetadata = () => {
        URL.revokeObjectURL(url);
        resolve(Number.isFinite(video.duration) ? video.duration : null);
      };
      video.onerror = () => {
        URL.revokeObjectURL(url);
        resolve(null);
      };
      video.src = url;
    } catch {
      resolve(null);
    }
  });
}

async function fetchJson(path: string, init?: RequestInit): Promise<{ ok: boolean; status: number; data: Raw }> {
  const res = await fetch(path, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  let data: Raw = {};
  try {
    data = asRecord(await res.json());
  } catch {
    data = {};
  }
  return { ok: res.ok, status: res.status, data };
}

function mergeMessages(current: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const byId = new Map<string, ChatMessage>();
  const clientIds = new Set<string>();
  for (const message of incoming) {
    byId.set(message.id, message);
    if (message.clientMessageId) clientIds.add(message.clientMessageId);
  }
  for (const message of current) {
    if (message.clientMessageId && clientIds.has(message.clientMessageId)) continue;
    if (!byId.has(message.id)) byId.set(message.id, message);
  }
  return [...byId.values()].sort((a, b) =>
    String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")),
  );
}

function money(value: number): string {
  return `৳${Number(value || 0).toLocaleString()}`;
}

function WidgetCatalogCard({
  item,
  messageId,
  ordering,
  ordered,
  onOrder,
}: {
  item: CatalogItem;
  messageId: string;
  ordering: boolean;
  ordered: boolean;
  onOrder: (input: { messageId: string; productId: string; variantId?: string | null; quantity: number }) => void;
}) {
  const variants = item.variants ?? [];
  const [variantId, setVariantId] = useState<string | null>(
    item.variantId ?? variants[0]?.variantId ?? null,
  );
  const [quantity, setQuantity] = useState(1);
  const selected = variants.find((v) => v.variantId === variantId) ?? variants[0];
  const price = selected?.price ?? item.price;
  return (
    <span className="flex w-52 shrink-0 flex-col overflow-hidden rounded-lg border border-gray-200 bg-white text-gray-900">
      {item.imageUrl ? (
        <img src={item.imageUrl} alt="" width={320} height={96} className="h-24 w-full object-cover" loading="lazy" />
      ) : null}
      <span className="flex flex-col gap-1 p-2">
        <span className="line-clamp-2 text-xs leading-snug font-medium">{item.name}</span>
        <span className="text-xs font-semibold">{money(price)}</span>
        {variants.length > 1 && (
          <select
            aria-label={`Variant for ${item.name}`}
            className="h-7 w-full rounded-md border border-gray-300 px-1.5 text-xs outline-none"
            value={variantId ?? ""}
            onChange={(e) => setVariantId(e.target.value || null)}
          >
            {variants.map((v) => (
              <option key={v.variantId} value={v.variantId}>
                {v.variantName || "Default"} · {money(v.price)}
              </option>
            ))}
          </select>
        )}
        {ordered ? (
          <span className="text-[11px] font-medium text-gray-500">Ordered</span>
        ) : (
          <span className="flex items-center gap-1.5">
            <span className="flex items-center rounded-md border border-gray-300">
              <button
                type="button"
                aria-label="Decrease quantity"
                className="px-2 py-1 text-xs"
                onClick={() => setQuantity((q) => Math.max(1, q - 1))}
              >
                −
              </button>
              <span className="min-w-6 text-center text-xs font-medium">{quantity}</span>
              <button
                type="button"
                aria-label="Increase quantity"
                className="px-2 py-1 text-xs"
                onClick={() => setQuantity((q) => Math.min(99, q + 1))}
              >
                +
              </button>
            </span>
            <button
              type="button"
              disabled={ordering}
              onClick={() => onOrder({ messageId, productId: item.productId, variantId, quantity })}
              className="h-7 flex-1 rounded-md bg-brand-blue px-2 text-xs font-medium text-white disabled:opacity-40"
            >
              {ordering ? "Ordering…" : `Order · ${money(price * quantity)}`}
            </button>
          </span>
        )}
        {item.url && (
          <a href={item.url} target="_blank" rel="noreferrer" className="text-[11px] font-medium text-brand-blue hover:underline">
            View product
          </a>
        )}
      </span>
    </span>
  );
}

export default function WebsiteChatWidget() {
  const { config } = useStorefrontConfig();
  // Per-landing toggle: the landing page server-renders this dataset
  // flag when its contact widget is off (all templates + custom code).
  const pathname = usePathname();
  const [landingWidgetOff, setLandingWidgetOff] = useState(
    () =>
      typeof document !== "undefined" &&
      document.documentElement.dataset.ecomateLandingContactWidget === "off",
  );
  // Root-layout widget mounts once: re-read the per-landing flag
  // on client-side navigation / dataset change, or an OFF
  // landing reached soft still shows "Open live chat".
  useEffect(() => {
    const root = document.documentElement;
    const sync = () =>
      setLandingWidgetOff(root.dataset.ecomateLandingContactWidget === "off");
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, {
      attributes: true,
      attributeFilter: ["data-ecomate-landing-contact-widget"],
    });
    return () => observer.disconnect();
  }, [pathname]);
  const settingOn = isWebsiteLiveChatSettingOn(config) && !landingWidgetOff;
  const [enabled, setEnabled] = useState(false);
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [step, setStep] = useState<StartStep>("phone");
  const [introMessages, setIntroMessages] = useState<IntroMessage[]>([]);
  const [introTyping, setIntroTyping] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [hasConversation, setHasConversation] = useState(false);
  const [connected, setConnected] = useState(false);
  const [storeTyping, setStoreTyping] = useState(false);
  const [storeOnline, setStoreOnline] = useState(false);
  const [adminReadThrough, setAdminReadThrough] = useState<ReadWatermark | null>(null);
  const [activeMessageId, setActiveMessageId] = useState<string | null>(null);
  const [reactingId, setReactingId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [swipe, setSwipe] = useState<{ id: string; dx: number } | null>(null);
  const touchStartRef = useRef<{ id: string; x: number; y: number } | null>(null);
  const [replyTarget, setReplyTarget] = useState<ChatMessage | null>(null);
  const [recording, setRecording] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [orderingId, setOrderingId] = useState<string | null>(null);
  const [orderedIds, setOrderedIds] = useState<Set<string>>(new Set());
  const [orderAddress, setOrderAddress] = useState("");
  const [addressFor, setAddressFor] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recordingStartedAtRef = useRef(0);
  const recordingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const socketRef = useRef<any>(null);
  const messagesRef = useRef<ChatMessage[]>([]);
  const lastTypingEmit = useRef(0);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  messagesRef.current = messages;

  const stored = useCallback(() => {
    try {
      return {
        conversationId: window.localStorage.getItem(CONVERSATION_KEY) || "",
        visitorToken: window.localStorage.getItem(TOKEN_KEY) || "",
      };
    } catch {
      return { conversationId: "", visitorToken: "" };
    }
  }, []);

  const clearStored = useCallback(() => {
    try {
      window.localStorage.removeItem(CONVERSATION_KEY);
      window.localStorage.removeItem(TOKEN_KEY);
    } catch {}
    setHasConversation(false);
    setStep("phone");
    setIntroMessages([]);
  }, []);

  // Availability gate: no dead widget when disabled / not configured.
  useEffect(() => {
    if (!settingOn) {
      setEnabled(false);
      return;
    }
    let cancelled = false;
    fetchJson("/api/inbox/public/website/status")
      .then(({ ok, data }) => {
        if (!cancelled) setEnabled(ok && data.enabled === true);
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, [settingOn]);

  // Live chat opens from inside the main support menu: announce
  // availability, listen for its open event, and only render our own
  // launcher when no support widget is on the page (e.g. checkout).
  const [supportPresent, setSupportPresent] = useState(false);
  useEffect(() => {
    const root = document.documentElement;
    const sync = () => setSupportPresent(root.dataset.ecomateSupport === "1");
    sync();
    const openChat = () => setOpen(true);
    window.addEventListener("ecomate:support-widget", sync);
    window.addEventListener("ecomate:open-live-chat", openChat);
    return () => {
      window.removeEventListener("ecomate:support-widget", sync);
      window.removeEventListener("ecomate:open-live-chat", openChat);
    };
  }, []);
  useEffect(() => {
    const root = document.documentElement;
    if (settingOn && enabled) root.dataset.ecomateLiveChat = "1";
    else delete root.dataset.ecomateLiveChat;
    window.dispatchEvent(new Event("ecomate:live-chat-available"));
    return () => {
      delete root.dataset.ecomateLiveChat;
      window.dispatchEvent(new Event("ecomate:live-chat-available"));
    };
  }, [settingOn, enabled]);

  const loadMessages = useCallback(
    async (cursor?: string) => {
      const { conversationId, visitorToken } = stored();
      if (!conversationId || !visitorToken) return;
      const params = new URLSearchParams({ visitorToken });
      if (cursor) params.set("cursor", cursor);
      const { ok, status, data } = await fetchJson(
        `/api/inbox/public/website/conversations/${encodeURIComponent(conversationId)}/messages?${params.toString()}`,
      );
      if (!ok) {
        if (status === 401 || status === 403 || status === 404) {
          clearStored();
          setMessages([]);
        }
        return;
      }
      const items = Array.isArray(data.items) ? data.items : [];
      // Page is newest-first; display oldest-first, merged by id.
      const page = items
        .map(normalizeMessage)
        .filter((m): m is ChatMessage => m !== null)
        .reverse();
      setNextCursor(typeof data.nextCursor === "string" ? data.nextCursor : null);
      const conversation = asRecord(data.conversation);
      const staffWatermark = parseWatermark(
        data.staffReadThroughAt ?? data.adminReadThroughAt ?? data.readThrough ??
          conversation.staffReadThroughAt ?? conversation.adminReadThroughAt,
      );
      if (staffWatermark) {
        setAdminReadThrough((current) =>
          !current?.at || (staffWatermark.at && staffWatermark.at > current.at)
            ? staffWatermark
            : current,
        );
      }
      setMessages((current) => mergeMessages(current, page));
    },
    [stored, clearStored],
  );

  // Load once when opened; realtime arrives over Socket.IO (below),
  // never polling. Reconnect resumes from the durable message cursor.
  useEffect(() => {
    if (!open || !enabled) return;
    const { conversationId, visitorToken } = stored();
    const returning = Boolean(conversationId && visitorToken);
    setHasConversation(returning);
    if (returning) setStep("chat");
    loadMessages().catch((err) => { console.error('Request failed:', err); });
  }, [open, enabled, stored, loadMessages]);

  useEffect(() => {
    if (!open || !enabled || !hasConversation) return;
    const { conversationId, visitorToken } = stored();
    if (!conversationId || !visitorToken) return;
    let cancelled = false;
    let socket: any = null;
    const seenEvents = new Set<string>();

    import("socket.io-client")
      .then(({ io }) => {
        if (cancelled) return;
        socket = io("/inbox", {
          path: "/api/socket.io",
          transports: ["websocket"], // WebSocket only (Round 2 Step 3; Go gateway serves WS only)
          withCredentials: true,
          reconnectionDelay: 500,
          reconnectionDelayMax: 5000,
          randomizationFactor: 0.5,
          timeout: 10000,
          auth: (callback: (data: Record<string, unknown>) => void) => {
            fetchJson(
              `/api/inbox/public/website/conversations/${encodeURIComponent(conversationId)}/realtime-ticket`,
              { method: "POST", body: JSON.stringify({ visitorToken }) },
            )
              .then(({ ok, data }) =>
                callback({ ticket: ok ? String(data.ticket ?? "") : "" }),
              )
              .catch(() => callback({ ticket: "" }));
          },
        });
        socketRef.current = socket;

        socket.on("connect", async () => {
          setConnected(true);
          const latest = [...messagesRef.current]
            .filter((m) => !m.pending && m.createdAt)
            .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
            .pop();
          try {
            const resumed = await socket
              .timeout(8000)
              .emitWithAck("resume", {
                cursor: latest ? `${latest.createdAt}|${latest.id}` : undefined,
              });
            const missed = (Array.isArray(resumed?.messages) ? resumed.messages : [])
              .map(normalizeMessage)
              .filter((m: ChatMessage | null): m is ChatMessage => m !== null);
            if (missed.length) {
              setMessages((current) => mergeMessages(current, missed));
            }
          } catch {
            loadMessages().catch((err) => { console.error('Request failed:', err); });
          }
          socket.emit("read", {});
        });
        socket.on("disconnect", () => setConnected(false));
        socket.on("inbox.message", (event: any) => {
          if (event?.id) {
            if (seenEvents.has(event.id)) return;
            seenEvents.add(event.id);
          }
          const message = normalizeMessage(event?.message);
          if (!message) return;
          setMessages((current) => mergeMessages(current, [message]));
          if (!message.mine) socket.emit("read", {});
        });
        socket.on("inbox.typing", (event: any) => {
          if (event?.actor !== "admin") return;
          setStoreTyping(Boolean(event.typing));
          if (typingTimer.current) clearTimeout(typingTimer.current);
          if (event.typing) {
            typingTimer.current = setTimeout(() => setStoreTyping(false), 4000);
          }
        });
        socket.on("inbox.presence", (event: any) => {
          setStoreOnline(Number(event?.presence?.admins ?? 0) > 0);
        });
        socket.on("inbox.read", (event: any) => {
          if (event?.actor !== "admin") return;
          const watermark = parseWatermark(event.readThrough);
          if (watermark) {
            setAdminReadThrough((current) =>
              !current?.at || (watermark.at && watermark.at >= current.at) ? watermark : current,
            );
          } else {
            // No watermark carried: everything sent so far was seen.
            const latestMine = [...messagesRef.current].filter((m) => m.mine && m.createdAt).pop();
            if (latestMine) setAdminReadThrough({ at: latestMine.createdAt, id: latestMine.id });
          }
        });
        const applyPatch = (event: any) => {
          if (event?.id) {
            if (seenEvents.has(event.id)) return;
            seenEvents.add(event.id);
          }
          const full = normalizeMessage(event?.message);
          const messageId = String(event?.messageId ?? full?.id ?? "");
          if (!messageId) return;
          setMessages((current) =>
            current.map((m) => {
              if (m.id !== messageId) return m;
              if (full) return { ...m, ...full, mine: m.mine };
              return {
                ...m,
                ...(Array.isArray(event.reactions)
                  ? { reactions: normalizeReactions(event.reactions) }
                  : {}),
                ...(typeof event.body === "string" ? { body: event.body } : {}),
                ...(event.editedAt !== undefined ? { editedAt: event.editedAt } : {}),
                ...(event.deletedAt !== undefined
                  ? { deletedAt: event.deletedAt, body: event.deletedAt ? "" : m.body }
                  : {}),
                ...(typeof event.status === "string" ? { status: event.status } : {}),
              };
            }),
          );
        };
        socket.on("inbox.reaction", applyPatch);
        socket.on("inbox.message-updated", applyPatch);
      })
      .catch(() => setConnected(false));

    return () => {
      cancelled = true;
      if (typingTimer.current) clearTimeout(typingTimer.current);
      socket?.disconnect();
      if (socketRef.current === socket) socketRef.current = null;
      setConnected(false);
    };
  }, [open, enabled, hasConversation, stored, loadMessages]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, introMessages.length, open, storeTyping, introTyping, step]);

  useEffect(() => {
    if (open) composerRef.current?.focus();
  }, [open, step]);

  if (!settingOn || !enabled) return null;

  const send = async (attachment?: ChatAttachment, bodyOverride?: string) => {
    const body = (bodyOverride ?? draft).trim();
    if ((!body && !attachment) || sending) return;
    const clientMessageId =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `c-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    setSending(true);
    setError("");
    if (!bodyOverride) setDraft("");
    const replyTo = bodyOverride ? null : replyTarget;
    setReplyTarget(null);
    setMessages((current) => [
      ...current,
      {
        id: `optimistic:${clientMessageId}`,
        clientMessageId,
        body,
        mine: true,
        createdAt: new Date().toISOString(),
        pending: true,
        quoted: replyTo
          ? {
              messageId: replyTo.id,
              body: replyTo.body,
              direction: replyTo.mine ? "INBOUND" : "OUTBOUND",
              senderLabel: replyTo.mine ? "You" : "Store",
            }
          : null,
        attachment: attachment ?? null,
      },
    ]);
    try {
      const { conversationId, visitorToken } = stored();
      if (!conversationId || !visitorToken) throw new Error("no conversation");

      let message: ChatMessage | null = null;
      const socket = socketRef.current;
      if (socket?.connected) {
        try {
          const ack = await socket.timeout(10000).emitWithAck("message:send", {
            body,
            clientMessageId,
            ...(replyTo ? { replyToMessageId: replyTo.id } : {}),
            ...(attachment ? { attachment } : {}),
          });
          if (!ack?.ok) throw new Error(String(ack?.error ?? "send failed"));
          message = normalizeMessage(ack.message);
        } catch (error) {
          // Timeout only: HTTP retry below is idempotent by clientMessageId.
          if (!(error instanceof Error) || !/timeout/i.test(error.message)) throw error;
        }
      }
      if (!message) {
        const sent = await fetchJson(
          `/api/inbox/public/website/conversations/${encodeURIComponent(conversationId)}/messages`,
          {
            method: "POST",
            body: JSON.stringify({
              visitorToken,
              body,
              clientMessageId,
              ...(replyTo ? { replyToMessageId: replyTo.id } : {}),
              ...(attachment ? { attachment } : {}),
            }),
          },
        );
        if (!sent.ok) throw new Error("send failed");
        message = normalizeMessage(sent.data.message ?? sent.data);
      }
      if (message) {
        setMessages((current) => mergeMessages(current, [{ ...message, mine: true }]));
      } else {
        await loadMessages();
      }
      socketRef.current?.emit("typing", { typing: false });
    } catch {
      setMessages((current) =>
        current.map((m) =>
          m.clientMessageId === clientMessageId
            ? { ...m, pending: false, failed: true }
            : m,
        ),
      );
      setError("Message could not be sent. Please try again.");
    } finally {
      setSending(false);
    }
  };

  const visitorMessagePath = (messageId: string, suffix = "") => {
    const { conversationId, visitorToken } = stored();
    return {
      visitorToken,
      path: `/api/inbox/public/website/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}${suffix}`,
    };
  };

  const patchLocalMessage = (messageId: string, patch: Partial<ChatMessage>) =>
    setMessages((current) => current.map((m) => (m.id === messageId ? { ...m, ...patch } : m)));

  const reactToMessage = async (message: ChatMessage, emoji: string) => {
    const mine = (message.reactions ?? []).find(isOwnReaction);
    const nextEmoji = mine?.emoji === emoji ? "" : emoji; // tap again removes
    const previous = message.reactions ?? [];
    const optimistic = [
      ...previous.filter((r) => !isOwnReaction(r)),
      ...(nextEmoji
        ? [{ emoji: nextEmoji, actorType: "CUSTOMER", actorKey: "customer:visitor" }]
        : []),
    ];
    patchLocalMessage(message.id, { reactions: optimistic });
    setReactingId(null);
    try {
      const { path, visitorToken } = visitorMessagePath(message.id, "/reactions");
      const res = await fetchJson(path, {
        method: "POST",
        body: JSON.stringify({ visitorToken, emoji: nextEmoji }),
      });
      if (!res.ok) throw new Error("reaction failed");
      const reactions = normalizeReactions(
        res.data.reactions ?? asRecord(res.data.message).reactions,
      );
      if (reactions.length || !nextEmoji) patchLocalMessage(message.id, { reactions });
    } catch {
      patchLocalMessage(message.id, { reactions: previous });
      setError("Could not save that reaction. Please try again.");
    }
  };

  const saveEdit = async (message: ChatMessage) => {
    const body = editDraft.trim();
    if (!body || body === message.body) {
      setEditingId(null);
      return;
    }
    const previous = { body: message.body, editedAt: message.editedAt ?? null };
    patchLocalMessage(message.id, { body, editedAt: new Date().toISOString() });
    setEditingId(null);
    try {
      const { path, visitorToken } = visitorMessagePath(message.id);
      const res = await fetchJson(path, {
        method: "PATCH",
        body: JSON.stringify({ visitorToken, body }),
      });
      if (!res.ok) throw new Error("edit failed");
      const updated = normalizeMessage(res.data.message ?? res.data);
      if (updated) patchLocalMessage(message.id, { body: updated.body, editedAt: updated.editedAt ?? previous.editedAt });
    } catch {
      patchLocalMessage(message.id, previous);
      setError("Could not edit that message. Please try again.");
    }
  };

  const deleteOwnMessage = async (message: ChatMessage) => {
    const previous = { body: message.body, deletedAt: message.deletedAt ?? null };
    patchLocalMessage(message.id, { body: "", deletedAt: new Date().toISOString() });
    setDeletingId(null);
    setActiveMessageId(null);
    try {
      const { path, visitorToken } = visitorMessagePath(message.id);
      const res = await fetchJson(path, {
        method: "DELETE",
        body: JSON.stringify({ visitorToken }),
      });
      if (!res.ok) throw new Error("delete failed");
      const updated = normalizeMessage(res.data.message ?? res.data);
      if (updated?.deletedAt) patchLocalMessage(message.id, { deletedAt: updated.deletedAt });
    } catch {
      patchLocalMessage(message.id, previous);
      setError("Could not delete that message. Please try again.");
    }
  };

  const uploadMedia = async (file: File, durationSeconds?: number | null) => {
    const { conversationId, visitorToken } = stored();
    if (!conversationId || !visitorToken || uploading) return;
    const localError = chatFileError(file, durationSeconds);
    if (localError) {
      setError(localError);
      return;
    }
    setUploading(true);
    setError("");
    try {
      const fd = new FormData();
      // Fields BEFORE the file: @fastify/multipart yields the file part as
      // soon as its header is seen, so fields appended after a multi-MB
      // file are not parsed yet when the server first looks at them.
      fd.append("visitorToken", visitorToken);
      if (durationSeconds != null) fd.append("durationSeconds", String(Math.round(durationSeconds)));
      fd.append("file", file);
      const res = await fetch(
        `/api/inbox/public/website/conversations/${encodeURIComponent(conversationId)}/upload`,
        { method: "POST", body: fd, credentials: "same-origin" },
      );
      if (!res.ok) {
        // Surface the server's guardrail message (size / duration /
        // type / rate limit) instead of a generic failure.
        let serverMessage = "";
        try {
          const errData = asRecord(await res.json());
          const raw = errData.message;
          serverMessage = typeof raw === "string" ? raw : Array.isArray(raw) ? String(raw[0] ?? "") : "";
        } catch {}
        throw new Error(serverMessage || "upload failed");
      }
      const data = asRecord(await res.json());
      await send({
        kind: String(data.kind ?? (file.type.startsWith("video/") ? "video" : file.type.startsWith("audio/") ? "voice" : "image")),
        url: String(data.url ?? ""),
        mimeType: typeof data.mimeType === "string" ? data.mimeType : file.type,
        durationSeconds: typeof data.durationSeconds === "number" ? data.durationSeconds : (durationSeconds ?? null),
        name: typeof data.name === "string" ? data.name : file.name,
        mediaId: typeof data.mediaId === "string" ? data.mediaId : null,
        status: "ok",
      });
    } catch (error) {
      const message = error instanceof Error && error.message && error.message !== "upload failed"
        ? error.message
        : "Could not upload that file. Please try again.";
      setError(message);
    } finally {
      setUploading(false);
    }
  };

  const toggleRecording = async () => {
    if (recording) {
      recorderRef.current?.stop();
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      chunksRef.current = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size) chunksRef.current.push(event.data);
      };
      recorder.onstop = async () => {
        if (recordingTimerRef.current) clearTimeout(recordingTimerRef.current);
        stream.getTracks().forEach((t) => t.stop());
        setRecording(false);
        const durationSeconds = Math.max(
          1,
          Math.round((Date.now() - recordingStartedAtRef.current) / 1000),
        );
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || "audio/webm" });
        if (blob.size > 0) {
          await uploadMedia(
            new File([blob], `voice-${Date.now()}.webm`, { type: blob.type }),
            durationSeconds,
          );
        }
      };
      recorderRef.current = recorder;
      recorder.start();
      recordingStartedAtRef.current = Date.now();
      // Voice messages cap at 2 minutes — stop automatically.
      recordingTimerRef.current = setTimeout(() => recorder.stop(), CHAT_VOICE_MAX_SECONDS * 1000);
      setRecording(true);
    } catch {
      setError("Microphone is not available.");
    }
  };

  /** Order picked catalog items right here in the chat. */
  const orderCatalog = async (input: {
    messageId: string;
    productId: string;
    variantId?: string | null;
    quantity: number;
  }) => {
    const { conversationId, visitorToken } = stored();
    if (!conversationId || !visitorToken || orderingId) return;
    if (addressFor !== input.messageId && !orderAddress.trim()) {
      setAddressFor(input.messageId);
      return;
    }
    setOrderingId(input.messageId);
    setError("");
    try {
      const clientOrderId =
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `o-${Date.now()}`;
      const res = await fetchJson(
        `/api/inbox/public/website/conversations/${encodeURIComponent(conversationId)}/catalog-order`,
        {
          method: "POST",
          body: JSON.stringify({
            visitorToken,
            messageId: input.messageId,
            items: [
              {
                productId: input.productId,
                variantId: input.variantId ?? null,
                quantity: input.quantity,
              },
            ],
            address: orderAddress.trim() || undefined,
            clientOrderId,
          }),
        },
      );
      if (!res.ok) throw new Error("order failed");
      setOrderedIds((current) => new Set(current).add(input.messageId));
      setAddressFor(null);
      await loadMessages();
    } catch {
      setError("Could not place that order. Please try again.");
    } finally {
      setOrderingId(null);
    }
  };


  const pushIntro = (body: string, mine: boolean) =>
    setIntroMessages((current) => [
      ...current,
      { id: `intro-${current.length}-${body}`, body, mine },
    ]);

  const submitPhone = async () => {
    const phone = normalizeBdPhone(draft);
    if (!phone || sending) {
      if (!phone) setError("Please enter a valid mobile number, like 01712345678.");
      return;
    }
    setSending(true);
    setError("");
    setDraft("");
    pushIntro(phone, true);
    setIntroTyping(true);
    try {
      const created = await fetchJson("/api/inbox/public/website/conversations", {
        method: "POST",
        body: JSON.stringify({ phone }),
      });
      const conversationId = String(created.data.conversationId ?? created.data.id ?? "");
      const visitorToken = String(created.data.visitorToken ?? "");
      if (!created.ok || !conversationId || !visitorToken) throw new Error("create failed");
      try {
        window.localStorage.setItem(CONVERSATION_KEY, conversationId);
        window.localStorage.setItem(TOKEN_KEY, visitorToken);
      } catch {}
      setHasConversation(true);
      await wait(450);
      setIntroTyping(false);
      // Known phone: the store already has their name — never ask
      // again, greet them with it and go straight to chat.
      const knownName =
        typeof created.data.knownName === "string"
          ? created.data.knownName.trim().slice(0, 60)
          : "";
      if (knownName) {
        pushIntro(`Welcome back, ${knownName}! How can we help?`, false);
        setStep("chat");
      } else {
        pushIntro("Thanks! What should we call you? You can skip this.", false);
        setStep("name");
      }
    } catch {
      setIntroTyping(false);
      pushIntro("Sorry, that did not go through. Please check the number and try again.", false);
      setDraft(phone);
    } finally {
      setSending(false);
    }
  };

  const finishNameStep = async (name?: string) => {
    if (sending) return;
    const cleanName = name?.trim().slice(0, 120);
    setSending(true);
    setError("");
    setDraft("");
    if (cleanName) pushIntro(cleanName, true);
    setIntroTyping(true);
    try {
      if (cleanName) {
        const { conversationId, visitorToken } = stored();
        if (conversationId && visitorToken) {
          // Optional info must never block chatting if this save fails.
          await fetchJson(
            `/api/inbox/public/website/conversations/${encodeURIComponent(conversationId)}/profile`,
            { method: "POST", body: JSON.stringify({ visitorToken, name: cleanName }) },
          ).catch(() => null);
        }
      }
      await wait(400);
      pushIntro(
        cleanName
          ? `Nice to meet you, ${cleanName}. How can we help?`
          : "No problem. How can we help?",
        false,
      );
      setStep("chat");
    } finally {
      setIntroTyping(false);
      setSending(false);
    }
  };

  const submitComposer = () => {
    if (step === "phone") void submitPhone();
    else if (step === "name") void finishNameStep(draft);
    else void send();
  };

  const storeName = config.store?.name || "Chat with us";

  return (
    <div className={`fixed right-[max(1rem,env(safe-area-inset-right))] z-[70] flex flex-col items-end gap-2 md:right-[max(1.5rem,env(safe-area-inset-right))] ${supportPresent ? "bottom-[calc(var(--ecomate-chat-bottom-mobile)+4.25rem+env(safe-area-inset-bottom))] md:bottom-[calc(max(1.5rem,env(safe-area-inset-bottom))+4.25rem)]" : "bottom-[calc(var(--ecomate-chat-bottom-mobile)+env(safe-area-inset-bottom))] md:bottom-[max(1.5rem,env(safe-area-inset-bottom))]"}`}>
      {open && (
        <section
          aria-label="Live chat"
          className="flex max-h-[min(480px,calc(100dvh-8rem))] w-[min(340px,calc(100vw-2rem))] flex-col overflow-hidden rounded-xl border border-brand-border bg-white shadow-2xl"
        >
          <style>{`@keyframes ecomate-chat-in{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}@keyframes ecomate-chat-dot{0%,60%,100%{transform:translateY(0);opacity:.35}30%{transform:translateY(-3px);opacity:1}}.ecomate-chat-in{animation:ecomate-chat-in .22s ease-out both}.ecomate-chat-dot{animation:ecomate-chat-dot 1s infinite}.ecomate-chat-dot:nth-child(2){animation-delay:.15s}.ecomate-chat-dot:nth-child(3){animation-delay:.3s}@media (prefers-reduced-motion:reduce){.ecomate-chat-in,.ecomate-chat-dot{animation:none}}`}</style>
          <header className="flex items-center gap-2 bg-brand-blue px-3 py-2 text-white">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm leading-tight font-semibold">{storeName}</p>
              <p className="truncate text-[11px] leading-tight text-white/80" role="status">
                {storeTyping
                  ? "Typing…"
                  : storeOnline
                    ? "Online"
                    : connected
                      ? "Connected"
                      : hasConversation
                        ? "Connecting…"
                        : "We usually reply here"}
              </p>
            </div>
            <button
              type="button"
              aria-label="Close live chat"
              onClick={() => setOpen(false)}
              className="shrink-0 rounded-full p-1 hover:bg-white/15"
            >
              <X size={16} aria-hidden />
            </button>
          </header>

          <div ref={scrollRef} className="min-h-32 flex-1 overflow-y-auto px-2.5 py-2">
            {nextCursor && (
              <div className="mb-2 flex justify-center">
                <button
                  type="button"
                  onClick={() => loadMessages(nextCursor).catch((err) => { console.error('Request failed:', err); })}
                  className="text-xs font-medium text-brand-blue hover:underline"
                >
                  Load older messages
                </button>
              </div>
            )}
            {messages.length === 0 && introMessages.length === 0 && step === "chat" ? (
              <p className="py-4 text-center text-sm text-gray-500">Send us a message and we will reply here.</p>
            ) : (
              <ul className="flex flex-col gap-1" aria-live="polite">
                {(step !== "chat" || introMessages.length > 0) && (<>
                  <li className="ecomate-chat-in flex justify-start"><span className="max-w-[85%] rounded-xl bg-gray-100 px-2.5 py-1.5 text-sm text-gray-900">Hi! How can we help?</span></li>
                  <li className="ecomate-chat-in flex justify-start"><span className="max-w-[85%] rounded-xl bg-gray-100 px-2.5 py-1.5 text-sm text-gray-900">Please share your mobile number so we can follow up if needed.</span></li>
                </>)}
                {introMessages.map((message) => (
                  <li key={message.id} className={`ecomate-chat-in flex ${message.mine ? "justify-end" : "justify-start"}`}>
                    <span className={`max-w-[85%] whitespace-pre-wrap break-words rounded-xl px-2.5 py-1.5 text-sm ${message.mine ? "bg-brand-blue text-white" : "bg-gray-100 text-gray-900"}`}>
                      {message.body}
                    </span>
                  </li>
                ))}
                {messages.map((message) => {
                  const deleted = Boolean(message.deletedAt);
                  const active = activeMessageId === message.id;
                  const reactions = message.reactions ?? [];
                  const grouped = REACTION_EMOJIS.concat(
                    [...new Set(reactions.map((r) => r.emoji))].filter(
                      (e) => !REACTION_EMOJIS.includes(e),
                    ),
                  )
                    .map((emoji) => ({
                      emoji,
                      count: reactions.filter((r) => r.emoji === emoji).length,
                      mine: reactions.some((r) => r.emoji === emoji && isOwnReaction(r)),
                    }))
                    .filter((g) => g.count > 0);
                  const seen = message.mine && !message.pending && !message.failed && messageSeen(message, adminReadThrough);
                  const footer = [
                    message.editedAt && !deleted ? "Edited" : "",
                    formatTime(message.createdAt),
                    message.mine
                      ? message.failed
                        ? "Failed"
                        : message.pending
                          ? "Sending…"
                          : seen
                            ? "Seen"
                            : message.status === "DELIVERED"
                              ? "Delivered"
                              : "Sent"
                      : "",
                  ].filter(Boolean).join(" · ");
                  const canAct = !deleted && !message.pending && !message.id.startsWith("optimistic:");
                  return (
                  <li key={message.id} className={`group flex flex-col ${message.mine ? "items-end" : "items-start"}`}>
                    <span
                      className={`relative max-w-[85%] whitespace-pre-wrap break-words rounded-xl px-2.5 py-1.5 text-sm ${
                        message.mine ? "bg-brand-blue text-white" : "bg-gray-100 text-gray-900"
                      } ${deleted ? "italic opacity-70" : ""}`}
                      style={swipe?.id === message.id ? { transform: `translateX(${swipe.dx}px)` } : undefined}
                      onClick={() => canAct && setActiveMessageId(active ? null : message.id)}
                      onTouchStart={(e) => {
                        const t = e.touches[0];
                        touchStartRef.current = { id: message.id, x: t.clientX, y: t.clientY };
                      }}
                      onTouchMove={(e) => {
                        const startTouch = touchStartRef.current;
                        if (!startTouch || startTouch.id !== message.id || !canAct) return;
                        const t = e.touches[0];
                        const dx = t.clientX - startTouch.x;
                        const dy = t.clientY - startTouch.y;
                        if (Math.abs(dx) > Math.abs(dy) && dx > 8) {
                          setSwipe({ id: message.id, dx: Math.min(dx, 64) });
                        }
                      }}
                      onTouchEnd={() => {
                        if (swipe?.id === message.id && swipe.dx >= 48) {
                          setReplyTarget(message);
                          composerRef.current?.focus();
                        }
                        setSwipe(null);
                        touchStartRef.current = null;
                      }}
                    >
                      {deleted ? (
                        "This message was deleted"
                      ) : editingId === message.id ? (
                        <span className="block" onClick={(e) => e.stopPropagation()}>
                          <textarea
                            aria-label="Edit message"
                            value={editDraft}
                            onChange={(e) => setEditDraft(e.target.value)}
                            rows={2}
                            className="w-56 max-w-full rounded-md border border-gray-300 px-2 py-1 text-sm text-gray-900 outline-none"
                          />
                          <span className="mt-1 flex gap-1.5">
                            <button type="button" onClick={() => void saveEdit(message)} className="rounded-md bg-white px-2 py-0.5 text-xs font-medium text-brand-blue">Save</button>
                            <button type="button" onClick={() => setEditingId(null)} className="rounded-md px-2 py-0.5 text-xs font-medium opacity-80">Cancel</button>
                          </span>
                        </span>
                      ) : (
                        <>
                          {message.quoted && (
                            <span className="mb-1 block rounded border-l-2 border-current/40 pl-2 text-xs opacity-80">
                              <span className="block font-semibold">{message.quoted.senderLabel || "Reply"}</span>
                              <span className="line-clamp-2 block">{message.quoted.body}</span>
                            </span>
                          )}
                          {message.attachment && <WidgetAttachment attachment={message.attachment} />}
                          {message.catalog?.products.length ? (
                            <span className="-mx-0.5 flex gap-2 overflow-x-auto py-0.5">
                              {message.catalog.products.map((item) => (
                                <WidgetCatalogCard
                                  key={`${item.productId}-${item.variantId ?? ""}`}
                                  item={item}
                                  messageId={message.id}
                                  ordering={orderingId === message.id}
                                  ordered={orderedIds.has(message.id)}
                                  onOrder={(input) => void orderCatalog(input)}
                                />
                              ))}
                            </span>
                          ) : null}
                          {message.catalogOrder && (
                            <span className="mb-1 block rounded-md bg-green-100 px-2 py-1 text-xs font-medium text-green-800">
                              Order {message.catalogOrder.displayId ?? ""} placed · {money(message.catalogOrder.total)}
                            </span>
                          )}
                          {message.body}
                        </>
                      )}
                      {footer && (
                        <span className="mt-0.5 block text-right text-[10px] opacity-75" title={formatFullTime(message.createdAt)}>
                          {footer}
                        </span>
                      )}
                      {canAct && (
                        <span
                          className={`absolute -top-3 ${message.mine ? "left-0" : "right-0"} ${active ? "flex" : "hidden group-hover:flex group-focus-within:flex"} items-center gap-0.5 rounded-full border border-gray-200 bg-white p-0.5 text-gray-500 shadow-sm`}
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button type="button" aria-label="React to this message" title="React" className="rounded-full p-1 hover:bg-gray-100" onClick={() => setReactingId(reactingId === message.id ? null : message.id)}>
                            <SmilePlus size={12} aria-hidden />
                          </button>
                          <button type="button" aria-label="Reply to this message" title="Reply" className="rounded-full p-1 hover:bg-gray-100" onClick={() => { setReplyTarget(message); composerRef.current?.focus(); }}>
                            <CornerUpLeft size={12} aria-hidden />
                          </button>
                          {message.mine && message.body && !message.attachment && (
                            <button type="button" aria-label="Edit this message" title="Edit" className="rounded-full p-1 hover:bg-gray-100" onClick={() => { setEditingId(message.id); setEditDraft(message.body); }}>
                              <Pencil size={12} aria-hidden />
                            </button>
                          )}
                          {message.mine && (
                            <button type="button" aria-label="Delete this message" title="Delete" className="rounded-full p-1 hover:bg-gray-100" onClick={() => setDeletingId(message.id)}>
                              <Trash2 size={12} aria-hidden />
                            </button>
                          )}
                        </span>
                      )}
                    </span>
                    {reactingId === message.id && canAct && (
                      <span className="mt-1 flex gap-0.5 rounded-full border border-gray-200 bg-white px-1.5 py-1 shadow-sm" role="group" aria-label="Choose a reaction">
                        {REACTION_EMOJIS.map((emoji) => (
                          <button
                            key={emoji}
                            type="button"
                            aria-label={`React with ${emoji}`}
                            className={`rounded-full px-1 text-base leading-none hover:bg-gray-100 ${reactions.some((r) => r.emoji === emoji && isOwnReaction(r)) ? "bg-brand-blue/10 ring-1 ring-brand-blue" : ""}`}
                            onClick={() => void reactToMessage(message, emoji)}
                          >
                            {emoji}
                          </button>
                        ))}
                      </span>
                    )}
                    {grouped.length > 0 && !deleted && (
                      <span className="mt-0.5 flex gap-1">
                        {grouped.map((g) => (
                          <button
                            key={g.emoji}
                            type="button"
                            aria-label={`${g.emoji} reaction${g.count > 1 ? `, ${g.count}` : ""}`}
                            className={`rounded-full border px-1.5 py-0.5 text-[11px] leading-none ${g.mine ? "border-brand-blue bg-brand-blue/10" : "border-gray-200 bg-white"}`}
                            onClick={() => canAct && void reactToMessage(message, g.emoji)}
                          >
                            {g.emoji}{g.count > 1 ? ` ${g.count}` : ""}
                          </button>
                        ))}
                      </span>
                    )}
                    {deletingId === message.id && (
                      <span className="mt-1 flex items-center gap-1.5 rounded-md bg-gray-100 px-2 py-1 text-xs text-gray-700">
                        Delete this message?
                        <button type="button" onClick={() => void deleteOwnMessage(message)} className="font-semibold text-brand-danger">Delete</button>
                        <button type="button" onClick={() => setDeletingId(null)} className="font-medium">Cancel</button>
                      </span>
                    )}
                  </li>
                  );
                })}
                {(() => {
                  const latestStore = [...messages].reverse().find((m) => !m.mine && !m.deletedAt);
                  const chips = latestStore?.quickReplies ?? [];
                  if (!chips.length || step !== "chat") return null;
                  return (
                    <li className="flex flex-wrap gap-1.5 pt-1" aria-label="Quick replies">
                      {chips.map((chip) => (
                        <button
                          key={chip}
                          type="button"
                          disabled={sending}
                          onClick={() => void send(undefined, chip)}
                          className="rounded-full border border-brand-blue px-2.5 py-1 text-xs font-medium text-brand-blue hover:bg-brand-blue hover:text-white disabled:opacity-40"
                        >
                          {chip}
                        </button>
                      ))}
                    </li>
                  );
                })()}
                {introTyping && (
                  <li className="flex justify-start" aria-label="Store is typing">
                    <span className="flex gap-1 rounded-xl bg-gray-100 px-2.5 py-2">
                      <span className="ecomate-chat-dot h-1.5 w-1.5 rounded-full bg-gray-500" />
                      <span className="ecomate-chat-dot h-1.5 w-1.5 rounded-full bg-gray-500" />
                      <span className="ecomate-chat-dot h-1.5 w-1.5 rounded-full bg-gray-500" />
                    </span>
                  </li>
                )}
              </ul>
            )}
          </div>

          {storeTyping && (
            <p className="px-3 pt-1 text-[11px] text-gray-500" role="status">Store is typing…</p>
          )}
          {error && <p className="px-3 pt-2 text-xs text-brand-danger">{error}</p>}

          {step === "name" && (
            <div className="flex justify-end px-2.5 pt-1">
              <button type="button" onClick={() => void finishNameStep()} disabled={sending} className="rounded-full border border-brand-border px-3 py-1 text-xs font-medium text-gray-600 hover:border-brand-blue hover:text-brand-blue disabled:opacity-40">
                Skip
              </button>
            </div>
          )}
          {replyTarget && step === "chat" && (
            <div className="mx-2.5 mt-1 flex items-center gap-2 rounded-md bg-gray-100 px-2 py-1 text-xs">
              <span className="min-w-0 flex-1 truncate">
                <span className="font-semibold">Replying to</span>{" "}
                {replyTarget.body || (replyTarget.attachment ? "a media message" : "a catalog")}
              </span>
              <button type="button" aria-label="Cancel reply" onClick={() => setReplyTarget(null)}>
                <X size={14} aria-hidden />
              </button>
            </div>
          )}
          {addressFor && (
            <div className="mx-2.5 mt-1 flex items-center gap-2">
              <input
                value={orderAddress}
                onChange={(e) => setOrderAddress(e.target.value)}
                placeholder="Delivery address for this order…"
                aria-label="Delivery address"
                className="h-8 min-w-0 flex-1 rounded-md border border-brand-border px-2 text-xs outline-none focus:border-brand-blue"
              />
              <button
                type="button"
                onClick={() => setAddressFor(null)}
                aria-label="Cancel address"
                className="shrink-0 rounded-full p-1 text-gray-500 hover:bg-gray-100"
              >
                <X size={14} aria-hidden />
              </button>
            </div>
          )}
          <div className="flex items-end gap-2 px-2.5 pt-2 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
            <input
              ref={fileInputRef}
              type="file"
              accept={CHAT_FILE_ACCEPT}
              className="hidden"
              aria-label="Attach photo, video or voice message"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (!file) return;
                if (file.type.startsWith("video/")) {
                  void probeVideoDuration(file).then((duration) => uploadMedia(file, duration));
                } else {
                  void uploadMedia(file);
                }
              }}
            />
            {step === "chat" && (
              <>
                <button
                  type="button"
                  aria-label="Attach photo, video or voice message"
                  title="Photo / video / voice"
                  disabled={uploading || sending}
                  onClick={() => fileInputRef.current?.click()}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-gray-500 hover:bg-gray-100 disabled:opacity-40"
                >
                  <ImagePlus size={18} aria-hidden />
                </button>
                <button
                  type="button"
                  aria-label={recording ? "Stop voice recording" : "Record voice message"}
                  title="Voice message"
                  disabled={sending}
                  onClick={() => void toggleRecording()}
                  className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full hover:bg-gray-100 ${recording ? "text-red-500" : "text-gray-500"}`}
                >
                  <Mic size={18} aria-hidden />
                </button>
              </>
            )}
            <textarea
              ref={composerRef}
              value={draft}
              inputMode={step === "phone" ? "tel" : "text"}
              autoComplete={step === "phone" ? "tel" : step === "name" ? "name" : "off"}
              onChange={(e) => {
                setDraft(e.target.value);
                const now = Date.now();
                if (now - lastTypingEmit.current > 1500) {
                  lastTypingEmit.current = now;
                  if (step === "chat") socketRef.current?.emit("typing", {
                    typing: Boolean(e.target.value.trim()),
                  });
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  submitComposer();
                }
              }}
              placeholder={step === "phone" ? "Type your mobile number…" : step === "name" ? "Type your name (optional)…" : recording ? "Recording voice…" : uploading ? "Uploading…" : "Write a message…"}
              aria-label={step === "phone" ? "Mobile number" : step === "name" ? "Name (optional)" : "Message"}
              rows={1}
              className="max-h-24 min-h-9 flex-1 resize-y rounded-md border border-brand-border px-2 py-1.5 text-sm outline-none focus:border-brand-blue"
            />
            <button
              type="button"
              aria-label="Send message"
              disabled={(!draft.trim() && step !== "name") || sending}
              onClick={submitComposer}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-brand-blue text-white transition-opacity disabled:opacity-40"
            >
              <Send size={16} aria-hidden />
            </button>
          </div>
        </section>
      )}

      {!supportPresent && (
      <button
        type="button"
        aria-label={open ? "Close live chat" : "Open live chat"}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex h-12 w-12 items-center justify-center rounded-full bg-brand-blue text-white shadow-2xl outline outline-4 outline-brand-blue/20 transition-transform hover:scale-105"
      >
        {open ? <X size={22} aria-hidden /> : <MessageCircle size={22} aria-hidden />}
      </button>
      )}
    </div>
  );
}
