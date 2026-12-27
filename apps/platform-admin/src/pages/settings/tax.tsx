import { useEffect, useState } from 'react';
import { useAuth } from '../../auth';
import { errorMessage, readJson } from '../../lib/api';
import type { SettingsSectionProps } from './sections';
import { SxChip, SxNote, SxPanel, SxSaveButton, SxToggle } from './settings-ui';

export function TaxSection({
  settings,
  onSaved,
  onError,
}: SettingsSectionProps) {
  const { api } = useAuth();
  const [taxRate, setTaxRate] = useState('0');
  const [taxLabel, setTaxLabel] = useState('');
  const [taxInclusive, setTaxInclusive] = useState(false);
  const [taxEnabled, setTaxEnabled] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!settings) return;
    setTaxRate(String(settings.tax.ratePercent));
    setTaxLabel(settings.tax.label);
    setTaxInclusive(settings.tax.inclusive);
    setTaxEnabled(settings.tax.ratePercent > 0);
  }, [settings]);

  if (!settings) return null;

  async function saveTax() {
    setBusy(true);
    onError('');
    try {
      await api('/settings/tax', {
        method: 'PATCH',
        body: JSON.stringify({
          ratePercent: taxEnabled ? Number(taxRate) : 0,
          label: taxLabel.trim(),
          inclusive: taxInclusive,
        }),
      }).then((r) => readJson(r));
      onSaved('Tax settings saved.');
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const rate = Number(taxRate);
  const hasRate = taxEnabled && Number.isFinite(rate) && rate > 0;
  const dirty =
    taxEnabled !== (settings.tax.ratePercent > 0) ||
    (taxEnabled &&
      (taxRate !== String(settings.tax.ratePercent) ||
        taxLabel !== settings.tax.label ||
        taxInclusive !== settings.tax.inclusive));

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>Tax</h2>
          <p>Default tax for new invoices.</p>
        </div>
        <span className="sx-chips">
          <SxChip tone={hasRate ? 'ready' : 'off'}>
            {taxLabel.trim() || 'Tax'} {taxRate || '0'}%
          </SxChip>
          <SxChip tone="info">
            {taxInclusive ? 'Included in prices' : 'Added on top'}
          </SxChip>
        </span>
      </div>

      <SxPanel
        glyph="%"
        title="Invoice tax"
        subtitle="Label shows on invoice"
        tone={hasRate ? 'ready' : 'off'}
        statusLabel={hasRate ? `${taxRate}%` : 'No tax'}
        toggle={
          <SxToggle
            checked={taxEnabled}
            onChange={setTaxEnabled}
            label="Tax on invoices"
          />
        }
      >
        <div className="domain-config-grid">
          <label className="inline-field">
            <span>Tax rate (%)</span>
            <input
              type="number"
              min="0"
              max="100"
              step="0.01"
              value={taxRate}
              onChange={(event) => setTaxRate(event.target.value)}
              aria-label="Tax rate percent"
              disabled={!taxEnabled}
            />
          </label>
          <label className="inline-field">
            <span>Tax label</span>
            <input
              value={taxLabel}
              onChange={(event) => setTaxLabel(event.target.value)}
              placeholder="VAT"
              aria-label="Tax label"
              disabled={!taxEnabled}
            />
          </label>
        </div>
        <label className="inline-field">
          <span>Prices include tax</span>
          <SxToggle
            checked={taxInclusive}
            onChange={setTaxInclusive}
            label="Prices include tax"
            disabled={!taxEnabled}
          />
        </label>
        <SxNote tone="off">
          {!taxEnabled
            ? 'Turn tax on to edit the rate and label.'
            : taxInclusive
              ? 'Prices include tax — nothing added at invoice time.'
              : 'Tax is added on top of prices on new invoices.'}
        </SxNote>
        <SxSaveButton
          label="Save tax settings"
          busy={busy}
          dirty={dirty && (!taxEnabled || (Number.isFinite(rate) && rate > 0))}
          onClick={() => void saveTax()}
        />
      </SxPanel>
    </section>
  );
}
