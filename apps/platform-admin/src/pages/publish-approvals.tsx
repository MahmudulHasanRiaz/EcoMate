import { useEffect, useState } from 'react';
import { formatDate } from '../lib/format';
import { Link } from '@tanstack/react-router';
import { useAuth } from '../auth';
import { errorMessage, readJson } from '../lib/api';
import type { CommercialConfigView, RateCard } from '../types';
import { ConfirmDialog, ErrorNote, PageHeader, ReadOnlyNotice, Skeleton } from '../components/ui';

/**
 * Publish approvals (B5/E1, two-person rule).
 *
 * Operator drafts in the builder → what-if simulation → a DIFFERENT
 * superadmin approves here → publish. The maker can never approve
 * their own item: the server refuses with 403, and the button is
 * disabled in the UI with the reason.
 *
 * Commercial configs: approve here, then activate from the config
 * history (activation runs the cascade). Rate cards: approve & publish
 * in one step — a future effective date schedules, a past one activates.
 */
export function PublishApprovalsPage() {
  const { api, session } = useAuth();
  const [cards, setCards] = useState<RateCard[] | null>(null);
  const [configs, setConfigs] = useState<CommercialConfigView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const [confirmCard, setConfirmCard] = useState<RateCard | null>(null);
  const [confirmConfig, setConfirmConfig] =
    useState<CommercialConfigView | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    Promise.all([
      api('/pricing/rate-cards').then((r) => readJson<RateCard[]>(r)),
      api('/pricing/commercial-config').then((r) => readJson<CommercialConfigView[]>(r)),
    ])
      .then(([history, list]) => {
        if (cancelled) return;
        setCards(history);
        setConfigs(list);
        setError(null);
      })
      .catch((err) => {
        if (!cancelled) setError(errorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, reload]);

  const me = session?.user.id ?? null;
  const isSuperAdmin = session?.user.role === 'SUPERADMIN';
  const draftCards = (cards ?? []).filter((c) => c.status === 'DRAFT');
  const draftConfigs = (configs ?? []).filter((c) => c.status === 'DRAFT');

  async function approveCard(card: RateCard) {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api(`/pricing/rate-cards/${card.id}/publish`, { method: 'POST' }).then((r) =>
        readJson(r),
      );
      setNotice(`Rate card v${card.version} approved & published.`);
      setReload((n) => n + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function approveConfig(config: CommercialConfigView) {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api(`/pricing/commercial-config/${config.id}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }).then((r) => readJson(r));
      setNotice(`Commercial config v${config.version} approved. Activate it from the config history when ready.`);
      setReload((n) => n + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader
        eyebrow="Pricing"
        title="Publish approvals"
        description="A different superadmin approves every publish."
      />
      {error ? <ErrorNote message={error} /> : null}
      {!isSuperAdmin ? (
        <ReadOnlyNotice text="Read-only for your role — only a superadmin can approve a publish." />
      ) : null}
      {notice ? <p className="notice notice--success">{notice}</p> : null}
      {loading ? (
        <Skeleton />
      ) : (
        <>
          <h3 className="subhead">Rate cards awaiting approval</h3>
          {draftCards.length === 0 ? (
            <p className="muted-note">No draft rate cards. <Link className="table-link" to="/pricing/rate-cards">Draft one in Rate cards</Link>, then <Link className="table-link" to="/pricing/what-if">run What-if</Link>.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Version</th>
                    <th>Effective from</th>
                    <th>Source</th>
                    <th>Maker</th>
                    <th>Approve</th>
                  </tr>
                </thead>
                <tbody>
                  {draftCards.map((card) => {
                    const isMaker = me !== null && card.createdById === me;
                    return (
                      <tr key={card.id}>
                        <td>v{card.version}</td>
                        <td>{formatDate(card.effectiveFrom)}</td>
                        <td>{card.source}</td>
                        <td>{isMaker ? 'You' : (card.createdById ?? '—').slice(0, 8)}</td>
                        <td>
                          <button
                            type="button"
                            className="button button--primary button--sm"
                            disabled={busy || !isSuperAdmin || isMaker}
                            title={isMaker ? 'You made this card — a different superadmin must approve it.' : 'Approve & publish'}
                            onClick={() => setConfirmCard(card)}
                          >
                            Approve &amp; publish
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <h3 className="subhead">Commercial configs awaiting approval</h3>
          {draftConfigs.length === 0 ? (
            <p className="muted-note">No draft commercial configs. <Link className="table-link" to="/plans">Open Plans</Link> or <Link className="table-link" to="/pricing/what-if">run What-if</Link>.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Version</th>
                    <th>Effective from</th>
                    <th className="num">Min margin (P1)</th>
                    <th>Buffer (P2)</th>
                    <th>Maker</th>
                    <th>Approve</th>
                  </tr>
                </thead>
                <tbody>
                  {draftConfigs.map((config) => {
                    const isMaker = me !== null && config.createdById === me;
                    return (
                      <tr key={config.id}>
                        <td>v{config.version}</td>
                        <td>{formatDate(config.effectiveFrom)}</td>
                        <td>{config.minimumMarginPct}%</td>
                        <td>{config.safetyBufferPct}%</td>
                        <td>{isMaker ? 'You' : (config.createdById ?? '—').slice(0, 8)}</td>
                        <td>
                          <button
                            type="button"
                            className="button button--primary button--sm"
                            disabled={busy || !isSuperAdmin || isMaker}
                            title={isMaker ? 'You proposed this config — a different superadmin must approve it.' : 'Approve'}
                            onClick={() => setConfirmConfig(config)}
                          >
                            Approve
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {confirmCard ? (
            <ConfirmDialog
              open
              title={`Approve & publish rate card v${confirmCard.version}?`}
              body={`Effective ${formatDate(confirmCard.effectiveFrom)}. Publishing prices every meter from this card; it cannot be unpublished, only superseded by a new version.`}
              confirmLabel="Approve & publish"
              busy={busy}
              onConfirm={async () => {
                const card = confirmCard;
                setConfirmCard(null);
                await approveCard(card);
              }}
              onClose={() => setConfirmCard(null)}
            />
          ) : null}
          {confirmConfig ? (
            <ConfirmDialog
              open
              title={`Approve commercial config v${confirmConfig.version}?`}
              body={`Min margin ${confirmConfig.minimumMarginPct}% · buffer ${confirmConfig.safetyBufferPct}%. Approval alone changes no prices — activation runs the cascade.`}
              confirmLabel="Approve"
              busy={busy}
              onConfirm={async () => {
                const config = confirmConfig;
                setConfirmConfig(null);
                await approveConfig(config);
              }}
              onClose={() => setConfirmConfig(null)}
            />
          ) : null}
        </>
      )}
    </>
  );
}
