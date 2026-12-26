import {
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ChevronDown, Info, X, type LucideIcon } from 'lucide-react';
import { formatCount, formatStatus, statusTone } from '../lib/format';

/**
 * Sidebar active matching (audit: Users highlighted Case studies):
 * segment-boundary prefix match computed from the pathname itself —
 * '/users' matches only /users…, '/tenants' also matches
 * /tenants/$id, '/' matches only the root. Never substring/fuzzy.
 */
export function isNavActive(pathname: string, to: string): boolean {
  if (to === '/') return pathname === '/';
  return pathname === to || pathname.startsWith(`${to}/`);
}

export function StatusBadge({ status }: { status: string }) {
  return (
    <span className={`badge badge--${statusTone(status)}`}>
      {formatStatus(status)}
    </span>
  );
}

/**
 * Explanatory text lives behind an info button (Boss rule: text-less,
 * expert-first — no subtitle/description garbage under headings).
 * Hover or keyboard focus previews it; click pins it; Escape, outside
 * pointer, or focus leaving closes it. Near the right edge the
 * popover flips to right-aligned so it never overlaps off-screen.
 */
export function InfoTooltip({ text, label = 'More information' }: { text: string; label?: string }) {
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [alignRight, setAlignRight] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const show = useCallback(() => {
    const rect = wrapRef.current?.getBoundingClientRect();
    if (rect) setAlignRight(rect.left + 320 > window.innerWidth - 8);
    setOpen(true);
  }, []);
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false); setPinned(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); setPinned(false); }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open ]);
  return (
    <span
      className="info-tip"
      ref={wrapRef}
      onMouseEnter={show}
      onMouseLeave={() => { if (!pinned) setOpen(false); }}
      onBlur={(e) => {
        if (!wrapRef.current?.contains(e.relatedTarget as Node)) { setOpen(false); setPinned(false); }
      }}
    >
      <button
        type="button"
        className="info-tip-btn"
        aria-label={label}
        aria-expanded={open}
        onFocus={show}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (pinned) { setPinned(false); setOpen(false); }
          else { setPinned(true); show(); }
        }}
      >
        <Info size={14} aria-hidden="true" />
      </button>
      {open ? (
        <span className={`info-tip-pop${alignRight ? ' info-tip-pop--right' : ''}`} role="note">
          {text}
        </span>
      ) : null}
    </span>
  );
}
/** Back-compat alias (existing imports). */
export const InfoTip = InfoTooltip;

/** Search/filter chrome only earns its space once a list is long
 *  enough to need it (audit: chrome for 0–1 website items). An active
 *  search/filter always keeps the chrome, or the operator could not
 *  clear it. */
export const LIST_CHROME_THRESHOLD = 8;
export function showListChrome(count: number, active = false): boolean {
  return active || count > LIST_CHROME_THRESHOLD;
}

/**
 * Title only (Boss text-less rule, audit 2026-12-27): the eyebrow
 * triad is gone — nav already says the section — and any description
 * lives behind the ⓘ beside the title, never as a subtitle wall.
 * `eyebrow` stays in the props type so pages compile unchanged; it
 * is deliberately not rendered.
 */
export function PageHeader({
  title,
  description,
  actions,
}: {
  eyebrow?: string;
  title: string;
  description?: string;
  actions?: ReactNode;
}) {
  return (
    <header className="page-head">
      <h1>
        {title}
        {description ? <InfoTooltip text={description} /> : null}
      </h1>
      {actions ? <div className="page-actions">{actions}</div> : null}
    </header>
  );
}

/**
 * ONE loading pattern console-wide (audit: three patterns + flicker):
 * skeleton bars in the content footprint, label for screen readers
 * only. Page/KPI/table variants below share the same bars.
 */
export function Loading({ label = 'Loading…' }: { label?: string }) {
  return <Skeleton rows={3} label={label} />;
}

/**
 * Skeleton loading bars (live StackMate settings): ~5–6 full-width grey
 * bars (~24px high, gap ~16) shown while a page loads, instead of a
 * bare "Loading…" line. `rows` defaults to 5; the last bar is short.
 */
export function Skeleton({ rows = 5, label = 'Loading' }: { rows?: number; label?: string }) {
  return (
    <div className="skeleton" aria-label={label} aria-busy="true" role="status">
      {Array.from({ length: rows }, (_, index) => (
        <div
          key={index}
          className={`skeleton-bar${index === rows - 1 ? ' skeleton-bar--short' : ''}`}
        />
      ))}
    </div>
  );
}

/** KPI-tile skeleton: same grid/footprint as .metric-grid so the page
 *  does not jump when numbers land. */
export function KpiSkeleton({ tiles = 4 }: { tiles?: number }) {
  return (
    <div className="metric-grid" aria-label="Loading" aria-busy="true" role="status">
      {Array.from({ length: tiles }, (_, index) => (
        <div key={index} className="metric skeleton-tile">
          <div className="skeleton-bar skeleton-bar--short" />
          <div className="skeleton-bar skeleton-tile-value" />
          <div className="skeleton-bar skeleton-bar--short" />
        </div>
      ))}
    </div>
  );
}

/** Table skeleton inside a card footprint (billing/plans lists). */
export function TableSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <section className="card" aria-label="Loading" aria-busy="true" role="status">
      <Skeleton rows={rows} />
    </section>
  );
}

/**
 * Full-page skeleton matching the standard page footprint (title row
 * + KPI grid + table card) so first paint and loaded paint occupy the
 * same geometry — no void, no jump (chunk D: plans skeleton mismatch).
 */
export function PageSkeleton({ kpis = 4 }: { kpis?: number }) {
  return (
    <div aria-label="Loading" aria-busy="true" role="status">
      <div className="page-head" aria-hidden="true">
        <div className="skeleton-bar skeleton-title-bar" />
      </div>
      {kpis > 0 ? <KpiSkeleton tiles={kpis} /> : null}
      <TableSkeleton />
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Cached paint (chunk D: bare Loading flash on every nav, incl.      */
/* repeat visits). Module-level stale-while-revalidate cache: a page   */
/* that adopts useCachedData paints its last data instantly on         */
/* revisit and refetches in the background; first visit gets the      */
/* skeleton. Cache is per-session, keyed by the caller.                */
/* ------------------------------------------------------------------ */
const resourceCache = new Map<string, unknown>();
export function getCached<T>(key: string): T | undefined {
  return resourceCache.get(key) as T | undefined;
}
export function setCached<T>(key: string, value: T): void {
  resourceCache.set(key, value);
}
export function clearCached(key?: string): void {
  if (key === undefined) resourceCache.clear();
  else resourceCache.delete(key);
}

export function useCachedData<T>(
  key: string,
  loader: () => Promise<T>,
): { data: T | undefined; loading: boolean; error: string; reload: () => void } {
  const [data, setData] = useState<T | undefined>(() => getCached<T>(key));
  const [loading, setLoading] = useState<boolean>(() => getCached<T>(key) === undefined);
  const [error, setError] = useState('');
  const [nonce, setNonce] = useState(0);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  useEffect(() => {
    let alive = true;
    const cached = getCached<T>(key);
    if (cached !== undefined) {
      setData(cached);
      setLoading(false);
    } else {
      setLoading(true);
    }
    loaderRef
      .current()
      .then((fresh) => {
        setCached(key, fresh);
        if (alive) { setData(fresh); setError(''); setLoading(false); }
      })
      .catch((err: unknown) => {
        // Stale paint beats an error void: only surface the error
        // when there is nothing cached to show.
        if (alive && getCached<T>(key) === undefined) {
          setError(err instanceof Error ? err.message : 'Could not be loaded');
          setLoading(false);
        }
      });
    return () => { alive = false; };
  }, [key, nonce]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { data, loading, error, reload };
}

/**
 * Form field primitive (chunk D: required marks absent, helpers as
 * paragraphs): label + required asterisk + ⓘ for explanation +
 * inline error at the field. No helper-text slot by design.
 */
export function Field({
  label,
  required = false,
  info,
  error,
  children,
}: {
  label: string;
  required?: boolean;
  info?: string;
  error?: string;
  children: ReactNode;
}) {
  return (
    <label className="field">
      <span className="field-label">
        {label}
        {required ? (
          <span className="field-required" aria-hidden="true"> *</span>
        ) : null}
        {info ? <InfoTooltip text={info} /> : null}
      </span>
      {children}
      {error ? (
        <span className="field-error" role="alert">{error}</span>
      ) : null}
    </label>
  );
}

/**
 * Money input with the ৳ prefix inside the control (chunk D:
 * currency prefix missing — amounts read as bare numbers).
 */
export function CurrencyInput({
  value,
  onChange,
  ariaLabel,
  placeholder = '0',
  disabled = false,
  required = false,
}: {
  value: string;
  onChange: (value: string) => void;
  ariaLabel: string;
  placeholder?: string;
  disabled?: boolean;
  required?: boolean;
}) {
  return (
    <span className="input-group">
      <span className="input-group-prefix" aria-hidden="true">৳</span>
      <input
        type="number"
        inputMode="decimal"
        min="0"
        step="any"
        value={value}
        placeholder={placeholder}
        aria-label={ariaLabel}
        aria-required={required || undefined}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      />
    </span>
  );
}

/**
 * Shared empty state, text-less (audit: void empties, no reset CTA):
 * icon + one-line label + optional CTA (`action`, e.g. "Clear
 * filters" / "New tenant"). Explanatory paragraphs do not belong
 * here; `children` remains for the rare inline link.
 */
export function EmptyState({
  icon: Icon,
  title,
  action,
  children,
}: {
  icon: LucideIcon;
  title: string;
  action?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <span className="empty-state-icon" aria-hidden="true">
        <Icon size={20} strokeWidth={2} />
      </span>
      <p className="empty-state-title">{title}</p>
      {children ? <div className="empty-state-body">{children}</div> : null}
      {action ? <div className="empty-state-action">{action}</div> : null}
    </div>
  );
}

/**
 * Shared list pager (live StackMate footer): "Showing A–B of N" (13px
 * muted) left, rows-per-page select (~28px) + Prev/Next (~28px) right.
 * Used by Tenants, Leads and Audit — the three paged lists.
 */
export function Pager({
  page,
  totalPages,
  total,
  limit,
  onPage,
  onLimit,
}: {
  page: number;
  totalPages: number;
  total: number;
  limit: number;
  onPage: (page: number) => void;
  onLimit: (limit: number) => void;
}) {
  const from = total === 0 ? 0 : (page - 1) * limit + 1;
  const to = Math.min(page * limit, total);
  const last = Math.max(1, totalPages);
  return (
    <div className="pager">
      <span className="pager-count">
        Showing {formatCount(from)}–{formatCount(to)} of {formatCount(total)}
      </span>
      <label className="pager-size">
        <span>Rows per page</span>
        <select
          className="em-select"
          value={limit}
          onChange={(event) => onLimit(Number(event.target.value))}
          aria-label="Rows per page"
        >
          {[10, 20, 50].map((size) => (
            <option key={size} value={size}>
              {formatCount(size)}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        className="button button--ghost button--sm"
        disabled={page <= 1}
        onClick={() => onPage(Math.max(1, page - 1))}
      >
        Previous
      </button>
      <button
        type="button"
        className="button button--ghost button--sm"
        disabled={page >= last}
        onClick={() => onPage(page + 1)}
      >
        Next
      </button>
    </div>
  );
}

export function ErrorNote({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="notice notice--error" role="alert">
      <span>{message}</span>
      {onRetry ? (
        <button type="button" className="button button--sm" onClick={onRetry}>
          Retry
        </button>
      ) : null}
    </div>
  );
}

/** Shown when the operator's role can read but not write this surface. */
export function ReadOnlyNotice({ text = 'Read-only for your role.' }: { text?: string }) {
  return (
    <p className="notice notice--warning" role="note">
      {text}
    </p>
  );
}


/** Focus trap + restore + scroll lock for every in-app dialog. */
export function useDialogFocus(open: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const focusables = () =>
      Array.from(
        ref.current?.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ) ?? [],
      ).filter((el) => el.offsetParent !== null || el === document.activeElement);
    const first = ref.current?.querySelector<HTMLElement>('[data-autofocus]') ?? focusables()[0];
    (first ?? ref.current)?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      const items = focusables();
      if (items.length === 0) { event.preventDefault(); ref.current?.focus(); return; }
      const firstEl = items[0]; const lastEl = items[items.length - 1];
      if (event.shiftKey && document.activeElement === firstEl) { event.preventDefault(); lastEl.focus(); }
      else if (!event.shiftKey && document.activeElement === lastEl) { event.preventDefault(); firstEl.focus(); }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.body.style.overflow = prevOverflow;
      // Restore only to a real opener: focusing <body> (⌘K from
      // nowhere) strands keyboard users at the top of the tab order.
      if (
        previouslyFocused &&
        previouslyFocused !== document.body &&
        previouslyFocused.isConnected
      ) {
        previouslyFocused.focus?.();
      }
    };
  }, [open]);
  return ref;
}

/**
 * Collapsed-by-default card for always-open create/filter forms.
 * Header layout: [title toggle][InfoTip inline beside title]
 * [summary chips, collapsed only] … [chevron toggle]. The InfoTip is
 * a sibling of both toggle buttons, never nested inside one (nested
 * button-in-button is invalid HTML and broke its own click), and it
 * sits beside the title instead of being pushed to the centre by
 * space-between. `summary` keeps a collapsed card glanceable.
 */
export function CollapsibleCard({ title, description, summary, defaultOpen = false, open: openProp, onOpenChange, children }: {
  title: string; description?: string; summary?: ReactNode;
  defaultOpen?: boolean;
  /** Controlled mode: caller owns open state (e.g. close on success). */
  open?: boolean; onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const open = openProp ?? uncontrolledOpen;
  const toggle = () => {
    if (openProp === undefined) setUncontrolledOpen(!open);
    onOpenChange?.(!open);
  };
  return (
    <section className="card collapsible-card">
      <div className="collapsible-head">
        <span className="collapsible-head-main">
          <button
            type="button"
            className="collapsible-toggle"
            aria-expanded={open}
            onClick={toggle}
          >
            <span className="collapsible-title">{title}</span>
          </button>
          {description ? <InfoTip text={description} /> : null}
          {!open && summary ? (
            <span className="collapsible-summary">{summary}</span>
          ) : null}
        </span>
        <button
          type="button"
          className="collapsible-chevron-btn"
          aria-expanded={open}
          aria-label="Toggle section"
          onClick={toggle}
        >
          <ChevronDown size={18} className={open ? 'collapsible-chevron is-open' : 'collapsible-chevron'} aria-hidden="true" />
        </button>
      </div>
      {open ? <div className="collapsible-body">{children}</div> : null}
    </section>
  );
}

export type SelectOption = { value: string; label: string };
/** Native select for <=5 options; searchable combobox above that (Boss rule). */
export function SearchableSelect({ value, onChange, options, placeholder = 'Select…', ariaLabel, disabled = false, onSearch }: {
  value: string; onChange: (value: string) => void; options: SelectOption[];
  placeholder?: string; ariaLabel?: string; disabled?: boolean;
  /** Server-side search: called (debounced) as the operator types, so
   *  pickers are not capped at the first page of options. */
  onSearch?: (query: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const selected = options.find((o) => o.value === value);
  const filtered = query.trim()
    ? options.filter((o) => o.label.toLowerCase().includes(query.trim().toLowerCase()))
    : options;
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => { if (!wrapRef.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open ]);
  if (options.length <= 5 && !onSearch) {
    return (
      <select className="em-select" value={value} disabled={disabled} aria-label={ariaLabel}
        onChange={(e) => onChange(e.target.value)}>
        <option value="">{placeholder}</option>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    );
  }
  const pick = (o: SelectOption) => { onChange(o.value); setQuery(''); setOpen(false); };
  return (
    <div className="searchable-select" ref={wrapRef}>
      <input role="combobox" aria-expanded={open} aria-label={ariaLabel} disabled={disabled}
        className="searchable-select-input" autoComplete="off" spellCheck={false}
        placeholder={selected ? selected.label : placeholder}
        value={open ? query : (selected?.label ?? '')}
        onFocus={() => { setOpen(true); setQuery(''); setHighlight(0); }}
        onChange={(e) => {
          setQuery(e.target.value); setOpen(true); setHighlight(0);
          if (onSearch) {
            const q = e.target.value;
            window.clearTimeout((wrapRef.current as unknown as { _t?: number } | null)?._t);
            const t = window.setTimeout(() => onSearch(q.trim()), 300);
            if (wrapRef.current) (wrapRef.current as unknown as { _t?: number })._t = t;
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setHighlight((h) => Math.min(h + 1, filtered.length - 1)); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setHighlight((h) => Math.max(h - 1, 0)); }
          else if (e.key === 'Enter' && open && filtered[highlight]) { e.preventDefault(); pick(filtered[highlight]); }
          else if (e.key === 'Escape') setOpen(false);
        }} />
      {value && !disabled ? (
        <button
          type="button"
          className="searchable-clear"
          aria-label="Clear selection"
          data-tooltip="Clear selection"
          onClick={() => { onChange(''); setQuery(''); }}
        >
          <X size={13} aria-hidden="true" />
        </button>
      ) : null}
      <ChevronDown size={14} aria-hidden="true" className="searchable-chevron" />
      {open ? (
        <ul className="searchable-options" role="listbox" aria-label={ariaLabel}>
          {filtered.length === 0 ? <li className="searchable-empty">No matches</li> : filtered.map((o, i) => (
            <li key={o.value}>
              <button type="button" role="option" aria-selected={o.value === value}
                className={`searchable-option${i === highlight ? ' is-highlighted' : ''}`}
                onMouseEnter={() => setHighlight(i)} onClick={() => pick(o)}>{o.label}</button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* In-app feedback primitives (StackMate Neon, adapted).               */
/*                                                                     */
/* The console previously had NO toast/modal system — only inline      */
/* notice divs — which is why destructive actions fell back to the     */
/* browser's own native confirm dialog. These primitives replace all   */
/* native dialogs (Boss rule: everything in-app, never browser dialogs). */
/* ------------------------------------------------------------------ */

export type ToastTone = 'info' | 'success' | 'error';

export type ToastItem = { id: number; tone: ToastTone; message: string; count: number };

const ToastContext = createContext<{
  pushToast: (message: string, tone?: ToastTone) => void;
}>({ pushToast: () => undefined });

export function useToast() {
  return useContext(ToastContext);
}

/** Errors linger (operator must read them); success/info clear fast.
 *  Audit: toasts persisted across tabs and stacked duplicates. */
export const TOAST_TTL_MS: Record<ToastTone, number> = {
  info: 4000,
  success: 4000,
  error: 8000,
};
export const TOAST_MAX = 3;

/** Pure upsert: same message+tone bumps a ×n counter instead of
 *  stacking a duplicate; stack capped, oldest dropped first. */
export function upsertToast(
  current: ToastItem[],
  message: string,
  tone: ToastTone,
  id: number,
): ToastItem[] {
  const existing = current.find((t) => t.message === message && t.tone === tone);
  if (existing) {
    return current.map((t) => (t.id === existing.id ? { ...t, count: t.count + 1 } : t));
  }
  return [...current, { id, tone, message, count: 1 }].slice(-TOAST_MAX);
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextId = useRef(1);
  const timers = useRef(new Map<number, number>());

  const dismiss = useCallback((id: number) => {
    const timer = timers.current.get(id);
    if (timer !== undefined) window.clearTimeout(timer);
    timers.current.delete(id);
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);

  const arm = useCallback(
    (id: number, tone: ToastTone) => {
      const old = timers.current.get(id);
      if (old !== undefined) window.clearTimeout(old);
      timers.current.set(id, window.setTimeout(() => dismiss(id), TOAST_TTL_MS[tone]));
    },
    [dismiss],
  );

  const pushToast = useCallback(
    (message: string, tone: ToastTone = 'info') => {
      const id = nextId.current++;
      setToasts((current) => {
        const next = upsertToast(current, message, tone, id);
        // (Re)arm the surviving toast's timer — a deduped repeat
        // extends its life instead of expiring mid-read.
        const survivor = next.find((t) => t.message === message && t.tone === tone);
        if (survivor) arm(survivor.id, tone);
        for (const dropped of current) {
          if (!next.some((t) => t.id === dropped.id)) {
            const timer = timers.current.get(dropped.id);
            if (timer !== undefined) window.clearTimeout(timer);
            timers.current.delete(dropped.id);
          }
        }
        return next;
      });
    },
    [arm],
  );

  useEffect(() => {
    const map = timers.current;
    return () => { for (const timer of map.values()) window.clearTimeout(timer); };
  }, []);

  const value = useMemo(() => ({ pushToast }), [pushToast]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toast-stack" aria-live="polite">
        {toasts.map((toast) => (
          <div
            key={toast.id}
            className={`toast${toast.tone === 'info' ? '' : ` toast--${toast.tone}`}`}
            role={toast.tone === 'error' ? 'alert' : 'status'}
            onMouseEnter={() => {
              const timer = timers.current.get(toast.id);
              if (timer !== undefined) window.clearTimeout(timer);
            }}
            onMouseLeave={() => arm(toast.id, toast.tone)}
            onFocus={() => {
              const timer = timers.current.get(toast.id);
              if (timer !== undefined) window.clearTimeout(timer);
            }}
            onBlur={() => arm(toast.id, toast.tone)}
          >
            <p>
              {toast.message}
              {toast.count > 1 ? <span className="toast-count">×{formatCount(toast.count)}</span> : null}
            </p>
            <button
              type="button"
              onClick={() => dismiss(toast.id)}
              aria-label="Dismiss notification"
              data-tooltip="Dismiss notification"
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

/**
 * THE switch (audit: knob semantics inconsistent — opposite meanings
 * on different surfaces). One meaning everywhere: knob RIGHT + accent
 * track = on, knob LEFT + muted track = off, role="switch" with
 * aria-checked. Pages adopt this instead of hand-rolled toggles.
 */
export function Switch({
  checked,
  onChange,
  label,
  disabled = false,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      data-on={checked ? 'true' : 'false'}
      className="em-switch"
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="em-switch-knob" aria-hidden="true" />
    </button>
  );
}

/**
 * Controlled in-app confirmation. Replaces every native confirm dialog in
 * the console. `danger` renders the confirm action as the solid red button
 * (Neon rule) and `dangerNote` renders the red warning panel above the
 * buttons (the StackMate "danger-warning" pattern). A non-danger confirm
 * is the FILLED INDIGO button (Boss Q18, 2026-11-18) — the dialog's
 * main action. (Live StackMate uses outline-accent here; EcoMate's
 * form/dialog primary is filled indigo per Boss's call.)
 */
export function ConfirmDialog({
  open,
  title,
  body,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  danger = false,
  dangerNote,
  busy = false,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  body: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  dangerNote?: string;
  busy?: boolean;
  onConfirm: () => void | Promise<void>;
  onClose: () => void;
}) {
  const dialogRef = useDialogFocus(open);
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, busy, onClose]);

  if (!open) return null;

  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="dialog"
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        onClick={(event) => event.stopPropagation()}
      >
        <h2>{title}</h2>
        {typeof body === 'string' ? <p>{body}</p> : body}
        {dangerNote ? (
          <div className="dialog-warning">{dangerNote}</div>
        ) : null}
        <div className="dialog-actions">
          <button
            type="button"
            className="button"
            onClick={onClose}
            disabled={busy}
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            className={
              danger ? 'button button--danger-solid' : 'button button--accent'
            }
            onClick={() => void onConfirm()}
            disabled={busy}
          >
            {busy ? 'Working…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Generic in-app modal shell (forms, previews, prompt replacement). */
export function Modal({
  open,
  title,
  onClose,
  children,
  wide = false,
  footer,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
  /** Sticky action bar pinned to the dialog bottom while the body
   *  scrolls (long forms: New plan). Forms using it keep their submit
   *  button here via form="…" or a plain onClick. */
  footer?: ReactNode;
}) {
  const dialogRef = useDialogFocus(open);
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className={`dialog${wide ? ' dialog--wide' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(event) => event.stopPropagation()}
      >
        <h2>{title}</h2>
        {children}
        {footer ? <div className="dialog-footer">{footer}</div> : null}
      </div>
    </div>
  );
}

/**
 * Horizontally scrollable tab strip (R-BILLING-TABS).
 *
 * `.tabs` scrolls natively (`overflow-x: auto`) but hides its scrollbar,
 * so on desktop there was no way to reach cut-off tabs: no visible
 * scrollbar, and dragging a scroll container does nothing with a mouse.
 * This wrapper adds ‹ › buttons that appear only while there is more to
 * scroll in that direction, plus a fade at the overflowing edge. The
 * buttons scroll by ~80% of the visible width; keyboard users can still
 * Tab through the tab buttons (focus scrolls the strip into view).
 */
/** Roving-tabindex target for a tablist key press (WAI-APG tabs). */
export function nextTabIndex(
  key: string,
  current: number,
  count: number,
): number | null {
  if (count <= 0) return null;
  if (key === 'ArrowRight') return (current + 1) % count;
  if (key === 'ArrowLeft') return (current - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

export function ScrollableTabs({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  const stripRef = useRef<HTMLDivElement>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  // Roving tabindex: only the selected tab is in the Tab order;
  // ArrowLeft/Right/Home/End move between tabs (focus follows,
  // activation stays on click/Enter/Space per manual-activation APG).
  useEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    const tabs = Array.from(
      el.querySelectorAll<HTMLElement>('[role="tab"]'),
    );
    const selected = tabs.findIndex(
      (tab) => tab.getAttribute('aria-selected') === 'true',
    );
    tabs.forEach((tab, index) => {
      tab.tabIndex = index === (selected >= 0 ? selected : 0) ? 0 : -1;
    });
  }, [children]);

  const onTabKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const el = stripRef.current;
    if (!el) return;
    const tabs = Array.from(
      el.querySelectorAll<HTMLElement>('[role="tab"]:not([disabled])'),
    );
    const current = tabs.indexOf(document.activeElement as HTMLElement);
    if (current < 0) return;
    const next = nextTabIndex(event.key, current, tabs.length);
    if (next === null) return;
    event.preventDefault();
    tabs.forEach((tab, index) => {
      tab.tabIndex = index === next ? 0 : -1;
    });
    tabs[next].focus();
    tabs[next].scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };

  const update = useCallback(() => {
    const el = stripRef.current;
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 1);
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
  }, []);

  useEffect(() => {
    update();
    const el = stripRef.current;
    if (!el) return;
    window.addEventListener('resize', update);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(update);
      observer.observe(el);
    }
    return () => {
      window.removeEventListener('resize', update);
      observer?.disconnect();
    };
  }, [update, children]);

  const scrollBy = (direction: 1 | -1) => {
    const el = stripRef.current;
    if (!el) return;
    el.scrollBy({ left: direction * Math.max(160, el.clientWidth * 0.8), behavior: 'smooth' });
  };

  return (
    <div
      className="tabs-scroll"
      data-can-left={canScrollLeft}
      data-can-right={canScrollRight}
    >
      {canScrollLeft ? (
        <button
          type="button"
          className="tabs-scroll-btn tabs-scroll-btn--left"
          onClick={() => scrollBy(-1)}
          aria-label="Scroll tabs left"
        >
          ‹
        </button>
      ) : null}
      <div
        className="tabs"
        role="tablist"
        aria-label={label}
        ref={stripRef}
        onScroll={update}
        onKeyDown={onTabKeyDown}
      >
        {children}
      </div>
      {canScrollRight ? (
        <button
          type="button"
          className="tabs-scroll-btn tabs-scroll-btn--right"
          onClick={() => scrollBy(1)}
          aria-label="Scroll tabs right"
        >
          ›
        </button>
      ) : null}
    </div>
  );
}
