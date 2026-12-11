import { LIMIT_KEYS, LIMIT_LABELS } from '../lib/limits';

/**
 * Structured per-limit inputs for the plan-version and add-on forms
 * (replaces the old raw-JSON limits textarea). One number input per
 * catalogue limit key; blank = unlimited. Keys outside the catalogue
 * (e.g. the retired `external_stores`) are listed, never dropped.
 */
export function LimitsFields({
  values,
  extra,
  onChange,
}: {
  values: Record<string, string>;
  extra: Record<string, number>;
  onChange: (next: Record<string, string>) => void;
}) {
  return (
    <div className="feature-picker-field">
      <span className="field-label">Limits — blank means unlimited</span>
      <div className="inline-form">
        {LIMIT_KEYS.map((key) => (
          <label key={key}>
            {LIMIT_LABELS[key]}
            <input
              type="number"
              min={0}
              step={1}
              value={values[key] ?? ''}
              placeholder="Unlimited"
              onChange={(event) =>
                onChange({ ...values, [key]: event.target.value })
              }
            />
          </label>
        ))}
      </div>
      {Object.keys(extra).length > 0 ? (
        <p className="muted-note">
          Also set (kept as-is):{' '}
          {Object.entries(extra)
            .map(([key, value]) => `${key}: ${value}`)
            .join(', ')}{' '}
          — legacy keys outside the catalogue.
        </p>
      ) : null}
    </div>
  );
}
