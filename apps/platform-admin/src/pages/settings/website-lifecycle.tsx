import { useEffect, useState } from 'react';
import { useAuth } from '../../auth';
import { errorMessage, readJson } from '../../lib/api';
import { formatMoney } from '../../lib/format';
import type { SettingsSectionProps } from './sections';
import { SxChip, SxDisclosure, SxNote, SxPanel, SxSteps } from './settings-ui';

/**
 * Multiple EcoMate Website — Phase 5 lifecycle/billing config.
 * Sanity cap (default 50, no hard plan limit), downgrade grace,
 * charge switch and the extra-website add-on slug. The PRICE is
 * Boss input on that add-on row in console pricing — never set
 * here and never hardcoded; until it exists and charging is on,
 * extra websites are not charged (dark/staging behaviour).
 * The lifecycle itself stays dark behind WEBSITE_LIFECYCLE_ENABLED.
 */
interface LifecycleView {
  enabled: boolean;
  config: {
    sanityCap: number;
    graceDays: number;
    chargeEnabled: boolean;
    extraAddOnSlug: string;
  };
  extraAddOn: {
    id: string;
    slug: string;
    name: string;
    price: string;
    currency: string;
    interval: string;
    isActive: boolean;
    priceConfigured: boolean;
  } | null;
}

export function WebsiteLifecycleSection({
  onSaved,
  onError,
}: SettingsSectionProps) {
  const { api } = useAuth();
  const [view, setView] = useState<LifecycleView | null>(null);
  const [cap, setCap] = useState('50');
  const [grace, setGrace] = useState('7');
  const [charge, setCharge] = useState(false);
  const [slug, setSlug] = useState('extra-ecomate-website');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api('/website-lifecycle/config')
      .then((r) => readJson<LifecycleView>(r))
      .then((v) => {
        setView(v);
        setCap(String(v.config.sanityCap));
        setGrace(String(v.config.graceDays));
        setCharge(v.config.chargeEnabled);
        setSlug(v.config.extraAddOnSlug);
      })
      .catch((err) => onError(errorMessage(err)));
    // Loads once; save refreshes from the PUT response.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function save() {
    setBusy(true);
    onError('');
    try {
      const v = await api('/website-lifecycle/config', {
        method: 'PUT',
        body: JSON.stringify({
          sanityCap: Number(cap),
          graceDays: Number(grace),
          chargeEnabled: charge,
          extraAddOnSlug: slug.trim(),
        }),
      }).then((r) => readJson<LifecycleView>(r));
      setView(v);
      onSaved('EcoMate Website lifecycle config saved.');
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const addon = view?.extraAddOn ?? null;
  const priceReady = addon?.priceConfigured === true;

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>EcoMate Website</h2>
          <p>Extra websites: cap, downgrade grace, charging.</p>
        </div>
        <span className="sx-chips">
          <SxChip tone={view?.enabled ? 'ready' : 'off'}>
            {view?.enabled ? 'Lifecycle on' : 'Lifecycle dark'}
          </SxChip>
          <SxChip tone={priceReady ? 'ready' : 'incomplete'}>
            {priceReady
              ? `Extra: ${formatMoney(addon?.price, addon?.currency)}`
              : 'Extra price not set'}
          </SxChip>
          <SxChip tone={charge ? 'ready' : 'off'}>
            {charge ? 'Charging on' : 'Charging off'}
          </SxChip>
        </span>
      </div>

      <SxPanel
        glyph="W"
        title="Extra EcoMate Website"
        subtitle="First included, extra charged per website"
        tone={priceReady ? 'info' : 'incomplete'}
        statusLabel={addon ? addon.name : 'Add-on missing'}
      >
        <div className="domain-config-grid">
          <label className="inline-field">
            <span>Sanity cap (websites per tenant)</span>
            <input
              type="number"
              min="1"
              max="500"
              value={cap}
              onChange={(e) => setCap(e.target.value)}
              aria-label="Sanity cap"
            />
          </label>
          <label className="inline-field">
            <span>Downgrade grace days</span>
            <input
              type="number"
              min="0"
              max="90"
              value={grace}
              onChange={(e) => setGrace(e.target.value)}
              aria-label="Downgrade grace days"
            />
          </label>
          <label className="inline-field">
            <span>Extra-website add-on slug</span>
            <input
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
              aria-label="Extra-website add-on slug"
            />
          </label>
          <label className="inline-field">
            <span>Charge for extra websites</span>
            <select
              value={charge ? 'on' : 'off'}
              onChange={(e) => setCharge(e.target.value === 'on')}
              aria-label="Charge for extra websites"
            >
              <option value="off">Off — not charged yet</option>
              <option value="on">On — quantity syncs to billing</option>
            </select>
          </label>
        </div>
        {!priceReady && (
          <SxNote tone="incomplete">
            Create the add-on with this slug in Pricing and set its price
            there. Charging stays off until then; with charging on and no
            price, adding an extra website is blocked.
          </SxNote>
        )}
        <SxDisclosure title="How it applies">
          <SxSteps
            steps={[
              'First active EcoMate Website is included; each extra active one is one billing unit.',
              'Trial tenants get one website; a second needs an upgrade.',
              'Disabled websites are public-off, keep their data, and are not billed.',
              'Downgrade: tenant chooses survivors within the grace days; the rest go public-off, never deleted, and return on re-upgrade.',
              'Deleted website domains stay quarantined for other tenants for 30 days.',
            ]}
          />
        </SxDisclosure>
        <div className="progress-actions">
          <button
            type="button"
            className="button button--accent"
            onClick={() => void save()}
            disabled={busy || !view}
          >
            {busy ? 'Saving…' : 'Save EcoMate Website config'}
          </button>
        </div>
      </SxPanel>
    </section>
  );
}
