import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { Link } from '@tanstack/react-router';
import { MessagesSquare, Plus, RefreshCw, Send } from 'lucide-react';
import { useAuth } from '../auth';
import { errorMessage, loadErrorMessage, readJson } from '../lib/api';
import { CustomerAvatar } from '../components/customer-avatar';
import { PageErrorState } from '../components/lane-a-error';
import { humanizeKey } from '../lib/lane-a-guards';
import { formatDateTime } from '../lib/format';
import {
  CONSOLE_CHANNEL_LABELS,
  CONSOLE_CONVERSATION_STATUSES,
  CONSOLE_INBOX_CHANNELS,
  conversationIdFrom,
  conversationPageMeta,
  conversationStatusLabel,
  normalizeConversation,
  normalizeConversations,
  normalizeMessages,
  normalizeOverview,
  normalizeStaffCandidates,
  unwrapObject,
  type ConsoleConversation,
  type ConsoleInboxOverview,
  type ConsoleMessage,
  type ConsoleStaffCandidate,
} from '../lib/console-inbox';
import {
  EmptyState,
  ErrorNote,
  Modal,
  PageHeader,
  Skeleton,
} from '../components/ui';

/**
 * Console sales & support inbox — one workspace for EcoMate's own
 * Messenger / Instagram / WhatsApp / TikTok / website live-chat
 * conversations. Talks to platform-api `/console-inbox/*` only;
 * channel connect/disconnect lives in Settings → Sales & support
 * inbox. No WebSocket endpoint exists for the console inbox yet
 * (platform-api proxies HTTP only), so refresh is a 5s poll with
 * failure backoff + a visible stale banner, paused while hidden.
 */

const POLL_MS = 5000;

const channelBadgeTone: Record<string, string> = {
  MESSENGER: 'info',
  INSTAGRAM: 'accent',
  WHATSAPP: 'success',
  TIKTOK: 'neutral',
  WEBSITE: 'warning',
};

function channelLabel(channel: string): string {
  return (
    CONSOLE_CHANNEL_LABELS[channel as keyof typeof CONSOLE_CHANNEL_LABELS] ??
    humanizeKey(channel, 'Channel')
  );
}

const listItemStyle = (active: boolean): CSSProperties => ({
  display: 'block',
  width: '100%',
  textAlign: 'left',
  padding: '10px 12px',
  border: 'none',
  borderBottom: '1px solid var(--em-border)',
  borderRadius: 0,
  background: active ? 'var(--em-accent-soft)' : 'transparent',
  color: 'var(--em-text)',
  cursor: 'pointer',
});

const bubbleStyle = (kind: string): CSSProperties => ({
  maxWidth: '78%',
  padding: '8px 12px',
  borderRadius: 'var(--em-radius-lg)',
  border: '1px solid var(--em-border)',
  background:
    kind === 'inbound'
      ? 'var(--em-surface-muted)'
      : kind === 'note'
        ? 'var(--em-warning-bg)'
        : 'var(--em-accent-soft)',
  color: 'var(--em-text)',
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
  fontSize: 14,
  lineHeight: 1.45,
});

export function InboxPage() {
  const { api } = useAuth();
  const [overview, setOverview] = useState<ConsoleInboxOverview | null>(null);
  const [conversations, setConversations] = useState<ConsoleConversation[]>(
    [],
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [channel, setChannel] = useState('');

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ConsoleConversation | null>(null);
  const [messages, setMessages] = useState<ConsoleMessage[]>([]);
  const [threadLoading, setThreadLoading] = useState(false);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [patching, setPatching] = useState(false);

  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [listTotal, setListTotal] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [staff, setStaff] = useState<ConsoleStaffCandidate[]>([]);
  const [staleError, setStaleError] = useState<string | null>(null);
  const pollFailuresRef = useRef(0);
  const pollTickRef = useRef(0);

  const [newOpen, setNewOpen] = useState(false);
  const [newPhone, setNewPhone] = useState('');
  const [newTemplate, setNewTemplate] = useState('');
  const [starting, setStarting] = useState(false);

  const [narrow, setNarrow] = useState(
    () =>
      typeof window !== 'undefined' &&
      window.matchMedia('(max-width: 860px)').matches,
  );
  useEffect(() => {
    const query = window.matchMedia('(max-width: 860px)');
    const onChange = () => setNarrow(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);

  const threadEndRef = useRef<HTMLDivElement | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;

  const loadList = useCallback(
    async (quiet = false) => {
      const params = new URLSearchParams();
      if (status) params.set('status', status);
      if (channel) params.set('channel', channel);
      if (search) params.set('search', search);
      params.set('limit', '50');
      const query = params.toString();
      // Overview counts change slowly: fetch on manual loads and every
      // 6th poll (~30s), not on every 5s tick.
      pollTickRef.current += 1;
      const wantOverview = !quiet || pollTickRef.current % 6 === 0;
      try {
        const [listResult, overviewResult] = await Promise.allSettled([
          api(`/console-inbox/conversations?${query}`).then((r) =>
            readJson<unknown>(r),
          ),
          wantOverview
            ? api('/console-inbox/overview').then((r) => readJson<unknown>(r))
            : Promise.resolve(null),
        ]);
        if (listResult.status === 'rejected') throw listResult.reason;
        const page = normalizeConversations(listResult.value);
        const meta = conversationPageMeta(listResult.value);
        setListTotal(meta.total);
        if (quiet) {
          // Poll refreshes the first page; keep any extra pages the
          // operator already loaded instead of dropping them every 5s.
          setConversations((current) => {
            const seen = new Set(page.map((c) => c.id));
            const extras = current.filter((c) => !seen.has(c.id));
            return extras.length > 0 ? [...page, ...extras] : page;
          });
          // Cursor stays valid only while extras are kept; if the
          // first page now covers everything, adopt the fresh cursor.
          setNextCursor((current) => current ?? meta.nextCursor);
        } else {
          setConversations(page);
          setNextCursor(meta.nextCursor);
        }
        if (overviewResult.status === 'fulfilled' && overviewResult.value) {
          setOverview(normalizeOverview(overviewResult.value));
        }
        if (overviewResult.status === 'rejected') {
          setStaleError(
            `Inbox counts could not be refreshed: ${errorMessage(overviewResult.reason)}`,
          );
        } else {
          setStaleError(null);
        }
        pollFailuresRef.current = 0;
        if (!quiet) setError(null);
      } catch (err) {
        pollFailuresRef.current += 1;
        if (quiet) {
          setStaleError(
            `Live updates are failing — showing the last loaded inbox. ${errorMessage(err)}`,
          );
        } else {
          setError(
            loadErrorMessage(
              err,
              'Inbox conversations',
            ),
          );
        }
      } finally {
        setLoading(false);
      }
    },
    [api, status, channel, search],
  );

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const params = new URLSearchParams();
      if (status) params.set('status', status);
      if (channel) params.set('channel', channel);
      if (search) params.set('search', search);
      params.set('limit', '50');
      params.set('cursor', nextCursor);
      const payload = await api(
        `/console-inbox/conversations?${params.toString()}`,
      ).then((r) => readJson<unknown>(r));
      const page = normalizeConversations(payload);
      const meta = conversationPageMeta(payload);
      setConversations((current) => {
        const seen = new Set(current.map((c) => c.id));
        return [...current, ...page.filter((c) => !seen.has(c.id))];
      });
      setNextCursor(meta.nextCursor);
      if (meta.total !== null) setListTotal(meta.total);
    } catch (err) {
      setStaleError(
        `More conversations could not be loaded: ${errorMessage(err)}`,
      );
    } finally {
      setLoadingMore(false);
    }
  }, [api, status, channel, search, nextCursor, loadingMore]);

  const loadThread = useCallback(
    async (id: string, quiet = false) => {
      if (!quiet) setThreadLoading(true);
      try {
        const [detailPayload, messagesPayload] = await Promise.all([
          api(`/console-inbox/conversations/${encodeURIComponent(id)}`).then(
            (r) => readJson<unknown>(r),
          ),
          api(
            `/console-inbox/conversations/${encodeURIComponent(id)}/messages`,
          ).then((r) => readJson<unknown>(r)),
        ]);
        if (selectedIdRef.current !== id) return;
        const rawDetail = unwrapObject(detailPayload, ['conversation']);
        setDetail(normalizeConversation(rawDetail));
        const fromMessages = normalizeMessages(messagesPayload);
        // Some detail payloads embed the thread; prefer the messages
        // endpoint, fall back to embedded messages when it is empty.
        setMessages(
          fromMessages.length > 0
            ? fromMessages
            : normalizeMessages(rawDetail.messages ?? []),
        );
        if (!quiet) setError(null);
        setStaleError(null);
      } catch (err) {
        if (quiet) {
          setStaleError(
            `This conversation could not be refreshed. ${errorMessage(err)}`,
          );
        } else {
          setError(errorMessage(err));
        }
      } finally {
        if (!quiet) setThreadLoading(false);
      }
    },
    [api],
  );

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    api('/console-inbox/staff-candidates')
      .then((r) => readJson<unknown>(r))
      .then((payload) => setStaff(normalizeStaffCandidates(payload)))
      .catch((err) => {
        setStaff([]);
        setStaleError(
          `Assignee list could not be loaded: ${errorMessage(err)}`,
        );
      });
  }, [api]);

  // 5s poll: list + open thread, skipped while the tab is hidden.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      // Back off while polls keep failing (skip up to 11 of 12 ticks).
      const failures = pollFailuresRef.current;
      if (failures > 0 && pollTickRef.current % Math.min(12, failures + 1) !== 0) return;
      void loadList(true);
      const id = selectedIdRef.current;
      if (id) void loadThread(id, true);
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [loadList, loadThread]);

  // Keep the newest message in view when the thread grows.
  const messageCount = messages.length;
  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ block: 'nearest' });
  }, [messageCount, selectedId]);

  const selected = useMemo(
    () =>
      detail && detail.id === selectedId
        ? detail
        : (conversations.find((c) => c.id === selectedId) ?? null),
    [detail, conversations, selectedId],
  );

  function openConversation(id: string) {
    setSelectedId(id);
    setDetail(null);
    setMessages([]);
    setDraft('');
    void loadThread(id);
    // Opening a thread clears its unread count (tenant PATCH contract).
    void api(`/console-inbox/conversations/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ markRead: true }),
    })
      .then((r) => readJson(r))
      .then(() => {
        setConversations((current) =>
          current.map((c) => (c.id === id ? { ...c, unreadCount: 0 } : c)),
        );
      })
      .catch((err) => {
        setStaleError(
          `Marking this conversation read failed — its unread badge may be wrong. ${errorMessage(err)}`,
        );
      });
  }

  async function patchConversation(body: Record<string, unknown>) {
    if (!selectedId) return;
    setPatching(true);
    setError(null);
    try {
      const payload = await api(
        `/console-inbox/conversations/${encodeURIComponent(selectedId)}`,
        { method: 'PATCH', body: JSON.stringify(body) },
      ).then((r) => readJson<unknown>(r));
      const updated = normalizeConversation(
        unwrapObject(payload, ['conversation']),
      );
      if (updated.id) setDetail(updated);
      await loadList(true);
      if (!updated.id) await loadThread(selectedId, true);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPatching(false);
    }
  }

  async function sendReply() {
    const body = draft.trim();
    if (!selectedId || !body || sending) return;
    setSending(true);
    setError(null);
    try {
      // Tenant DTO: { body, direction } — direction is required.
      await api(
        `/console-inbox/conversations/${encodeURIComponent(selectedId)}/messages`,
        {
          method: 'POST',
          body: JSON.stringify({ body, direction: 'OUTBOUND' }),
        },
      ).then((r) => readJson(r));
      setDraft('');
      await loadThread(selectedId, true);
      void loadList(true);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSending(false);
    }
  }

  async function startConversation() {
    const phone = newPhone.trim();
    if (!phone || starting) return;
    setStarting(true);
    setError(null);
    try {
      const payload = await api('/console-inbox/conversations/start', {
        method: 'POST',
        body: JSON.stringify({
          phone,
          ...(newTemplate.trim()
            ? { templateName: newTemplate.trim() }
            : {}),
        }),
      }).then((r) => readJson<unknown>(r));
      setNewOpen(false);
      setNewPhone('');
      setNewTemplate('');
      setNotice('WhatsApp conversation started.');
      await loadList(true);
      const id = conversationIdFrom(payload);
      if (id) openConversation(id);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setStarting(false);
    }
  }

  // Backend-error state: with nothing loaded, the two empty workspace
  // boxes + "Connect a channel / New WhatsApp chat" actions are
  // replaced by one real error state with Retry (2026-12-26 audit).
  const loadFailed = Boolean(error) && conversations.length === 0 && !loading;

  const unreadTotal =
    overview?.unreadCount ??
    conversations.reduce((sum, c) => sum + c.unreadCount, 0);

  return (
    <>
      <PageHeader
        title="Inbox"
        description="Sales and support conversations across Messenger, Instagram, WhatsApp, TikTok and website live chat."
        actions={
          <>
            <button
              type="button"
              className="button"
              onClick={() => {
                void loadList();
                if (selectedId) void loadThread(selectedId, true);
              }}
            >
              <RefreshCw size={15} aria-hidden="true" /> Refresh
            </button>
            {!loadFailed ? (
              <button
                type="button"
                className="button button--primary"
                onClick={() => setNewOpen(true)}
              >
                <Plus size={15} aria-hidden="true" /> New WhatsApp chat
              </button>
            ) : null}
          </>
        }
      />

      {error ? <ErrorNote message={error} onRetry={() => void loadList()} /> : null}
      {staleError ? (
        <p className="notice notice--warning" role="alert">{staleError}</p>
      ) : null}
      {notice ? (
        <div className="notice notice--success" role="status">
          {notice}
        </div>
      ) : null}

      {loadFailed ? (
        <PageErrorState
          title="Inbox could not be loaded"
          message={error}
          onRetry={() => void loadList()}
        />
      ) : (
        <>
      <p className="muted-note" style={{ marginBottom: 12 }}>
        {overview?.openCount !== undefined
          ? `${overview.openCount} open · `
          : ''}
        {unreadTotal} unread
        {overview?.totalConversations !== undefined
          ? ` · ${overview.totalConversations} total`
          : ''}{' '}
        · Channels are connected in{' '}
        <Link to="/settings/$sectionId" params={{ sectionId: 'console-inbox' }}>
          Settings → Sales &amp; support inbox
        </Link>
        .
      </p>

      <div className="toolbar">
        <form
          className="toolbar-search"
          onSubmit={(event) => {
            event.preventDefault();
            setSearch(searchInput.trim());
          }}
        >
          <input
            value={searchInput}
            onChange={(event) => {
              setSearchInput(event.target.value);
              if (event.target.value.trim() === '' && search !== '') {
                setSearch('');
              }
            }}
            placeholder="Name, phone, or message…"
            aria-label="Search conversations"
          />
          <button type="submit" className="button">
            Search
          </button>
        </form>
        <label className="toolbar-filter">
          <span>Status</span>
          <select
            value={status}
            onChange={(event) => setStatus(event.target.value)}
            aria-label="Conversation status filter"
          >
            <option value="">All statuses</option>
            {CONSOLE_CONVERSATION_STATUSES.map((value) => (
              <option key={value} value={value}>
                {conversationStatusLabel(value)}
              </option>
            ))}
          </select>
        </label>
        <label className="toolbar-filter">
          <span>Channel</span>
          <select
            value={channel}
            onChange={(event) => setChannel(event.target.value)}
            aria-label="Conversation channel filter"
          >
            <option value="">All channels</option>
            {CONSOLE_INBOX_CHANNELS.map((value) => (
              <option key={value} value={value}>
                {CONSOLE_CHANNEL_LABELS[value]}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div
        style={{
          display: 'flex',
          gap: 16,
          alignItems: 'flex-start',
          flexWrap: 'wrap',
        }}
      >
        {(!narrow || !selectedId) && (
          <section
            className="card"
            style={{
              flex: '0 1 340px',
              minWidth: 260,
              width: narrow ? '100%' : undefined,
              padding: 0,
              overflow: 'hidden',
            }}
            aria-label="Conversations"
          >
            {loading && conversations.length === 0 ? (
              <div style={{ padding: 16 }}>
                <Skeleton rows={5} />
              </div>
            ) : conversations.length === 0 ? (
              <EmptyState icon={MessagesSquare} title="No conversations">
                <p>
                  Nothing matches yet. Connect a channel in Settings, or
                  start a WhatsApp chat by number.
                </p>
              </EmptyState>
            ) : (
              <div style={{ maxHeight: '68vh', overflowY: 'auto' }}>
                {conversations.map((conversation) => (
                  <button
                    key={conversation.id}
                    type="button"
                    style={listItemStyle(conversation.id === selectedId)}
                    onClick={() => openConversation(conversation.id)}
                    aria-current={
                      conversation.id === selectedId ? 'true' : undefined
                    }
                  >
                    <span
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                      }}
                    >
                      <CustomerAvatar
                        name={conversation.customerName}
                        profilePictureUrl={conversation.customerProfilePictureUrl}
                        avatarSeed={conversation.customerAvatarSeed ?? conversation.id}
                        size={34}
                      />
                      <strong
                        style={{
                          flex: 1,
                          minWidth: 0,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          fontSize: 14,
                        }}
                      >
                        {conversation.customerName}
                      </strong>
                      {conversation.unreadCount > 0 ? (
                        <span className="badge badge--accent">
                          {conversation.unreadCount} unread
                        </span>
                      ) : null}
                    </span>
                    <span
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        marginTop: 4,
                        flexWrap: 'wrap',
                      }}
                    >
                      <span
                        className={`badge badge--${channelBadgeTone[conversation.channel.toUpperCase()] ?? 'neutral'}`}
                      >
                        {channelLabel(conversation.channel.toUpperCase())}
                      </span>
                      <span className="badge badge--neutral">
                        {conversationStatusLabel(conversation.status)}
                      </span>
                      {conversation.assigneeName ? (
                        <span className="muted-note">
                          {conversation.assigneeName}
                        </span>
                      ) : null}
                    </span>
                    {conversation.lastMessagePreview ? (
                      <span
                        className="muted-note"
                        style={{
                          display: 'block',
                          marginTop: 4,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {conversation.lastMessagePreview}
                      </span>
                    ) : null}
                    {conversation.lastMessageAt ? (
                      <span
                        className="muted-note"
                        style={{ display: 'block', marginTop: 2 }}
                      >
                        {formatDateTime(conversation.lastMessageAt)}
                      </span>
                    ) : null}
                  </button>
                ))}
                {nextCursor ? (
                  <button
                    type="button"
                    className="button button--ghost"
                    style={{ width: '100%', margin: '8px 0' }}
                    disabled={loadingMore}
                    onClick={() => void loadMore()}
                  >
                    {loadingMore
                      ? 'Loading…'
                      : listTotal !== null
                        ? `Load more (${conversations.length} of ${listTotal})`
                        : 'Load more'}
                  </button>
                ) : null}
              </div>
            )}
          </section>
        )}

        <section
          className="card"
          style={{
            flex: '1 1 420px',
            minWidth: 0,
            width: narrow ? '100%' : undefined,
            display: narrow && !selectedId ? 'none' : undefined,
          }}
          aria-label="Conversation thread"
        >
          {!selected ? (
            <EmptyState icon={MessagesSquare} title="Select a conversation">
              <p>Pick a conversation on the left to read and reply.</p>
            </EmptyState>
          ) : (
            <>
              <div className="card-head">
                <CustomerAvatar
                  name={selected.customerName}
                  profilePictureUrl={selected.customerProfilePictureUrl}
                  avatarSeed={selected.customerAvatarSeed ?? selected.id}
                  size={40}
                />
                <div style={{ minWidth: 0, flex: 1 }}>
                  <h2 style={{ margin: 0 }}>{selected.customerName}</h2>
                  <p className="muted-note" style={{ marginTop: 4 }}>
                    {channelLabel(selected.channel.toUpperCase())}
                    {selected.accountName ? ` · ${selected.accountName}` : ''}
                    {selected.customerPhone
                      ? ` · ${selected.customerPhone}`
                      : ''}
                  </p>
                </div>
                {narrow ? (
                  <button
                    type="button"
                    className="button button--ghost button--sm"
                    onClick={() => setSelectedId(null)}
                  >
                    Back
                  </button>
                ) : null}
              </div>

              <div
                style={{
                  display: 'flex',
                  gap: 12,
                  flexWrap: 'wrap',
                  marginBottom: 12,
                }}
              >
                <label className="toolbar-filter">
                  <span>Status</span>
                  <select
                    value={selected.status.toUpperCase()}
                    disabled={patching}
                    onChange={(event) =>
                      void patchConversation({ status: event.target.value })
                    }
                    aria-label="Conversation status"
                  >
                    {CONSOLE_CONVERSATION_STATUSES.map((value) => (
                      <option key={value} value={value}>
                        {conversationStatusLabel(value)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="toolbar-filter">
                  <span>Assigned to</span>
                  <select
                    value={selected.assigneeId ?? ''}
                    disabled={patching}
                    onChange={(event) =>
                      void patchConversation({
                        assignedToUserId: event.target.value || null,
                      })
                    }
                    aria-label="Assign conversation"
                  >
                    <option value="">Unassigned</option>
                    {staff.map((candidate) => (
                      <option key={candidate.id} value={candidate.id}>
                        {candidate.name}
                        {candidate.email ? ` (${candidate.email})` : ''}
                      </option>
                    ))}
                    {selected.assigneeId &&
                    !staff.some((c) => c.id === selected.assigneeId) ? (
                      <option value={selected.assigneeId}>
                        {selected.assigneeName ?? 'Current assignee'}
                      </option>
                    ) : null}
                  </select>
                </label>
              </div>

              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                  maxHeight: '52vh',
                  overflowY: 'auto',
                  padding: '4px 2px',
                }}
                aria-live="polite"
              >
                {threadLoading && messages.length === 0 ? (
                  <Skeleton rows={4} />
                ) : messages.length === 0 ? (
                  <p className="muted-note">No messages yet.</p>
                ) : (
                  messages.map((message) => (
                    <div
                      key={message.id || `${message.createdAt}-${message.body}`}
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems:
                          message.kind === 'inbound'
                            ? 'flex-start'
                            : 'flex-end',
                        gap: 2,
                      }}
                    >
                      <div style={bubbleStyle(message.kind)}>
                        {message.kind === 'note' ? (
                          <strong style={{ display: 'block', fontSize: 12 }}>
                            Internal note
                          </strong>
                        ) : null}
                        {message.body}
                        {message.attachment ? (
                          <span style={{ display: 'block', marginTop: 6 }}>
                            <a
                              href={message.attachment.url}
                              target="_blank"
                              rel="noreferrer"
                            >
                              {message.attachment.name ??
                                `${message.attachment.kind || 'Attachment'}`}
                            </a>
                          </span>
                        ) : null}
                      </div>
                      <span className="muted-note">
                        {message.senderName ? `${message.senderName} · ` : ''}
                        {message.createdAt
                          ? formatDateTime(message.createdAt)
                          : ''}
                        {message.status?.toUpperCase() === 'FAILED'
                          ? ` · Failed${message.lastError ? `: ${message.lastError}` : ''}`
                          : ''}
                      </span>
                    </div>
                  ))
                )}
                <div ref={threadEndRef} />
              </div>

              <form
                style={{
                  display: 'flex',
                  gap: 8,
                  marginTop: 12,
                  alignItems: 'flex-end',
                }}
                onSubmit={(event) => {
                  event.preventDefault();
                  void sendReply();
                }}
              >
                <label className="inline-field" style={{ flex: 1 }}>
                  <span>Reply</span>
                  <textarea
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (
                        event.key === 'Enter' &&
                        (event.metaKey || event.ctrlKey)
                      ) {
                        event.preventDefault();
                        void sendReply();
                      }
                    }}
                    placeholder="Write a reply… (Ctrl+Enter to send)"
                    aria-label="Reply message"
                    rows={3}
                  />
                </label>
                <button
                  type="submit"
                  className="button button--accent"
                  disabled={sending || draft.trim().length === 0}
                >
                  <Send size={15} aria-hidden="true" />
                  {sending ? 'Sending…' : 'Send'}
                </button>
              </form>
            </>
          )}
        </section>
      </div>

        </>
      )}

      <Modal
        open={newOpen}
        title="New WhatsApp conversation"
        onClose={() => setNewOpen(false)}
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void startConversation();
          }}
        >
          <label className="inline-field">
            <span>WhatsApp number</span>
            <input
              value={newPhone}
              onChange={(event) => setNewPhone(event.target.value)}
              placeholder="+8801XXXXXXXXX"
              aria-label="WhatsApp number"
              autoComplete="tel"
              required
            />
          </label>
          <label className="inline-field" style={{ marginTop: 12 }}>
            <span>Template name (optional)</span>
            <input
              value={newTemplate}
              onChange={(event) => setNewTemplate(event.target.value)}
              placeholder="Approved template, if starting outside the 24h window"
              aria-label="WhatsApp template name"
              autoComplete="off"
            />
          </label>
          <p className="muted-note" style={{ marginTop: 8 }}>
            WhatsApp must be connected first (Settings → Sales &amp; support
            inbox). Outside the 24-hour window WhatsApp requires an approved
            template.
          </p>
          <div className="progress-actions">
            <button
              type="button"
              className="button"
              onClick={() => setNewOpen(false)}
              disabled={starting}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="button button--accent"
              disabled={starting || newPhone.trim().length === 0}
            >
              {starting ? 'Starting…' : 'Start conversation'}
            </button>
          </div>
        </form>
      </Modal>
    </>
  );
}
