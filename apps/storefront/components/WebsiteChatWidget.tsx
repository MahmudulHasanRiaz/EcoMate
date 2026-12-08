"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { CornerUpLeft, ImagePlus, MessageCircle, Mic, Send, X } from "lucide-react";
import { useStorefrontConfig } from "@/context/StorefrontConfigContext";
import { isWebsiteLiveChatSettingOn } from "@/lib/api/storefront-config";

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
}

type Raw = Record<string, unknown>;
type StartStep = "phone" | "name" | "chat";
interface IntroMessage { id: string; body: string; mine: boolean }

/** Same BD-mobile rule the backend enforces; returns +880 form. */
function normalizeBdPhone(input: string): string | null {
  const cleaned = input.replace(/[^\d+]/g, "");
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
  'image/jpeg,image/png,image/webp,image/gif,image/avif,audio/webm,audio/ogg,audio/mp4,audio/mpeg,audio/wav,audio/x-m4a';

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
  if (attachment.kind === 'image') {
    return (
      <a href={attachment.url} target="_blank" rel="noreferrer" className="mb-1 block">
        <img src={attachment.url} alt={attachment.name ?? 'Photo'} className="max-h-48 max-w-full rounded-lg object-cover" loading="lazy" onError={() => setFailed(true)} />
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

function normalizeMessage(input: unknown): ChatMessage | null {
  const raw = asRecord(input);
  const direction = String(raw.direction ?? raw.kind ?? raw.type ?? "").toUpperCase();
  if (direction === "INTERNAL_NOTE" || direction === "NOTE" || raw.isNote === true) {
    return null; // internal notes are never shown to visitors
  }
  const body = typeof raw.body === "string" ? raw.body : typeof raw.text === "string" ? raw.text : "";
  const attachment = asRecord(raw.attachment);
  const catalog = asRecord(raw.catalog);
  const catalogOrder = asRecord(raw.catalogOrder);
  // Media / catalog messages may carry no text body — keep them.
  if (!body && !attachment.url && !Array.isArray(catalog.products) && !catalogOrder.orderId) return null;
  const quoted = asRecord(raw.quoted);
  return {
    id: String(raw.id ?? raw.messageId ?? `${body}-${String(raw.createdAt ?? "")}`),
    body,
    mine: direction === "INBOUND" || direction === "INCOMING" || direction === "VISITOR" || direction === "CUSTOMER",
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : undefined,
    clientMessageId:
      typeof raw.clientMessageId === "string"
        ? raw.clientMessageId
        : typeof asRecord(raw.metadata).clientMessageId === "string"
          ? String(asRecord(raw.metadata).clientMessageId)
          : undefined,
    status: typeof raw.status === "string" ? raw.status : undefined,
    quoted:
      quoted.body || raw.replyToMessageId
        ? {
            messageId: String(raw.replyToMessageId ?? quoted.messageId ?? ""),
            body: String(quoted.body ?? ""),
            direction: String(quoted.direction ?? ""),
            senderLabel: String(quoted.senderLabel ?? ""),
          }
        : null,
    attachment: attachment.url
      ? {
          kind: String(attachment.kind ?? ""),
          url: String(attachment.url),
          mimeType: typeof attachment.mimeType === "string" ? attachment.mimeType : null,
          durationSeconds: typeof attachment.durationSeconds === "number" ? attachment.durationSeconds : null,
          name: typeof attachment.name === "string" ? attachment.name : null,
          mediaId: typeof attachment.mediaId === "string" ? attachment.mediaId : null,
          status:
            attachment.status === "expired" || attachment.status === "blocked" || attachment.status === "ok"
              ? attachment.status
              : null,
        }
      : null,
    catalog: Array.isArray(catalog.products)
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
    catalogOrder: catalogOrder.orderId
      ? {
          orderId: String(catalogOrder.orderId),
          displayId: typeof catalogOrder.displayId === "string" ? catalogOrder.displayId : null,
          total: Number(catalogOrder.total ?? 0) || 0,
        }
      : null,
  };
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
        <img src={item.imageUrl} alt="" className="h-24 w-full object-cover" loading="lazy" />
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
  const settingOn = isWebsiteLiveChatSettingOn(config);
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
  const [seen, setSeen] = useState(false);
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

  // Reserve the bottom-right corner: contact widget stacks above us.
  useEffect(() => {
    if (!settingOn || !enabled) return;
    const root = document.documentElement;
    root.style.setProperty("--ecomate-live-chat-offset", "3.75rem");
    return () => {
      root.style.removeProperty("--ecomate-live-chat-offset");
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
    loadMessages().catch(() => {});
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
            loadMessages().catch(() => {});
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
          if (event?.actor === "admin") setSeen(true);
        });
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

  const send = async (attachment?: ChatAttachment) => {
    const body = draft.trim();
    if ((!body && !attachment) || sending) return;
    const clientMessageId =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `c-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    setSending(true);
    setError("");
    setDraft("");
    const replyTo = replyTarget;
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
    <div className="fixed right-[max(1rem,env(safe-area-inset-right))] bottom-[max(5rem,env(safe-area-inset-bottom))] z-[70] flex flex-col items-end gap-2 md:right-[max(1.5rem,env(safe-area-inset-right))] md:bottom-[max(1.5rem,env(safe-area-inset-bottom))]">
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
                  onClick={() => loadMessages(nextCursor).catch(() => {})}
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
                {messages.map((message) => (
                  <li key={message.id} className={`group flex ${message.mine ? "justify-end" : "justify-start"}`}>
                    <span
                      className={`relative max-w-[85%] whitespace-pre-wrap break-words rounded-xl px-2.5 py-1.5 text-sm ${
                        message.mine ? "bg-brand-blue text-white" : "bg-gray-100 text-gray-900"
                      }`}
                    >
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
                      {(message.pending || message.failed) && (
                        <span className="mt-0.5 block text-[10px] opacity-75">
                          {message.failed ? "Failed" : "Sending…"}
                        </span>
                      )}
                      <button
                        type="button"
                        aria-label="Reply to this message"
                        title="Reply"
                        className="absolute -top-2 right-0 hidden rounded-full border border-gray-200 bg-white p-1 text-gray-500 shadow-sm group-hover:block"
                        onClick={() => setReplyTarget(message)}
                      >
                        <CornerUpLeft size={12} aria-hidden />
                      </button>
                    </span>
                  </li>
                ))}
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
          {seen && messages.some((m) => m.mine && !m.pending && !m.failed) && (
            <p className="px-3 pt-1 text-right text-[10px] text-gray-400">Seen</p>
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
              aria-label="Attach photo or voice message"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void uploadMedia(file);
              }}
            />
            {step === "chat" && (
              <>
                <button
                  type="button"
                  aria-label="Attach photo or voice message"
                  title="Photo / voice"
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

      <button
        type="button"
        aria-label={open ? "Close live chat" : "Open live chat"}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex h-12 w-12 items-center justify-center rounded-full bg-brand-blue text-white shadow-2xl outline outline-4 outline-brand-blue/20 transition-transform hover:scale-105"
      >
        {open ? <X size={22} aria-hidden /> : <MessageCircle size={22} aria-hidden />}
      </button>
    </div>
  );
}
