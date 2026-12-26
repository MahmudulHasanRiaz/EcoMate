import { useCallback, useEffect, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useAuth } from '../../auth';
import { errorMessage, loadErrorMessage, readJson } from '../../lib/api';
import { PageErrorState } from '../../components/lane-a-error';
import { humanizeKey } from '../../lib/lane-a-guards';
import { formatDateTime } from '../../lib/format';
import {
  CONSOLE_CHANNEL_LABELS,
  CONSOLE_INBOX_CHANNELS,
  channelPathSegment,
  normalizeChannels,
  normalizeConnectIntent,
  type ConsoleChannelState,
  type ConsoleInboxChannel,
} from '../../lib/console-inbox';
import { ConfirmDialog, Skeleton } from '../../components/ui';
import type { SettingsSectionProps } from './sections';

/**
 * Sales & support inbox — connect EcoMate's own Messenger, Instagram,
 * WhatsApp, TikTok and website live chat for the console Inbox
 * (/inbox). This is the easy configure surface: one card per channel,
 * Connect opens the provider approval flow from
 * POST /console-inbox/channels/:channel/connect-intent, Disconnect
 * removes a connection, and website live chat is a plain
 * enable/disable toggle. The shared provider app credentials tenants
 * connect through stay in Settings → Inbox channels.
 */

const CHANNEL_HINTS: Record<ConsoleInboxChannel, string> = {
  MESSENGER: 'Facebook Page messages for sales and support.',
  INSTAGRAM: 'Instagram direct messages.',
  WHATSAPP: 'WhatsApp Business number for sales and support chats.',
  TIKTOK: 'TikTok direct messages.',
  WEBSITE: 'Live chat widget on the EcoMate website. No provider account needed.',
};

function statusBadge(row: ConsoleChannelState): {
  tone: string;
  label: string;
} {
  if (row.connected) return { tone: 'accent', label: 'Connected' };
  if (row.channel === 'WEBSITE' && row.enabled) {
    return { tone: 'accent', label: 'Enabled' };
  }
  switch (row.status) {
    case 'error':
      return { tone: 'danger', label: 'Error' };
    case 'not_configured':
      return { tone: 'warning', label: 'Not configured' };
    case 'not_set_up':
      return { tone: 'neutral', label: 'Not set up' };
    case 'disconnected':
      return { tone: 'neutral', label: 'Disconnected' };
    default:
      return {
        tone: 'neutral',
        label: row.enabled ? 'Enabled' : 'Not connected',
      };
  }
}

export function ConsoleInboxSection({ onSaved, onError }: SettingsSectionProps) {
  const { api, session } = useAuth();
  const isSuperadmin = session?.user.role === 'SUPERADMIN';
  const [channels, setChannels] = useState<ConsoleChannelState[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [disconnectTarget, setDisconnectTarget] =
    useState<ConsoleChannelState | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const payload = await api('/console-inbox/channels').then((r) =>
        readJson<unknown>(r),
      );
      setChannels(normalizeChannels(payload));
      setLoadError(null);
    } catch (err) {
      // Local error state (not the parent banner): while the backend
      // is erroring, Connect actions must not be shown at all — the
      // audit found "Internal server error" as content beside live
      // Connect Messenger/WhatsApp buttons.
      setChannels(null);
      setLoadError(
        loadErrorMessage(err, 'Inbox channels (GET /console-inbox/channels)'),
      );
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  // Returning from the provider approval tab refreshes the cards.
  useEffect(() => {
    const onFocus = () => void load();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [load]);

  async function connect(channel: ConsoleInboxChannel) {
    setBusyKey(`connect:${channel}`);
    setNote(null);
    onError('');
    try {
      const payload = await api(
        `/console-inbox/channels/${channelPathSegment(channel)}/connect-intent`,
        { method: 'POST', body: JSON.stringify({}) },
      ).then((r) => readJson<unknown>(r));
      const intent = normalizeConnectIntent(payload);
      const url = intent.url ?? intent.connectUrl;
      if (url) {
        window.open(url, '_blank', 'noopener,noreferrer');
        setNote(
          `Approve ${CONSOLE_CHANNEL_LABELS[channel]} in the provider tab that just opened, then return here — the card refreshes automatically.`,
        );
      } else {
        setNote(
          intent.message ??
            (intent.status
              ? `${CONSOLE_CHANNEL_LABELS[channel]}: ${humanizeKey(intent.status, 'Not ready')}`
              : `${CONSOLE_CHANNEL_LABELS[channel]} connect is not ready yet. Check the app credentials in Inbox channels settings.`),
        );
      }
      await load();
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function disconnect(row: ConsoleChannelState) {
    if (!row.connectionId) return;
    setBusyKey(`disconnect:${row.connectionId}`);
    onError('');
    try {
      await api(
        `/console-inbox/channels/connections/${encodeURIComponent(row.connectionId)}`,
        { method: 'DELETE' },
      ).then((r) => readJson(r));
      setDisconnectTarget(null);
      onSaved(`${CONSOLE_CHANNEL_LABELS[row.channel]} disconnected.`);
      await load();
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function toggleWebsite(enabled: boolean) {
    setBusyKey('website');
    onError('');
    try {
      await api(
        `/console-inbox/channels/website/${enabled ? 'enable' : 'disable'}`,
        { method: 'POST', body: JSON.stringify({}) },
      ).then((r) => readJson(r));
      onSaved(
        enabled
          ? 'Website live chat enabled.'
          : 'Website live chat disabled.',
      );
      await load();
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>Sales &amp; support inbox</h2>
          <p>
            Connect EcoMate&apos;s own channels once, then answer every
            conversation from the console <Link to="/inbox">Inbox</Link>.
            Provider app credentials are managed in{' '}
            <Link
              to="/settings/$sectionId"
              params={{ sectionId: 'inbox-channels' }}
            >
              Settings → Inbox channels
            </Link>
            .
          </p>
        </div>
        <button
          type="button"
          className="button"
          onClick={() => void load()}
          disabled={loading}
        >
          Refresh
        </button>
      </div>

      {note ? (
        <div className="notice notice--success" role="status">
          {note}
        </div>
      ) : null}

      {loadError && !channels ? (
        <PageErrorState
          title="Inbox channels could not be loaded"
          message={loadError}
          onRetry={() => void load()}
        />
      ) : loading && !channels ? (
        <Skeleton rows={5} />
      ) : (
        <div className="domain-config-grid">
          {CONSOLE_INBOX_CHANNELS.map((channel) => {
            const rows = (channels ?? []).filter((c) => c.channel === channel);
            const websiteOn =
              channel === 'WEBSITE' &&
              rows.some((row) => row.enabled || row.connected);
            return (
              <div
                key={channel}
                className="inline-field"
                style={{
                  border: '1px solid var(--em-border)',
                  borderRadius: 'var(--em-radius-lg)',
                  padding: 16,
                  alignContent: 'start',
                }}
              >
                <span>{CONSOLE_CHANNEL_LABELS[channel]}</span>
                <p className="muted-note">{CHANNEL_HINTS[channel]}</p>

                {rows.map((row, index) => {
                  const badge = statusBadge(row);
                  return (
                    <div
                      key={row.connectionId ?? `${channel}-${index}`}
                      style={{ marginTop: 8 }}
                    >
                      <span className={`badge badge--${badge.tone}`}>
                        {badge.label}
                      </span>
                      {row.displayName || row.accountName ? (
                        <p className="muted-note" style={{ marginTop: 4 }}>
                          {row.displayName ?? row.accountName}
                          {row.connectedAt
                            ? ` · since ${formatDateTime(row.connectedAt)}`
                            : ''}
                        </p>
                      ) : null}
                      {row.message ? (
                        <p className="muted-note">{row.message}</p>
                      ) : null}
                      {row.lastError ? (
                        <p className="muted-note">Last error: {row.lastError}</p>
                      ) : null}
                      {row.configured === false && channel !== 'WEBSITE' ? (
                        <p className="muted-note">
                          App credentials are not configured yet — set them in{' '}
                          <Link
                            to="/settings/$sectionId"
                            params={{ sectionId: 'inbox-channels' }}
                          >
                            Inbox channels
                          </Link>
                          .
                        </p>
                      ) : null}
                      {row.connected && row.connectionId ? (
                        <div className="progress-actions">
                          <button
                            type="button"
                            className="button button--danger"
                            disabled={
                              !isSuperadmin ||
                              busyKey === `disconnect:${row.connectionId}`
                            }
                            onClick={() => setDisconnectTarget(row)}
                          >
                            Disconnect
                          </button>
                        </div>
                      ) : null}
                    </div>
                  );
                })}

                {channel === 'WEBSITE' ? (
                  <div className="domain-flags" style={{ marginTop: 12 }}>
                    <label>
                      <input
                        type="checkbox"
                        checked={websiteOn}
                        disabled={!isSuperadmin || busyKey === 'website'}
                        onChange={(event) =>
                          void toggleWebsite(event.target.checked)
                        }
                      />
                      Enable website live chat
                    </label>
                  </div>
                ) : (
                  <div className="progress-actions">
                    <button
                      type="button"
                      className="button button--accent"
                      disabled={
                        !isSuperadmin || busyKey === `connect:${channel}`
                      }
                      onClick={() => void connect(channel)}
                    >
                      {busyKey === `connect:${channel}`
                        ? 'Opening…'
                        : rows.some((row) => row.connected)
                          ? `Connect another ${CONSOLE_CHANNEL_LABELS[channel]} account`
                          : `Connect ${CONSOLE_CHANNEL_LABELS[channel]}`}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {!isSuperadmin ? (
        <p className="muted-note">
          Only a superadmin can connect or disconnect inbox channels.
        </p>
      ) : null}

      <div className="progress-actions">
        <Link to="/inbox" className="button button--primary">
          Open Inbox
        </Link>
        <Link
          to="/settings/$sectionId"
          params={{ sectionId: 'inbox-channels' }}
          className="button"
        >
          App credentials (Inbox channels)
        </Link>
      </div>

      <ConfirmDialog
        open={disconnectTarget !== null}
        title={
          disconnectTarget
            ? `Disconnect ${CONSOLE_CHANNEL_LABELS[disconnectTarget.channel]}?`
            : 'Disconnect channel?'
        }
        body="New messages from this account will stop arriving in the console Inbox. Existing conversations stay. You can reconnect any time."
        confirmLabel="Disconnect"
        danger
        busy={
          disconnectTarget?.connectionId
            ? busyKey === `disconnect:${disconnectTarget.connectionId}`
            : false
        }
        onConfirm={() => {
          if (disconnectTarget) void disconnect(disconnectTarget);
        }}
        onClose={() => setDisconnectTarget(null)}
      />
    </section>
  );
}
