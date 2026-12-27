import { useEffect, useState } from 'react';
import { useAuth } from '../auth';
import { errorMessage, readJson } from '../lib/api';
import { formatMoney2dp } from '../lib/pricing';
import { formatDate, formatStatus } from '../lib/format';
import {
  firstValidRateDate,
  METER_DEFS,
  METER_LABELS,
  rateChangeNotice,
  toDhakaDateInput,
} from '../lib/pricing-console';
import type { BasketOverview, RateCard } from '../types';
import { ConfirmDialog, ErrorNote, PageHeader, ReadOnlyNotice, Skeleton } from '../components/ui';

/**
 * Rate cards (B2) + provider basket (B2) + basket reminders (D2b).
 *
 * A card is a dated snapshot of unit costs. Versions are never edited:
 * a new cost picture is a new version. Publishing is the two-person
 * step (B5): the maker cannot publish their own card — a different
 * superadmin approves it. All rates are EXAMPLE/placeholder until the
 * first measured card + Boss approval (G5); publishing a card never
 * publishes a price to any customer.
 *
 * E2: the effective date defaults to the next month boundary, and the
 * notice under the picker states the 30-day / new-purchases-only rule.
 */
export function RateCardsPage() {
  const { api, session } = useAuth();
  const [cards, setCards] = useState<RateCard[] | null>(null);
  const [basket, setBasket] = useState<BasketOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);

  const [effectiveFrom, setEffectiveFrom] = useState(() =>
    toDhakaDateInput(firstValidRateDate()),
  );
  const [source, setSource] = useState('ASSUMPTION');
  // No example figure prefilled as if real (cycle-13/16).
  const [costs, setCosts] = useState<Record<string, string>>({});
  const [confirmReminders, setConfirmReminders] = useState(false);
  const [confirmPublish, setConfirmPublish] = useState<RateCard | null>(null);
  const [recipientCount, setRecipientCount] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    Promise.all([
      api('/pricing/rate-cards').then((r) => readJson<RateCard[]>(r)),
      api('/pricing/basket').then((r) => readJson<BasketOverview>(r)),
    ])
      .then(([history, overview]) => {
        if (cancelled) return;
        setCards(history);
        setBasket(overview);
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

  const noticeForDate = rateChangeNotice(
    `${effectiveFrom}T00:00:00+06:00`,
  );
  // Draft guard: every meter priced (≥0, filled) and the effective
  // date satisfies the 30-day month-boundary rule it prints.
  const filledMeters = METER_DEFS.filter((m) => {
    const raw = costs[m.key];
    return raw !== undefined && raw.trim() !== '' && Number.isFinite(Number(raw)) && Number(raw) >= 0;
  }).length;
  const draftValid = filledMeters === METER_DEFS.length && noticeForDate.ok;
  const me = session?.user.id ?? null;
  const isSuperAdmin = session?.user.role === 'SUPERADMIN';

  async function createCard(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    const entries = METER_DEFS.filter((m) => {
      const value = Number(costs[m.key]);
      return costs[m.key] !== undefined && costs[m.key] !== '' && Number.isFinite(value) && value > 0;
    }).map((m) => ({ meterKey: m.key, unitCost: Number(costs[m.key]) }));
    if (!draftValid) {
      setError(
        filledMeters < METER_DEFS.length
          ? `Price every meter first (${filledMeters} of ${METER_DEFS.length} filled).`
          : noticeForDate.text,
      );
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api('/pricing/rate-cards', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          effectiveFrom: `${effectiveFrom}T00:00:00+06:00`,
          source,
          entries,
        }),
      }).then((r) => readJson(r));
      setNotice('Rate card drafted. A different superadmin must approve it before it takes effect.');
      setReload((n) => n + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function publishCard(card: RateCard) {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api(`/pricing/rate-cards/${card.id}/publish`, { method: 'POST' }).then((r) =>
        readJson(r),
      );
      setNotice(`Rate card v${card.version} published.`);
      setReload((n) => n + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function openRemindersConfirm() {
    setRecipientCount(null);
    setConfirmReminders(true);
    try {
      const page = await api('/users?page=1&limit=100').then((r) =>
        readJson<{ data?: { role?: string; status?: string }[] }>(r),
      );
      const rows = Array.isArray(page?.data) ? page.data : [];
      setRecipientCount(
        rows.filter(
          (u) => u.role === 'SUPERADMIN' && (u.status ?? 'ACTIVE') === 'ACTIVE',
        ).length,
      );
    } catch {
      setRecipientCount(null);
    }
  }

  async function sendReminders() {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api('/pricing/basket/remind', { method: 'POST' }).then((r) =>
        readJson<{ stale: string[]; emailedTo: string[]; delivered: boolean; failures: string[] }>(r),
      );
      if (result.stale.length === 0) {
        setNotice('Nothing is stale — no reminder sent.');
      } else if (result.delivered) {
        setNotice(`Reminder sent to ${result.emailedTo.join(', ')} for: ${result.stale.join(', ')}.`);
      } else {
        setError(`Reminder could not be delivered: ${result.failures.join('; ')}`);
      }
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
        title="Rate cards"
        description="Example figures until the first measured card."
      />
      <p className="notice notice--warning example-banner" role="note">
        EXAMPLE figures — not measured yet. Publishing a card never
        publishes a price to any customer.
      </p>
      {error ? <ErrorNote message={error} /> : null}
      {!isSuperAdmin ? (
        <ReadOnlyNotice text="Read-only for your role — only a superadmin can draft or publish rate cards." />
      ) : null}
      {notice ? <p className="notice notice--success">{notice}</p> : null}
      {loading ? (
        <Skeleton />
      ) : (
        <>
          <h3 className="subhead">New version</h3>
          <form onSubmit={createCard}>
            <div className="inline-form">
              <label>
                Effective from
                <input
                  type="date"
                  value={effectiveFrom}
                  onChange={(event) => setEffectiveFrom(event.target.value)}
                  required
                />
              </label>
              <label>
                Source
                <select value={source} onChange={(event) => setSource(event.target.value)}>
                  <option value="ASSUMPTION">Assumption</option>
                  <option value="MEDIAN_BASKET">Median basket</option>
                  <option value="MEASURED">Measured</option>
                  <option value="VENDOR_INVOICE">Vendor invoice</option>
                </select>
              </label>
            </div>
            <p className="muted-note">{noticeForDate.text}</p>
            <div className="inline-form">
              {METER_DEFS.map((meter) => (
                <label key={meter.key}>
                  {meter.label} — unit cost (BDT)
                  <input
                    type="number"
                    min={0}
                    step="0.000001"
                    value={costs[meter.key] ?? ''}
                    onChange={(event) =>
                      setCosts({ ...costs, [meter.key]: event.target.value })
                    }
                    placeholder="—"
                  />
                </label>
              ))}
            </div>
            <div className="button-row">
              <button
                type="submit"
                className="button button--primary button--sm"
                disabled={busy || !isSuperAdmin || !draftValid}
                title={
                  draftValid
                    ? undefined
                    : filledMeters < METER_DEFS.length
                      ? `Price every meter first (${filledMeters} of ${METER_DEFS.length})`
                      : 'Effective date needs 30 days’ notice at a month boundary'
                }
              >
                {`Draft new version (${filledMeters}/${METER_DEFS.length} meters)`}
              </button>
            </div>
          </form>

          <h3 className="subhead">History</h3>
          {(cards ?? []).length === 0 ? (
            <p className="muted-note">No rate cards yet. Draft the first version above.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Version</th>
                    <th>Status</th>
                    <th>Effective from</th>
                    <th>Source</th>
                    <th>Meters</th>
                    <th>Maker</th>
                    <th>Publish</th>
                  </tr>
                </thead>
                <tbody>
                  {(cards ?? []).map((card) => {
                    const isMaker = me !== null && card.createdById === me;
                    return (
                      <tr key={card.id}>
                        <td>v{card.version}</td>
                        <td>{formatStatus(card.status)}</td>
                        <td>{formatDate(card.effectiveFrom)}</td>
                        <td>{card.source}</td>
                        <td>
                          {card.entries
                            .map((e) => `${METER_LABELS[e.meterKey] ?? e.meterKey}: ${formatMoney2dp(e.unitCost)}`)
                            .join(' · ')}
                        </td>
                        <td>{isMaker ? 'You' : (card.createdById ?? '—').slice(0, 8)}</td>
                        <td>
                          {card.status === 'DRAFT' ? (
                            <button
                              type="button"
                              className="button button--sm"
                              disabled={busy || !isSuperAdmin || isMaker}
                              title={isMaker ? 'The maker cannot publish their own card — a different superadmin must approve it.' : 'Approve & publish'}
                              onClick={() => setConfirmPublish(card)}
                            >
                              Approve &amp; publish
                            </button>
                          ) : (
                            '—'
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <h3 className="subhead">Provider basket</h3>
          <p className="muted-note">
            The targeted infrastructure cost is the median of the basket (suggestion only — never
            auto-applied). Only renewal prices are stored, never promos.
          </p>
          {basket && Object.keys(basket.targetedBySpec).length > 0 ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Spec</th>
                    <th>Targeted rate (median, BDT)</th>
                    <th>Latest prices</th>
                  </tr>
                </thead>
                <tbody>
                  {Object.entries(basket.targetedBySpec).map(([spec, targeted]) => (
                    <tr key={spec}>
                      <td>{spec}</td>
                      <td>{targeted === null ? '—' : formatMoney2dp(targeted)}</td>
                      <td>
                        {basket.latest
                          .filter((row) => row.specKey === spec)
                          .map((row) => `${row.provider}: ${formatMoney2dp(row.amountBdt)} (${row.source})`)
                          .join(' · ')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="muted-note">No basket prices recorded yet.</p>
          )}
          {basket && basket.stale.length > 0 ? (
            <>
              <p className="notice notice--warning">
                {`Price review due (older than ${basket.staleDays} days, or no price at all): ${basket.stale.join(', ')}.`}
              </p>
              <div className="button-row">
                <button type="button" className="button button--sm" disabled={busy || !isSuperAdmin} onClick={() => void openRemindersConfirm()}>
                  {`Send review reminders (${basket.stale.length} stale)`}
                </button>
              </div>
            </>
          ) : (
            <p className="muted-note">No provider is due a price review.</p>
          )}
          {confirmPublish ? (
            <ConfirmDialog
              open
              title={`Approve & publish rate card v${confirmPublish.version}?`}
              body={`Effective ${formatDate(confirmPublish.effectiveFrom)}. Publishing prices every meter from this card; it cannot be unpublished, only superseded by a new version.`}
              confirmLabel="Approve & publish"
              busy={busy}
              onConfirm={async () => {
                const card = confirmPublish;
                setConfirmPublish(null);
                await publishCard(card);
              }}
              onClose={() => setConfirmPublish(null)}
            />
          ) : null}
          {confirmReminders && basket ? (
            <ConfirmDialog
              open
              title="Send price-review reminders?"
              body={`Email ${recipientCount !== null ? `${recipientCount} active superadmin${recipientCount === 1 ? '' : 's'}` : 'the active superadmins'} about ${basket.stale.length} stale provider${basket.stale.length === 1 ? '' : 's'}: ${basket.stale.join(', ')}.`}
              confirmLabel="Send reminders"
              busy={busy}
              onConfirm={() => {
                setConfirmReminders(false);
                void sendReminders();
              }}
              onClose={() => setConfirmReminders(false)}
            />
          ) : null}
        </>
      )}
    </>
  );
}
