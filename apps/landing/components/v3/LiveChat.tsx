'use client';

/**
 * Landing live chat (slice D). Self-contained floating button + panel,
 * mounted from MkDock (Chrome.tsx) so it sits with the existing contact
 * chrome: stacked above the desktop FAB (bottom 80px — clears the FAB
 * fan-out, whose highest item starts at bottom 126px) and above the
 * mobile dock. Renders nothing until GET /api/public/live-chat/status
 * answers { enabled: true }; disabled or unreachable = no dead widget.
 *
 * Same-origin API (landing rewrites /api/* to the platform API):
 *   GET  /api/public/live-chat/status
 *        -> { enabled: boolean }            (websiteStatus shape)
 *   POST /api/public/live-chat/conversations { phone, name? }
 *        -> { conversationId, visitorToken, knownName }
 *   GET  /api/public/live-chat/conversations/:id/messages?visitorToken=
 *        -> { items, nextCursor }           (newest first)
 *   POST /api/public/live-chat/conversations/:id/messages
 *        { visitorToken, body } -> message row
 * Shapes mirror the storefront WebsiteChatWidget + backend visitor DTOs
 * (startVisitorConversation / visitorMessages / visitorSend). Message
 * direction INBOUND = this visitor, OUTBOUND = staff reply.
 *
 * Conversational start, never a form: greeting bubbles, phone is the
 * only mandatory step, name is an optional next step with Skip. The
 * name is collected before creating because this API has no profile
 * endpoint to save it afterwards. Conversation id + visitor token
 * persist in localStorage; a returning visitor goes straight to chat.
 * New messages arrive by 4s polling (paused while the tab is hidden);
 * polling also runs while the panel is closed so replies get an unread
 * badge. All copy follows the landing locale (en/bn, never mixed).
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useLanding } from '@/components/shell/useLanding';
import { ChatIcon, CloseIcon } from './BrandIcons';
import { foldBanglaDigits } from '@/lib/signup-validation';

const CONVERSATION_KEY = 'ecomate.landingChat.conversationId';
const TOKEN_KEY = 'ecomate.landingChat.visitorToken';
const SEEN_KEY = 'ecomate.landingChat.seenThroughId';
const POLL_MS = 4000;
const MAX_BODY = 4000; // backend visitorSend limit

/**
 * Enabled state survives the locale-switch remount (LandingV3 keys its
 * root by locale) so the button does not flicker out and back. Only a
 * confirmed `true` is cached; disabled/unreachable re-checks next mount.
 */
let statusConfirmedEnabled = false;

interface ChatMessage {
  id: string;
  body: string;
  /** true = sent by this visitor, false = staff reply. */
  mine: boolean;
  createdAt?: string;
  senderName?: string | null;
  pending?: boolean;
  failed?: boolean;
  attachment?: { kind: string; url: string } | null;
  hasCatalog?: boolean;
}

type Raw = Record<string, unknown>;
type StartStep = 'phone' | 'name' | 'chat';
interface IntroMessage {
  id: string;
  body: string;
  mine: boolean;
}

const COPY = {
  en: {
    open: 'Open live chat',
    close: 'Close live chat',
    title: 'Live chat',
    subtitle: 'We usually reply here',
    greeting: 'Hi! How can we help you?',
    askPhone:
      'Please share your mobile number so we can follow up if needed.',
    phonePlaceholder: 'Type your mobile number…',
    phoneLabel: 'Mobile number',
    invalidPhone: 'Please enter a valid mobile number, like 01712345678.',
    askName: 'Thanks! What should we call you? You can skip this.',
    namePlaceholder: 'Type your name (optional)…',
    nameLabel: 'Name (optional)',
    skip: 'Skip',
    welcomeBack: (name: string) =>
      `Welcome back, ${name}! How can we help?`,
    niceToMeet: (name: string) =>
      `Nice to meet you, ${name}. How can we help?`,
    noProblem: 'No problem. How can we help?',
    emptyChat: 'Send us a message and we will reply here.',
    messagePlaceholder: 'Write a message…',
    messageLabel: 'Message',
    send: 'Send',
    sending: 'Sending…',
    failed: 'Failed',
    sendError: 'Message could not be sent. Please try again.',
    startError: 'Sorry, that did not go through. Please try again.',
    loadOlder: 'Load older messages',
    unread: (count: number) => `${count} unread messages`,
    photo: 'Photo',
    voice: 'Voice message',
    video: 'Video',
    attachment: 'Attachment',
    products: 'Products',
  },
  bn: {
    open: 'লাইভ চ্যাট খুলুন',
    close: 'লাইভ চ্যাট বন্ধ করুন',
    title: 'লাইভ চ্যাট',
    subtitle: 'আমরা সাধারণত এখানেই উত্তর দিই',
    greeting: 'হ্যালো! আমরা কীভাবে আপনাকে সাহায্য করতে পারি?',
    askPhone:
      'প্রয়োজনে যোগাযোগের জন্য অনুগ্রহ করে আপনার মোবাইল নম্বরটি দিন।',
    phonePlaceholder: 'আপনার মোবাইল নম্বর লিখুন…',
    phoneLabel: 'মোবাইল নম্বর',
    invalidPhone: 'অনুগ্রহ করে সঠিক মোবাইল নম্বর দিন, যেমন 01712345678।',
    askName: 'ধন্যবাদ! আপনাকে কী নামে ডাকব? চাইলে এড়িয়ে যেতে পারেন।',
    namePlaceholder: 'আপনার নাম লিখুন (ঐচ্ছিক)…',
    nameLabel: 'নাম (ঐচ্ছিক)',
    skip: 'এড়িয়ে যান',
    welcomeBack: (name: string) =>
      `আবার স্বাগতম, ${name}! আমরা কীভাবে সাহায্য করতে পারি?`,
    niceToMeet: (name: string) =>
      `আপনার সঙ্গে পরিচিত হয়ে ভালো লাগল, ${name}। আমরা কীভাবে সাহায্য করতে পারি?`,
    noProblem: 'কোনো সমস্যা নেই। আমরা কীভাবে সাহায্য করতে পারি?',
    emptyChat: 'আমাদের বার্তা পাঠান, আমরা এখানেই উত্তর দেব।',
    messagePlaceholder: 'বার্তা লিখুন…',
    messageLabel: 'বার্তা',
    send: 'পাঠান',
    sending: 'পাঠানো হচ্ছে…',
    failed: 'পাঠানো যায়নি',
    sendError: 'বার্তা পাঠানো যায়নি। অনুগ্রহ করে আবার চেষ্টা করুন।',
    startError: 'দুঃখিত, এটি সম্পন্ন হয়নি। অনুগ্রহ করে আবার চেষ্টা করুন।',
    loadOlder: 'আগের বার্তাগুলো দেখুন',
    unread: (count: number) => `${count}টি অপঠিত বার্তা`,
    photo: 'ছবি',
    voice: 'ভয়েস বার্তা',
    video: 'ভিডিও',
    attachment: 'সংযুক্তি',
    products: 'পণ্য',
  },
} as const;

/** Same BD-mobile rule the backend enforces; returns +880 form. */
function normalizeBdPhone(input: string): string | null {
  const cleaned = foldBanglaDigits(input).replace(/[^\d+]/g, '');
  let digits = '';
  if (cleaned.startsWith('+8801') && cleaned.length === 14)
    digits = cleaned.slice(1);
  else if (cleaned.startsWith('8801') && cleaned.length === 13)
    digits = cleaned;
  else if (cleaned.startsWith('01') && cleaned.length === 11)
    digits = '880' + cleaned.slice(1);
  else if (/^1[3-9]\d{8}$/.test(cleaned)) digits = '880' + cleaned;
  const normalized = digits ? `+${digits}` : '';
  return /^\+8801[3-9]\d{8}$/.test(normalized) ? normalized : null;
}

function asRecord(value: unknown): Raw {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Raw)
    : {};
}

function normalizeMessage(input: unknown): ChatMessage | null {
  const raw = asRecord(input);
  const direction = String(raw.direction ?? raw.kind ?? raw.type ?? '')
    .toUpperCase();
  if (
    direction === 'INTERNAL_NOTE' ||
    direction === 'NOTE' ||
    raw.isNote === true
  ) {
    return null; // internal notes are never shown to visitors
  }
  const body =
    typeof raw.body === 'string'
      ? raw.body
      : typeof raw.text === 'string'
        ? raw.text
        : '';
  const attachment = asRecord(raw.attachment);
  const catalog = asRecord(raw.catalog);
  const hasCatalog = Array.isArray(catalog.products);
  // Media / catalog messages may carry no text body — keep them so a
  // staff reply is never invisible; they render as a labelled bubble.
  if (!body && !attachment.url && !hasCatalog) return null;
  return {
    id: String(raw.id ?? raw.messageId ?? `${body}-${String(raw.createdAt ?? '')}`),
    body,
    mine:
      direction === 'INBOUND' ||
      direction === 'INCOMING' ||
      direction === 'VISITOR' ||
      direction === 'CUSTOMER',
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : undefined,
    senderName:
      typeof raw.senderName === 'string' && raw.senderName.trim()
        ? raw.senderName.trim()
        : null,
    attachment: attachment.url
      ? { kind: String(attachment.kind ?? ''), url: String(attachment.url) }
      : null,
    hasCatalog,
  };
}

async function fetchJson(
  path: string,
  init?: RequestInit,
): Promise<{ ok: boolean; status: number; data: unknown }> {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
  let data: unknown = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  return { ok: res.ok, status: res.status, data };
}

function mergeMessages(
  current: ChatMessage[],
  incoming: ChatMessage[],
): ChatMessage[] {
  const byId = new Map<string, ChatMessage>();
  for (const message of incoming) byId.set(message.id, message);
  for (const message of current) {
    if (byId.has(message.id)) continue;
    // An optimistic bubble whose text now exists server-side is the
    // same message (no clientMessageId in this API contract).
    if (
      message.pending &&
      incoming.some((m) => m.mine && m.body === message.body)
    ) {
      continue;
    }
    byId.set(message.id, message);
  }
  return [...byId.values()].sort((a, b) =>
    String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')),
  );
}

function storedConversation(): { conversationId: string; visitorToken: string } {
  try {
    return {
      conversationId: window.localStorage.getItem(CONVERSATION_KEY) || '',
      visitorToken: window.localStorage.getItem(TOKEN_KEY) || '',
    };
  } catch {
    return { conversationId: '', visitorToken: '' };
  }
}

export function MkLiveChat() {
  const { locale, branding } = useLanding();
  const t = COPY[locale];
  const brandName = branding?.siteName.trim() || 'EcoMate';

  const [enabled, setEnabled] = useState(statusConfirmedEnabled);
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<StartStep>('phone');
  const [hasConversation, setHasConversation] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [introMessages, setIntroMessages] = useState<IntroMessage[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [unread, setUnread] = useState(0);

  const pendingPhoneRef = useRef('');
  const introSeqRef = useRef(0);
  const openRef = useRef(false);
  openRef.current = open;
  const messagesRef = useRef<ChatMessage[]>([]);
  messagesRef.current = messages;
  const scrollRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  // Stick to the bottom only while the visitor is already near it, so
  // polling never yanks them away from history they are reading.
  const stickToBottomRef = useRef(true);

  // Availability gate: no dead widget when disabled / unreachable.
  useEffect(() => {
    if (statusConfirmedEnabled) {
      setEnabled(true);
      return;
    }
    let cancelled = false;
    fetchJson('/api/public/live-chat/status')
      .then(({ ok, data }) => {
        if (cancelled) return;
        const on = ok && asRecord(data).enabled === true;
        if (on) statusConfirmedEnabled = true;
        setEnabled(on);
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const clearStored = useCallback(() => {
    try {
      window.localStorage.removeItem(CONVERSATION_KEY);
      window.localStorage.removeItem(TOKEN_KEY);
      window.localStorage.removeItem(SEEN_KEY);
    } catch {
      // storage unavailable — in-memory state below still resets
    }
    setHasConversation(false);
    setStep('phone');
    setIntroMessages([]);
    setMessages([]);
    setNextCursor(null);
    setUnread(0);
  }, []);

  const markSeen = useCallback((list: ChatMessage[]) => {
    const last = list[list.length - 1];
    if (!last || last.pending) return;
    try {
      window.localStorage.setItem(SEEN_KEY, last.id);
    } catch {
      // badge baseline only; losing it is harmless
    }
    setUnread(0);
  }, []);

  const loadMessages = useCallback(
    async (cursor?: string) => {
      const { conversationId, visitorToken } = storedConversation();
      if (!conversationId || !visitorToken) return;
      const params = new URLSearchParams({ visitorToken });
      if (cursor) params.set('cursor', cursor);
      const { ok, status, data } = await fetchJson(
        `/api/public/live-chat/conversations/${encodeURIComponent(conversationId)}/messages?${params.toString()}`,
      );
      if (!ok) {
        // Token/conversation no longer valid: start over honestly
        // instead of polling a dead thread forever.
        if (status === 401 || status === 403 || status === 404) {
          clearStored();
        }
        return;
      }
      const record = asRecord(data);
      const items = Array.isArray(data)
        ? data
        : Array.isArray(record.items)
          ? record.items
          : Array.isArray(record.messages)
            ? record.messages
            : [];
      // Page is newest-first; display oldest-first, merged by id.
      const page = items
        .map(normalizeMessage)
        .filter((m): m is ChatMessage => m !== null)
        .reverse();
      setNextCursor(
        typeof record.nextCursor === 'string' ? record.nextCursor : null,
      );
      const merged = mergeMessages(messagesRef.current, page);
      setMessages(merged);
      if (!cursor) {
        if (openRef.current) {
          markSeen(merged);
        } else {
          // Unread = staff messages after the last seen id. No
          // baseline yet (first load): set it, badge nothing old.
          let seenThrough = '';
          try {
            seenThrough = window.localStorage.getItem(SEEN_KEY) || '';
          } catch {
            seenThrough = '';
          }
          if (!seenThrough) {
            markSeen(merged);
          } else {
            const at = merged.findIndex((m) => m.id === seenThrough);
            const after = at >= 0 ? merged.slice(at + 1) : merged;
            setUnread(after.filter((m) => !m.mine).length);
          }
        }
      }
    },
    [clearStored, markSeen],
  );

  // Returning visitor: restore the thread, skip the conversational start.
  useEffect(() => {
    const { conversationId, visitorToken } = storedConversation();
    if (conversationId && visitorToken) {
      setHasConversation(true);
      setStep('chat');
    }
  }, []);

  // Load on open / conversation start, then poll every 4s. Polling runs
  // while closed too (unread badge) but pauses in a hidden tab.
  useEffect(() => {
    if (!enabled || !hasConversation) return;
    loadMessages().catch((err) => { console.error('Request failed:', err); });
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        loadMessages().catch((err) => { console.error('Request failed:', err); });
      }
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [enabled, hasConversation, open, loadMessages]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el && (stickToBottomRef.current || open)) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages.length, introMessages.length, step, open]);

  useEffect(() => {
    if (open) composerRef.current?.focus();
  }, [open, step]);

  if (!enabled) return null;

  const pushIntro = (body: string, mine: boolean) => {
    introSeqRef.current += 1;
    const id = `intro-${introSeqRef.current}`;
    setIntroMessages((current) => [...current, { id, body, mine }]);
  };

  const submitPhone = () => {
    const phone = normalizeBdPhone(draft);
    if (!phone) {
      setError(t.invalidPhone);
      return;
    }
    setError('');
    setDraft('');
    pendingPhoneRef.current = phone;
    pushIntro(phone, true);
    pushIntro(t.askName, false);
    setStep('name');
  };

  const startConversation = async (name?: string) => {
    if (sending) return;
    const phone = pendingPhoneRef.current;
    if (!phone) {
      setStep('phone');
      return;
    }
    const cleanName = name?.trim().slice(0, 120) || undefined;
    setSending(true);
    setError('');
    setDraft('');
    if (cleanName) pushIntro(cleanName, true);
    try {
      const created = await fetchJson('/api/public/live-chat/conversations', {
        method: 'POST',
        body: JSON.stringify(
          cleanName ? { phone, name: cleanName } : { phone },
        ),
      });
      const data = asRecord(created.data);
      const conversationId = String(data.conversationId ?? data.id ?? '');
      const visitorToken = String(data.visitorToken ?? '');
      if (!created.ok || !conversationId || !visitorToken) {
        throw new Error('create failed');
      }
      try {
        window.localStorage.setItem(CONVERSATION_KEY, conversationId);
        window.localStorage.setItem(TOKEN_KEY, visitorToken);
      } catch {
        // Chat still works for this session via the poll/send guards
        // only if storage held; without it, surface the failure below.
        if (!storedConversation().visitorToken) throw new Error('no storage');
      }
      const knownName =
        typeof data.knownName === 'string'
          ? data.knownName.trim().slice(0, 60)
          : '';
      pushIntro(
        knownName && !cleanName
          ? t.welcomeBack(knownName)
          : cleanName
            ? t.niceToMeet(cleanName)
            : t.noProblem,
        false,
      );
      setHasConversation(true);
      setStep('chat');
    } catch {
      // Stay on the name step: Send/Skip retries with the same phone.
      setError(t.startError);
      if (cleanName) setDraft(cleanName);
    } finally {
      setSending(false);
    }
  };

  const send = async () => {
    const body = draft.trim().slice(0, MAX_BODY);
    if (!body || sending) return;
    const { conversationId, visitorToken } = storedConversation();
    if (!conversationId || !visitorToken) {
      clearStored();
      return;
    }
    const optimisticId = `optimistic-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2)}`;
    setSending(true);
    setError('');
    setDraft('');
    stickToBottomRef.current = true;
    setMessages((current) => [
      ...current,
      {
        id: optimisticId,
        body,
        mine: true,
        createdAt: new Date().toISOString(),
        pending: true,
      },
    ]);
    try {
      const sent = await fetchJson(
        `/api/public/live-chat/conversations/${encodeURIComponent(conversationId)}/messages`,
        {
          method: 'POST',
          body: JSON.stringify({ visitorToken, body }),
        },
      );
      if (!sent.ok) throw new Error('send failed');
      const record = asRecord(sent.data);
      const message = normalizeMessage(record.message ?? sent.data);
      if (message) {
        setMessages((current) =>
          mergeMessages(
            current.filter((m) => m.id !== optimisticId),
            [{ ...message, mine: true }],
          ),
        );
      } else {
        await loadMessages();
      }
    } catch {
      setMessages((current) =>
        current.map((m) =>
          m.id === optimisticId ? { ...m, pending: false, failed: true } : m,
        ),
      );
      setError(t.sendError);
    } finally {
      setSending(false);
    }
  };

  const submitComposer = () => {
    if (step === 'phone') submitPhone();
    else if (step === 'name') void startConversation(draft);
    else void send();
  };

  const attachmentLabel = (kind: string): string =>
    kind === 'image'
      ? t.photo
      : kind === 'voice' || kind === 'audio'
        ? t.voice
        : kind === 'video'
          ? t.video
          : t.attachment;

  return (
    <div className="mk-livechat">
      {open && (
        <section
          className="mk-livechat-panel"
          aria-label={t.title}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setOpen(false);
          }}
        >
          <header className="mk-livechat-head">
            <div className="mk-livechat-head-text">
              <p className="mk-livechat-title">
                {brandName} · {t.title}
              </p>
              <p className="mk-livechat-subtitle" role="status">
                {t.subtitle}
              </p>
            </div>
            <button
              type="button"
              className="mk-livechat-close"
              aria-label={t.close}
              onClick={() => setOpen(false)}
            >
              <CloseIcon size={16} />
            </button>
          </header>

          <div
            ref={scrollRef}
            className="mk-livechat-body"
            onScroll={(event) => {
              const el = event.currentTarget;
              stickToBottomRef.current =
                el.scrollHeight - el.scrollTop - el.clientHeight < 80;
            }}
          >
            {nextCursor && step === 'chat' && (
              <div className="mk-livechat-older">
                <button
                  type="button"
                  onClick={() => loadMessages(nextCursor).catch((err) => { console.error('Request failed:', err); })}
                >
                  {t.loadOlder}
                </button>
              </div>
            )}
            {step === 'chat' &&
            messages.length === 0 &&
            introMessages.length === 0 ? (
              <p className="mk-livechat-empty">{t.emptyChat}</p>
            ) : (
              <ul className="mk-livechat-list" aria-live="polite">
                {(step !== 'chat' || introMessages.length > 0) && (
                  <>
                    <li className="mk-livechat-row" data-mine="false">
                      <span className="mk-livechat-bubble">{t.greeting}</span>
                    </li>
                    <li className="mk-livechat-row" data-mine="false">
                      <span className="mk-livechat-bubble">{t.askPhone}</span>
                    </li>
                  </>
                )}
                {introMessages.map((message) => (
                  <li
                    key={message.id}
                    className="mk-livechat-row"
                    data-mine={message.mine}
                  >
                    <span className="mk-livechat-bubble">{message.body}</span>
                  </li>
                ))}
                {messages.map((message) => (
                  <li
                    key={message.id}
                    className="mk-livechat-row"
                    data-mine={message.mine}
                  >
                    {!message.mine && message.senderName && (
                      <span className="mk-livechat-sender">
                        {message.senderName}
                      </span>
                    )}
                    <span
                      className="mk-livechat-bubble"
                      title={message.createdAt}
                    >
                      {message.attachment?.kind === 'image' ? (
                        <a
                          href={message.attachment.url}
                          target="_blank"
                          rel="noreferrer"
                        >
                          <img
                            src={message.attachment.url}
                            alt={t.photo}
                            loading="lazy"
                          />
                        </a>
                      ) : message.attachment ? (
                        <span className="mk-livechat-media">
                          [{attachmentLabel(message.attachment.kind)}]
                        </span>
                      ) : null}
                      {message.hasCatalog && !message.body && (
                        <span className="mk-livechat-media">[{t.products}]</span>
                      )}
                      {message.body}
                      {(message.pending || message.failed) && (
                        <span className="mk-livechat-state">
                          {message.failed ? t.failed : t.sending}
                        </span>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {error && (
            <p className="mk-livechat-error" role="alert">
              {error}
            </p>
          )}

          {step === 'name' && (
            <div className="mk-livechat-skip-row">
              <button
                type="button"
                className="mk-livechat-skip"
                disabled={sending}
                onClick={() => void startConversation()}
              >
                {t.skip}
              </button>
            </div>
          )}

          <div className="mk-livechat-composer">
            <textarea
              ref={composerRef}
              value={draft}
              rows={1}
              inputMode={step === 'phone' ? 'tel' : 'text'}
              autoComplete={
                step === 'phone' ? 'tel' : step === 'name' ? 'name' : 'off'
              }
              maxLength={step === 'chat' ? MAX_BODY : undefined}
              placeholder={
                step === 'phone'
                  ? t.phonePlaceholder
                  : step === 'name'
                    ? t.namePlaceholder
                    : t.messagePlaceholder
              }
              aria-label={
                step === 'phone'
                  ? t.phoneLabel
                  : step === 'name'
                    ? t.nameLabel
                    : t.messageLabel
              }
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  submitComposer();
                }
              }}
            />
            <button
              type="button"
              className="mk-livechat-send"
              disabled={(!draft.trim() && step !== 'name') || sending}
              onClick={submitComposer}
            >
              {t.send}
            </button>
          </div>
        </section>
      )}

      <button
        type="button"
        className="mk-livechat-btn"
        aria-label={
          open ? t.close : unread > 0 ? `${t.open} — ${t.unread(unread)}` : t.open
        }
        aria-expanded={open}
        title={t.title}
        onClick={() => {
          setOpen((value) => !value);
          if (!open) {
            stickToBottomRef.current = true;
            setUnread(0);
          }
        }}
      >
        {open ? <CloseIcon size={20} /> : <ChatIcon size={20} />}
        {!open &&
          (unread > 0 ? (
            <span className="mk-livechat-badge" aria-hidden="true">
              {unread > 9 ? '9+' : unread}
            </span>
          ) : (
            <span className="mk-livechat-dot" aria-hidden="true" />
          ))}
      </button>
    </div>
  );
}
