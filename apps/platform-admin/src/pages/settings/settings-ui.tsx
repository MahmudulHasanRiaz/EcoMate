import { useState, type ReactNode } from 'react';
import { Check, ChevronDown, Copy } from 'lucide-react';
import { InfoTip } from '../../components/ui';

/**
 * Settings signal system — every console settings section speaks the
 * same visual language so its state reads at a glance, without a
 * paragraph:
 *   colour spine + glyph chip  = which provider / area this is
 *   status pill                = Ready (green) / Incomplete (amber) / Off
 *   segmented bar              = how many required pieces are in place
 *   chips                      = exactly what is still missing
 *   disclosure                 = setup detail, present but folded away
 * Long explanations never sit in the open; they become steps inside a
 * disclosure. Colour always carries the message, text only names it.
 */

export type SxTone = 'ready' | 'incomplete' | 'off' | 'info';

const TONE_LABEL: Record<SxTone, string> = {
  ready: 'Ready',
  incomplete: 'Incomplete',
  off: 'Off',
  info: 'Info',
};

export function SxStatus({
  tone,
  label,
}: {
  tone: SxTone;
  label?: string;
}) {
  return (
    <span className={`sx-status sx-status--${tone}`}>
      <span className="sx-status-dot" aria-hidden="true" />
      {label ?? TONE_LABEL[tone]}
    </span>
  );
}

/** Switch replacing "Enable …" checkbox rows. Same state, one glance. */
export function SxToggle({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <span className="sx-toggle-wrap">
      <span className="sx-toggle-label" aria-hidden="true">{checked ? 'On' : 'Off'}</span>
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={label}
      className={`sx-toggle${checked ? ' sx-toggle--on' : ''}`}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="sx-toggle-knob" aria-hidden="true" />
    </button>
    </span>
  );
}

/**
 * Segmented completeness bar: one segment per required piece, filled
 * in the panel tone colour when saved/entered (amber while incomplete). "3/5" beside it — no sentence needed.
 */
export function SxSegments({
  done,
  total,
  label,
  tone = 'ready',
}: {
  done: number;
  total: number;
  label: string;
  tone?: SxTone;
}) {
  if (total <= 0) return null;
  const clamped = Math.max(0, Math.min(done, total));
  return (
    <span
      className={`sx-segments sx-segments--${tone}`}
      role="img"
      aria-label={`${label}: ${clamped} of ${total} in place`}
      title={`${label}: ${clamped}/${total}`}
    >
      {Array.from({ length: total }, (_, i) => (
        <span
          key={i}
          className={`sx-segment${i < clamped ? ' sx-segment--done' : ''}`}
          aria-hidden="true"
        />
      ))}
      <span className="sx-segments-count" aria-hidden="true">
        {clamped}/{total}
      </span>
    </span>
  );
}

/** Missing pieces as amber chips — scannable, never a "Missing: a, b" line. */
export function SxMissing({ items }: { items: string[] }) {
  if (items.length === 0) return null;
  return (
    <span className="sx-chips" aria-label={`Missing: ${items.join(', ')}`}>
      {items.slice(0, 3).map((item) => (
        <span key={item} className="sx-chip sx-chip--missing">
          {item}
        </span>
      ))}
      {items.length > 3 ? <span className="sx-chip sx-chip--missing">+{items.length - 3} more</span> : null}
    </span>
  );
}

/** The one Save pattern for settings sections: accent button, disabled
 *  until the form is dirty (Tax pattern), "Saving…" while busy. */
export function SxSaveButton({
  label,
  busy,
  dirty,
  disabled,
  onClick,
}: {
  label: string;
  busy?: boolean;
  dirty: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <div className="progress-actions">
      <button
        type="button"
        className="button button--accent"
        onClick={onClick}
        disabled={busy || disabled || !dirty}
        title={!dirty && !busy ? 'No changes to save' : undefined}
      >
        {busy ? 'Saving…' : label}
      </button>
    </div>
  );
}

export function SxChip({
  tone = 'off',
  children,
}: {
  tone?: SxTone;
  children: ReactNode;
}) {
  return <span className={`sx-chip sx-chip--${tone}`}>{children}</span>;
}

/**
 * One provider / area panel. The left spine takes the status colour,
 * so a column of panels reads green/amber/grey before any text does.
 */
export function SxPanel({
  glyph,
  title,
  subtitle,
  tone,
  statusLabel,
  segments,
  toggle,
  collapsible,
  defaultOpen = true,
  children,
}: {
  glyph: string;
  title: string;
  subtitle?: string;
  tone: SxTone;
  statusLabel?: string;
  segments?: { done: number; total: number };
  toggle?: ReactNode;
  /** Fold the body away (off providers); head + toggle stay usable. */
  collapsible?: boolean;
  defaultOpen?: boolean;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className={`sx-panel sx-panel--${tone}`}>
      <div className="sx-panel-head">
        <span className="sx-glyph" aria-hidden="true">
          {glyph}
        </span>
        <div className="sx-panel-titles">
          <h3 className="sx-panel-title">{title}{subtitle ? <InfoTip text={subtitle} /> : null}</h3>
        </div>
        <div className="sx-panel-meta">
          {segments ? (
            <SxSegments
              done={segments.done}
              total={segments.total}
              label={title}
              tone={tone}
            />
          ) : null}
          <SxStatus tone={tone} label={statusLabel} />
          {toggle}
          {collapsible ? (
            <button
              type="button"
              className="sx-panel-fold"
              aria-expanded={open}
              aria-label={`${open ? 'Collapse' : 'Expand'} ${title}`}
              onClick={() => setOpen((value) => !value)}
            >
              <ChevronDown
                aria-hidden="true"
                className={open ? 'sx-fold-open' : undefined}
              />
            </button>
          ) : null}
        </div>
      </div>
      {children && (!collapsible || open) ? (
        <div className="sx-panel-body">{children}</div>
      ) : null}
    </div>
  );
}

/** Folded setup detail: present, labelled with a count, never a wall. */
export function SxDisclosure({
  title,
  count,
  tone,
  children,
  defaultOpen,
}: {
  title: string;
  count?: number;
  tone?: SxTone;
  children: ReactNode;
  defaultOpen?: boolean;
}) {
  return (
    <details className="sx-disclosure" open={defaultOpen}>
      <summary className="sx-disclosure-summary">
        <ChevronDown className="sx-disclosure-chevron" aria-hidden="true" />
        <span>{title}</span>
        {count !== undefined ? (
          <span className="sx-disclosure-count">{count}</span>
        ) : null}
        {tone ? <SxStatus tone={tone} /> : null}
      </summary>
      <div className="sx-disclosure-body">{children}</div>
    </details>
  );
}

/** Setup instructions as numbered steps — sequence you can follow. */
export function SxSteps({ steps }: { steps: ReactNode[] }) {
  return (
    <ol className="sx-steps">
      {steps.map((step, i) => (
        <li key={i} className="sx-step">
          <span className="sx-step-num" aria-hidden="true">
            {i + 1}
          </span>
          <span>{step}</span>
        </li>
      ))}
    </ol>
  );
}

/** Compact copyable value row: label, truncated mono value, copy. */
export function SxCopyRow({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="sx-copy-row">
      <span className="sx-copy-label">{label}</span>
      <code className="sx-copy-value" title={value}>
        {value}
      </code>
      <button
        type="button"
        className="sx-copy-btn"
        aria-label={`Copy ${label}`}
        title={`Copy ${label}`}
        onClick={() => {
          void navigator.clipboard?.writeText(value).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          });
        }}
      >
        {copied ? (
          <Check aria-hidden="true" />
        ) : (
          <Copy aria-hidden="true" />
        )}
        <span>{copied ? 'Copied' : 'Copy'}</span>
      </button>
    </div>
  );
}

/** Field label with a green tick when a value is already saved. */
export function SxLabel({
  saved,
  children,
}: {
  saved?: boolean;
  children: ReactNode;
}) {
  return (
    <span className="sx-label">
      {children}
      {saved ? (
        <span className="sx-label-saved" title="Saved — leave blank to keep it">
          <Check aria-hidden="true" />
          Saved
        </span>
      ) : null}
    </span>
  );
}

/** One-line tonal note. If it needs two sentences, it is a disclosure. */
export function SxNote({
  tone = 'off',
  children,
}: {
  tone?: SxTone;
  children: ReactNode;
}) {
  return (
    <p className={`sx-note sx-note--${tone}`}>
      <span className="sx-status-dot" aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

/** Channel readiness strip: one mini-tile per channel, colour first. */
export function SxReadiness({
  items,
}: {
  items: { label: string; ready: boolean; missing: string[] }[];
}) {
  return (
    <div className="sx-readiness" aria-label="Channel readiness">
      {items.map((item) => (
        <div
          key={item.label}
          className={`sx-readiness-tile sx-readiness-tile--${
            item.ready ? 'ready' : 'incomplete'
          }`}
        >
          <div className="sx-readiness-head">
            <span className="sx-readiness-name">{item.label}</span>
            <SxStatus tone={item.ready ? 'ready' : 'incomplete'} />
          </div>
          {item.ready ? (
            <span className="sx-readiness-ok">
              <Check aria-hidden="true" /> Tenant connect can be tested
            </span>
          ) : (
            <SxMissing items={item.missing} />
          )}
        </div>
      ))}
    </div>
  );
}
