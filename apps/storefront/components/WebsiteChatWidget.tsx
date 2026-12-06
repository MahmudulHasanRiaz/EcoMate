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
 * Sits bottom-left so the existing FloatingWidgets contact channels
 * (bottom-right) are untouched.
 */

const CONVERSATION_KEY = "ecomate.websiteChat.conversationId";
const TOKEN_KEY = "ecomate.websiteChat.visitorToken";
const POLL_MS = 15_000;

interface ChatMessage {
  id: string;
  body: string;
  /** true = sent by this visitor, false = store reply. */
  mine: boolean;
  createdAt?: string;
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
  const scrollRef = useRef<HTMLDivElement>(null);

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
      setMessages((current) => {
        const byId = new Map(current.map((m) => [m.id, m]));
        for (const message of page) byId.set(message.id, message);
        return [...byId.values()].sort((a, b) =>
          String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")),
        );
      });
    },
    [stored, clearStored],
  );

  // Load + poll while the panel is open.
  useEffect(() => {
    if (!open || !enabled) return;
    const { conversationId, visitorToken } = stored();
    setHasConversation(Boolean(conversationId && visitorToken));
    loadMessages().catch(() => {});
    const timer = window.setInterval(() => {
      loadMessages().catch(() => {});
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [open, enabled, stored, loadMessages]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, open]);

  if (!settingOn || !enabled) return null;

  const send = async () => {
    const body = draft.trim();
    if (!body || sending) return;
    setSending(true);
    setError("");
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
      const sent = await fetchJson(
        `/api/inbox/public/website/conversations/${encodeURIComponent(conversationId)}/messages`,
        {
          method: "POST",
          body: JSON.stringify({ visitorToken, body }),
        },
      );
      if (!sent.ok) throw new Error("send failed");
      setDraft("");
      const message = normalizeMessage(sent.data.message ?? sent.data);
      if (message) {
        setMessages((current) =>
          current.some((m) => m.id === message.id) ? current : [...current, { ...message, mine: true }],
        );
      } else {
        await loadMessages();
      }
    } catch {
      setError("Message could not be sent. Please try again.");
    } finally {
      setSending(false);
    }
  };

  const storeName = config.store?.name || "Chat with us";

  return (
    <div className="fixed bottom-20 left-4 z-[60] flex flex-col items-start gap-2 md:bottom-6 md:left-6">
      {open && (
        <section
          aria-label="Live chat"
          className="flex max-h-[min(480px,calc(100dvh-8rem))] w-[min(340px,calc(100vw-2rem))] flex-col overflow-hidden rounded-xl border border-brand-border bg-white shadow-2xl"
        >
          <header className="flex items-center gap-2 bg-brand-blue px-3 py-2.5 text-white">
            <p className="min-w-0 flex-1 truncate text-sm font-semibold">{storeName}</p>
            <button
              type="button"
              aria-label="Close live chat"
              onClick={() => setOpen(false)}
              className="shrink-0 rounded-full p-1 hover:bg-white/15"
            >
              <X size={16} aria-hidden />
            </button>
          </header>

          <div ref={scrollRef} className="min-h-32 flex-1 overflow-y-auto px-3 py-3">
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
              <ul className="flex flex-col gap-2">
                {messages.map((message) => (
                  <li key={message.id} className={`flex ${message.mine ? "justify-end" : "justify-start"}`}>
                    <span
                      className={`max-w-[85%] whitespace-pre-wrap break-words rounded-xl px-2.5 py-1.5 text-sm ${
                        message.mine ? "bg-brand-blue text-white" : "bg-gray-100 text-gray-900"
                      }`}
                    >
                      {message.body}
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

          {error && <p className="px-3 pt-2 text-xs text-brand-danger">{error}</p>}

          <div className="flex items-end gap-2 px-3 py-2.5">
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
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
