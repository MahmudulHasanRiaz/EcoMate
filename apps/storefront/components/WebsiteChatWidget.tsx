"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { MessageCircle, Send, X } from "lucide-react";
import { useStorefrontConfig } from "@/context/StorefrontConfigContext";
import { isWebsiteLiveChatSettingOn } from "@/lib/api/storefront-config";

/**
 * Website live chat (Unified Inbox). Renders nothing unless the public
 * status endpoint says chat is enabled (Unified Inbox + Storefront
 * feature + website channel on) AND the tenant's contact-widget
 * setting is not off (default ON). Calls are same-origin `/api/...`,
 * matching the storefront API pattern. The visitor token + conversation
 * id persist in localStorage so a returning visitor keeps their thread.
 * Sits bottom-right (Boss preference). While it renders it publishes
 * --ecomate-live-chat-offset so the FloatingWidgets contact button
 * stacks above it instead of overlapping; when chat is disabled the
 * contact button keeps its original bottom-right spot.
 */

const CONVERSATION_KEY = "ecomate.websiteChat.conversationId";
const TOKEN_KEY = "ecomate.websiteChat.visitorToken";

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
}

type Raw = Record<string, unknown>;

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
  if (!body) return null;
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

export default function WebsiteChatWidget() {
  const { config } = useStorefrontConfig();
  const settingOn = isWebsiteLiveChatSettingOn(config);
  const [enabled, setEnabled] = useState(false);
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [hasConversation, setHasConversation] = useState(false);
  const [connected, setConnected] = useState(false);
  const [storeTyping, setStoreTyping] = useState(false);
  const [storeOnline, setStoreOnline] = useState(false);
  const [seen, setSeen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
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
    setHasConversation(Boolean(conversationId && visitorToken));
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
          transports: ["websocket", "polling"],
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
  }, [messages.length, open, storeTyping]);

  if (!settingOn || !enabled) return null;

  const send = async () => {
    const body = draft.trim();
    if (!body || sending) return;
    const clientMessageId =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `c-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    setSending(true);
    setError("");
    setDraft("");
    setMessages((current) => [
      ...current,
      {
        id: `optimistic:${clientMessageId}`,
        clientMessageId,
        body,
        mine: true,
        createdAt: new Date().toISOString(),
        pending: true,
      },
    ]);
    try {
      let { conversationId, visitorToken } = stored();
      if (!conversationId || !visitorToken) {
        const created = await fetchJson("/api/inbox/public/website/conversations", {
          method: "POST",
          body: JSON.stringify({
            ...(name.trim() ? { name: name.trim() } : {}),
            ...(phone.trim() ? { phone: phone.trim() } : {}),
          }),
        });
        conversationId = String(created.data.conversationId ?? created.data.id ?? "");
        visitorToken = String(created.data.visitorToken ?? "");
        if (!created.ok || !conversationId || !visitorToken) {
          throw new Error("create failed");
        }
        try {
          window.localStorage.setItem(CONVERSATION_KEY, conversationId);
          window.localStorage.setItem(TOKEN_KEY, visitorToken);
        } catch {}
        setHasConversation(true);
      }

      let message: ChatMessage | null = null;
      const socket = socketRef.current;
      if (socket?.connected) {
        try {
          const ack = await socket
            .timeout(10000)
            .emitWithAck("message:send", { body, clientMessageId });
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
            body: JSON.stringify({ visitorToken, body, clientMessageId }),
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

  const storeName = config.store?.name || "Chat with us";

  return (
    <div className="fixed right-[max(1rem,env(safe-area-inset-right))] bottom-[max(5rem,env(safe-area-inset-bottom))] z-[70] flex flex-col items-end gap-2 md:right-[max(1.5rem,env(safe-area-inset-right))] md:bottom-[max(1.5rem,env(safe-area-inset-bottom))]">
      {open && (
        <section
          aria-label="Live chat"
          className="flex max-h-[min(480px,calc(100dvh-8rem))] w-[min(340px,calc(100vw-2rem))] flex-col overflow-hidden rounded-xl border border-brand-border bg-white shadow-2xl"
        >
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
            {messages.length === 0 ? (
              <p className="py-4 text-center text-sm text-gray-500">
                Send us a message and we will reply here.
              </p>
            ) : (
              <ul className="flex flex-col gap-1">
                {messages.map((message) => (
                  <li key={message.id} className={`flex ${message.mine ? "justify-end" : "justify-start"}`}>
                    <span
                      className={`max-w-[85%] whitespace-pre-wrap break-words rounded-xl px-2.5 py-1.5 text-sm ${
                        message.mine ? "bg-brand-blue text-white" : "bg-gray-100 text-gray-900"
                      }`}
                    >
                      {message.body}
                      {(message.pending || message.failed) && (
                        <span className="mt-0.5 block text-[10px] opacity-75">
                          {message.failed ? "Failed" : "Sending…"}
                        </span>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {!hasConversation && (
            <div className="flex gap-2 border-t border-brand-border px-3 pt-2">
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Name (optional)"
                aria-label="Name (optional)"
                className="h-8 min-w-0 flex-1 rounded-md border border-brand-border px-2 text-sm outline-none focus:border-brand-blue"
              />
              <input
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="Phone (optional)"
                aria-label="Phone (optional)"
                inputMode="tel"
                className="h-8 min-w-0 flex-1 rounded-md border border-brand-border px-2 text-sm outline-none focus:border-brand-blue"
              />
            </div>
          )}

          {storeTyping && (
            <p className="px-3 pt-1 text-[11px] text-gray-500" role="status">Store is typing…</p>
          )}
          {seen && messages.some((m) => m.mine && !m.pending && !m.failed) && (
            <p className="px-3 pt-1 text-right text-[10px] text-gray-400">Seen</p>
          )}
          {error && <p className="px-3 pt-2 text-xs text-brand-danger">{error}</p>}

          <div className="flex items-end gap-2 px-2.5 pt-2 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
            <textarea
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                const now = Date.now();
                if (now - lastTypingEmit.current > 1500) {
                  lastTypingEmit.current = now;
                  socketRef.current?.emit("typing", {
                    typing: Boolean(e.target.value.trim()),
                  });
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  send();
                }
              }}
              placeholder="Write a message…"
              aria-label="Message"
              rows={1}
              className="max-h-24 min-h-9 flex-1 resize-y rounded-md border border-brand-border px-2 py-1.5 text-sm outline-none focus:border-brand-blue"
            />
            <button
              type="button"
              aria-label="Send message"
              disabled={!draft.trim() || sending}
              onClick={send}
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
