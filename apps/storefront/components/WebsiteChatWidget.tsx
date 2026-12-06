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
  }, [messages.length, introMessages.length, open, storeTyping, introTyping, step]);

  useEffect(() => {
    if (open) composerRef.current?.focus();
  }, [open, step]);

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
      const { conversationId, visitorToken } = stored();
      if (!conversationId || !visitorToken) throw new Error("no conversation");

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
          <div className="flex items-end gap-2 px-2.5 pt-2 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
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
              placeholder={step === "phone" ? "Type your mobile number…" : step === "name" ? "Type your name (optional)…" : "Write a message…"}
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
