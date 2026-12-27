import { useEffect, useMemo, useState } from 'react';
import { useAuth } from '../../auth';
import { errorMessage, readJson } from '../../lib/api';
import { formatMoney } from '../../lib/format';
import type { AddOn, TrialEndPolicy } from '../../types';
import type { SettingsSectionProps } from './sections';
import { SxChip, SxDisclosure, SxNote, SxPanel, SxSteps } from './settings-ui';
import { addOnMatchesFilter } from '../../lib/settings-dirty';

/** Custom Domain is never part of a trial (Boss 2026-11-19) — it is not
 * offered in the picker at all. */
const CUSTOM_DOMAIN_SLUG = 'custom-domain';

export function TrialSection({
  settings,
  onSaved,
  onError,
}: SettingsSectionProps) {
  const { api } = useAuth();
  const [trialDays, setTrialDays] = useState('14');
  const [graceDays, setGraceDays] = useState('7');
  const [busy, setBusy] = useState(false);

  // Trial add-ons (trial-end design 2026-11-22).
  const [addOns, setAddOns] = useState<AddOn[]>([]);
  const [addOnsLoading, setAddOnsLoading] = useState(true);
  const [addOnMode, setAddOnMode] = useState<'default' | 'custom'>('default');
  const [checkedSlugs, setCheckedSlugs] = useState<Set<string>>(new Set());
  const [addOnsBusy, setAddOnsBusy] = useState(false);
  const [addOnFilter, setAddOnFilter] = useState('');

  // Trial-end policy.
  const [trialEndPolicy, setTrialEndPolicy] =
    useState<TrialEndPolicy>('grace_then_suspend');
  const [policyBusy, setPolicyBusy] = useState(false);

  useEffect(() => {
    if (!settings) return;
    setTrialDays(String(settings.trial.trialDays));
    setGraceDays(String(settings.trial.graceDays));
    setTrialEndPolicy(settings.trial.trialEndPolicy ?? 'grace_then_suspend');
    if (settings.trial.trialAddOnSlugs === null) {
      setAddOnMode('default');
    } else {
      setAddOnMode('custom');
      setCheckedSlugs(new Set(settings.trial.trialAddOnSlugs));
    }
  }, [settings]);

  useEffect(() => {
    setAddOnsLoading(true);
    api('/add-ons')
      .then((response) => readJson<AddOn[]>(response))
      .then((result) => setAddOns(result))
      .catch((err) => onError(errorMessage(err)))
      .finally(() => setAddOnsLoading(false));
    // The add-on list loads once; the settings prop drives the selection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const trialEligible = useMemo(
    () => addOns.filter((a) => a.isActive && a.slug !== CUSTOM_DOMAIN_SLUG),
    [addOns],
  );

  const visibleAddOns = useMemo(
    () => trialEligible.filter((a) => addOnMatchesFilter(a, addOnFilter)),
    [trialEligible, addOnFilter],
  );

  const selectedTotal = useMemo(
    () =>
      trialEligible
        .filter((a) => checkedSlugs.has(a.slug))
        .reduce((sum, a) => sum + Number(a.price ?? 0), 0),
    [trialEligible, checkedSlugs],
  );

  if (!settings) return null;

  async function saveTrial() {
    setBusy(true);
    onError('');
    try {
      await api('/settings/trial', {
        method: 'PATCH',
        body: JSON.stringify({
          trialDays: Number(trialDays),
          graceDays: Number(graceDays),
        }),
      }).then((r) => readJson(r));
      onSaved('Trial and grace defaults saved.');
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  function switchToCustom() {
    // Start from today's behaviour (everything checked) so the operator
    // removes what they do not want instead of rebuilding the list.
    if (addOnMode === 'default') {
      setCheckedSlugs(new Set(trialEligible.map((a) => a.slug)));
    }
    setAddOnMode('custom');
  }

  function toggleSlug(slug: string) {
    setCheckedSlugs((prev) => {
      const next = new Set(prev);
      if (next.has(slug)) next.delete(slug);
      else next.add(slug);
      return next;
    });
  }

  async function saveTrialAddOns() {
    setAddOnsBusy(true);
    onError('');
    try {
      await api('/settings/trial', {
        method: 'PATCH',
        body: JSON.stringify({
          trialAddOnSlugs:
            addOnMode === 'default' ? null : [...checkedSlugs],
        }),
      }).then((r) => readJson(r));
      onSaved(
        addOnMode === 'default'
          ? 'Trial add-ons reset to the default (all active add-ons).'
          : 'Trial add-ons saved.',
      );
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setAddOnsBusy(false);
    }
  }

  async function saveTrialEndPolicy() {
    setPolicyBusy(true);
    onError('');
    try {
      await api('/settings/trial', {
        method: 'PATCH',
        body: JSON.stringify({ trialEndPolicy }),
      }).then((r) => readJson(r));
      onSaved('Trial-end policy saved.');
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setPolicyBusy(false);
    }
  }

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>Trial</h2>
          <p>Defaults, add-ons and trial-end policy.</p>
        </div>
        <span className="sx-chips">
          <SxChip tone="info">{settings.trial.trialDays}d trial</SxChip>
          <SxChip tone="info">{settings.trial.graceDays}d grace</SxChip>
          <SxChip
            tone={settings.trial.trialAddOnSlugs === null ? 'ready' : 'info'}
          >
            Add-ons:{' '}
            {settings.trial.trialAddOnSlugs === null
              ? 'all active'
              : `${settings.trial.trialAddOnSlugs.length} picked`}
          </SxChip>
          {trialDays !== String(settings.trial.trialDays) ||
          graceDays !== String(settings.trial.graceDays) ||
          (addOnMode === 'default') !==
            (settings.trial.trialAddOnSlugs === null) ||
          trialEndPolicy !==
            (settings.trial.trialEndPolicy ?? 'grace_then_suspend') ? (
            <SxChip tone="incomplete">Unsaved</SxChip>
          ) : null}
        </span>
      </div>

      <SxPanel
        glyph="T"
        title="Trial and grace defaults"
        subtitle="New plans and tenants"
        tone="info"
        statusLabel={`${settings.trial.trialDays} + ${settings.trial.graceDays} days`}
      >
        <div className="domain-config-grid">
          <label className="inline-field">
            <span>Default trial days</span>
            <input
              type="number"
              min="0"
              max="365"
              value={trialDays}
              onChange={(event) => setTrialDays(event.target.value)}
              aria-label="Default trial days"
            />
          </label>
          <label className="inline-field">
            <span>Default grace days</span>
            <input
              type="number"
              min="0"
              max="90"
              value={graceDays}
              onChange={(event) => setGraceDays(event.target.value)}
              aria-label="Default grace days"
            />
          </label>
        </div>
        <SxDisclosure title="How defaults apply">
          <SxSteps
            steps={[
              'Applied to new plans and tenants without their own values.',
              "A plan version's own trial and grace values always win.",
            ]}
          />
        </SxDisclosure>
        <div className="progress-actions">
          <button
            type="button"
            className="button button--accent"
            onClick={() => void saveTrial()}
            disabled={busy}
          >
            {busy ? 'Saving…' : 'Save trial defaults'}
          </button>
        </div>
      </SxPanel>

      <SxPanel
        glyph="A"
        title="Trial add-ons"
        subtitle="Free in trial, new signups only"
        tone={settings.trial.trialAddOnSlugs === null ? 'ready' : 'info'}
        statusLabel={
          settings.trial.trialAddOnSlugs === null ? 'Default' : 'Custom'
        }
        segments={
          addOnMode === 'custom' && trialEligible.length > 0
            ? { done: checkedSlugs.size, total: trialEligible.length }
            : undefined
        }
      >
        <div className="domain-config-grid">
          <label className="inline-field">
            <span>Trial add-on list</span>
            <select
              value={addOnMode}
              onChange={(event) =>
                event.target.value === 'custom'
                  ? switchToCustom()
                  : setAddOnMode('default')
              }
              aria-label="Trial add-on list"
            >
              <option value="default">
                Default — every active add-on (except Custom Domain)
              </option>
              <option value="custom">Custom list</option>
            </select>
          </label>
        </div>
        {addOnMode === 'custom' && (
          <>
            {addOnsLoading ? (
              <SxNote tone="off">Loading add-ons…</SxNote>
            ) : trialEligible.length === 0 ? (
              <SxNote tone="incomplete">No active add-ons to choose from.</SxNote>
            ) : (
              <>
              {trialEligible.length > 8 ? (
                <label className="inline-field">
                  <span>Filter add-ons</span>
                  <input
                    value={addOnFilter}
                    onChange={(event) => setAddOnFilter(event.target.value)}
                    placeholder="Search add-ons…"
                    aria-label="Filter trial add-ons"
                  />
                </label>
              ) : null}
              {visibleAddOns.length === 0 ? (
                <SxNote tone="off">No add-ons match that filter.</SxNote>
              ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th aria-label="Include">
                        <input
                          type="checkbox"
                          checked={
                            trialEligible.length > 0 &&
                            trialEligible.every((a) =>
                              checkedSlugs.has(a.slug),
                            )
                          }
                          onChange={() =>
                            setCheckedSlugs(
                              trialEligible.every((a) =>
                                checkedSlugs.has(a.slug),
                              )
                                ? new Set()
                                : new Set(trialEligible.map((a) => a.slug)),
                            )
                          }
                          aria-label="Include all add-ons in the trial"
                        />
                      </th>
                      <th>Add-on</th>
                      <th className="num">Monthly price</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleAddOns.map((addOn) => (
                      <tr key={addOn.id}>
                        <td>
                          <input
                            type="checkbox"
                            checked={checkedSlugs.has(addOn.slug)}
                            onChange={() => toggleSlug(addOn.slug)}
                            aria-label={`Include ${addOn.name} in the trial`}
                          />
                        </td>
                        <td>{addOn.name}</td>
                        <td className="num">{formatMoney(addOn.price, addOn.currency)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              )}
              </>
            )}
            <span className="sx-chips">
              <SxChip tone={checkedSlugs.size > 0 ? 'ready' : 'off'}>
                {checkedSlugs.size} add-on{checkedSlugs.size === 1 ? '' : 's'} selected
              </SxChip>
              {checkedSlugs.size > 0 ? (
                <SxChip tone="info">
                  {formatMoney(selectedTotal)}/month if kept after trial
                </SxChip>
              ) : null}
            </span>
          </>
        )}
        <SxDisclosure title="Trial add-on rules">
          <SxSteps
            steps={[
              'Included free for the trial period, for new signups only.',
              'Existing trials keep what they started with.',
              'Custom Domain is never part of a trial.',
              'Never billed until the tenant confirms them at conversion.',
            ]}
          />
        </SxDisclosure>
        <div className="progress-actions">
          <button
            type="button"
            className="button button--accent"
            onClick={() => void saveTrialAddOns()}
            disabled={addOnsBusy || (addOnMode === 'custom' && addOnsLoading)}
          >
            {addOnsBusy ? 'Saving…' : 'Save trial add-ons'}
          </button>
        </div>
      </SxPanel>

      <SxPanel
        glyph="E"
        title="When a trial ends"
        subtitle="Workspace access while tenant chooses"
        tone={
          (settings.trial.trialEndPolicy ?? 'grace_then_suspend') ===
          'grace_then_suspend'
            ? 'info'
            : 'incomplete'
        }
        statusLabel={
          (settings.trial.trialEndPolicy ?? 'grace_then_suspend') ===
          'grace_then_suspend'
            ? 'Grace, then suspend'
            : 'Suspend immediately'
        }
      >
        <div className="domain-config-grid">
          <label className="inline-field">
            <span>Trial-end policy</span>
            <select
              value={trialEndPolicy}
              onChange={(event) =>
                setTrialEndPolicy(event.target.value as TrialEndPolicy)
              }
              aria-label="Trial-end policy"
            >
              <option value="grace_then_suspend">
                Grace period, then suspend
              </option>
              <option value="suspend_immediately">
                Suspend immediately
              </option>
            </select>
          </label>
        </div>
        <SxNote tone={trialEndPolicy === 'grace_then_suspend' ? 'info' : 'incomplete'}>
          {trialEndPolicy === 'grace_then_suspend'
            ? 'Full access and shop stay up during grace, then suspended.'
            : 'Suspended at trial end — subscription page stays open.'}
        </SxNote>
        <SxDisclosure title="How trial end works">
          <SxSteps
            steps={[
              'Trial tenants are never invoiced at trial end.',
              'They choose a plan and confirm add-ons first.',
              trialEndPolicy === 'grace_then_suspend'
                ? "Grace uses the plan version's grace days, or the default above; then the workspace is suspended until they choose a plan."
                : 'No grace period; choosing a plan on the subscription page restores the workspace.',
            ]}
          />
        </SxDisclosure>
        <div className="progress-actions">
          <button
            type="button"
            className="button button--accent"
            onClick={() => void saveTrialEndPolicy()}
            disabled={policyBusy}
          >
            {policyBusy ? 'Saving…' : 'Save trial-end policy'}
          </button>
        </div>
      </SxPanel>
    </section>
  );
}
