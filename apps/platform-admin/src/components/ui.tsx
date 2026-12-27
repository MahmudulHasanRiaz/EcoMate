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
import { formatStatus, statusTone } from '../lib/format';

export function StatusBadge({ status }: { status: string }) {
  return (
    <span className={`badge badge--${statusTone(status)}`}>
      {formatStatus(status)}
    </span>
  );
}

/**
 * Explanatory text lives behind an info button (Boss rule: no
 * subtitle/description garbage under headings). Click toggles a
 * small popover; the text is still reachable, never a wall.
 */
export function InfoTooltip({ text, label }: { text: string; label?: string }) { return <InfoTip text={text} label={label} />; }

export function InfoTip({ text, label = 'More information' }: { text: string; label?: string }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);
  // ⓘ popovers close like menus: Escape, outside pointer, or focus
  // leaving. (Route change unmounts the page, which closes it too.)
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open ]);
  return (
    <span className="info-tip" ref={wrapRef}>
      <button
        type="button"
        className="info-tip-btn"
        aria-label={label}
        aria-expanded={open}
        onClick={(event) => { event.stopPropagation(); setOpen(!open); }}
      >
        <Info size={14} aria-hidden="true" />
      </button>
      {open ? <span className="info-tip-pop" role="note">{text}</span> : null}
    </span>
  );
}

/** Search/filter chrome only earns its space once a list is long
 *  enough to need it (audit: chrome for 0–1 website items). An active
 *  search/filter always keeps the chrome, or the operator could not
 *  clear it. */
export const LIST_CHROME_THRESHOLD = 8;
export function showListChrome(count: number, active = false): boolean {
  return active || count > LIST_CHROME_THRESHOLD;
}

export function PageHeader({
  eyebrow,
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
      <div>
        {eyebrow ? <p className="eyebrow">{eyebrow}</p> : null}
        <h1>{title}{description ? <InfoTip text={description} /> : null}</h1>
      </div>
      {actions ? <div className="page-actions">{actions}</div> : null}
    </header>
  );
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return <p className="muted-note">{label}</p>;
}

/**
 * Skeleton loading bars (live StackMate settings): ~5–6 full-width grey
 * bars (~24px high, gap ~16) shown while a page loads, instead of a
 * bare "Loading…" line. `rows` defaults to 5; the last bar is short.
 */
export function Skeleton({ rows = 5 }: { rows?: number }) {
  return (
    <div className="skeleton" aria-label="Loading" role="status">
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
    <div className="metric-grid" aria-label="Loading" role="status">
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
    <section className="card" aria-label="Loading" role="status">
      <Skeleton rows={rows} />
    </section>
  );
}

/**
 * Shared empty state (live StackMate pattern): centred icon + 14px
 * semibold title + 13px muted body, ~48px top padding. The body
 * (children) carries the explanation and any action link.
 */
export function EmptyState({
  icon: Icon,
  title,
  children,
}: {
  icon: LucideIcon;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <span className="empty-state-icon" aria-hidden="true">
        <Icon size={20} strokeWidth={2} />
      </span>
      <p className="empty-state-title">{title}</p>
      {children ? <div className="empty-state-body">{children}</div> : null}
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
  // Absent = hidden: no pagination chrome for an empty list.
  if (total === 0) return null;
  const from = (page - 1) * limit + 1;
  const to = Math.min(page * limit, total);
  const last = Math.max(1, totalPages);
  return (
    <div className="pager">
      <span className="pager-count">
        Showing {from}–{to} of {total}
      </span>
      <label className="pager-size">
        <span>Rows per page</span>
        <select
          value={limit}
          onChange={(event) => onLimit(Number(event.target.value))}
          aria-label="Rows per page"
        >
          {[10, 20, 50].map((size) => (
            <option key={size} value={size}>
              {size}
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
      previouslyFocused?.focus?.();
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

export type SelectOption = { value: string; label: string; disabled?: boolean };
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
      <select value={value} disabled={disabled} aria-label={ariaLabel}
        onChange={(e) => onChange(e.target.value)}>
        <option value="">{placeholder}</option>
        {options.map((o) => <option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>)}
      </select>
    );
  }
  const pick = (o: SelectOption) => { if (o.disabled) return; onChange(o.value); setQuery(''); setOpen(false); };
  return (
    <div className="searchable-select" ref={wrapRef}>
      <input role="combobox" aria-expanded={open} aria-label={ariaLabel} disabled={disabled}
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
      {open ? (
        <ul className="searchable-options" role="listbox" aria-label={ariaLabel}>
          {filtered.length === 0 ? <li className="searchable-empty">No matches</li> : filtered.map((o, i) => (
            <li key={o.value}>
              <button type="button" role="option" aria-selected={o.value === value} disabled={o.disabled}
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

export type ToastItem = { id: number; tone: ToastTone; message: string; count?: number };

export const TOAST_MAX = 4;
export const TOAST_TTL_MS: Record<ToastTone, number> = { info: 5000, success: 5000, error: 9000 };

/** Dedupe identical message+tone by bumping count; cap stack. */
export function upsertToast(list: ToastItem[], message: string, tone: ToastTone, id: number): ToastItem[] {
  const existing = list.find((t) => t.message === message && t.tone === tone);
  if (existing) return list.map((t) => (t === existing ? { ...t, count: (t.count ?? 1) + 1 } : t));
  const next = [...list, { id, tone, message, count: 1 }];
  return next.length > TOAST_MAX ? next.slice(next.length - TOAST_MAX) : next;
}

/* Cached paint store: last good payload per key, painted instantly
   on revisit while fresh data loads. */
const cachedStore = new Map<string, unknown>();
export function getCached<T>(key: string): T | undefined { return cachedStore.get(key) as T | undefined; }
export function setCached(key: string, value: unknown): void { cachedStore.set(key, value); }
export function clearCached(key?: string): void { if (key) cachedStore.delete(key); else cachedStore.clear(); }
export function useCachedData<T>(key: string, loader: () => Promise<T>): { data: T | undefined; error: string | null; reload: () => void } {
  const [data, setData] = useState<T | undefined>(() => getCached<T>(key));
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    loader().then((v) => { if (alive) { setCached(key, v); setData(v); setError(null); } })
      .catch((e) => { if (alive) setError(e instanceof Error ? e.message : 'Failed to load'); });
    return () => { alive = false; };
    // loader identity intentionally not a dep: key+tick drive reloads
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick]);
  return { data, error, reload: () => setTick((t) => t + 1) };
}

/** Segment-boundary nav matching (Users highlight bug). */
export function isNavActive(pathname: string, href: string): boolean {
  if (href === '/') return pathname === '/';
  return pathname === href || pathname.startsWith(`${href}/`);
}

/** Roving tabindex: arrows wrap, Home/End jump, else null. */
export function nextTabIndex(key: string, current: number, count: number): number | null {
  if (count <= 0) return null;
  if (key === 'ArrowRight') return (current + 1) % count;
  if (key === 'ArrowLeft') return (current - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

const ToastContext = createContext<{
  pushToast: (message: string, tone?: ToastTone) => void;
}>({ pushToast: () => undefined });

export function useToast() {
  return useContext(ToastContext);
}


export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextId = useRef(1);

  const pushToast = useCallback((message: string, tone: ToastTone = 'info') => {
    const id = nextId.current++;
    setToasts((current) => upsertToast(current, message, tone, id));
    window.setTimeout(() => {
      setToasts((current) => current.filter((toast) => toast.id !== id));
    }, TOAST_TTL_MS[tone]);
  }, []);

  const dismiss = useCallback((id: number) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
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
          >
            <p>{toast.message}{(toast.count ?? 1) > 1 ? ` ×${toast.count}` : ''}</p>
            <button
              type="button"
              onClick={() => dismiss(toast.id)}
              aria-label="Dismiss notification"
            >
              ×
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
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
  confirmDisabled = false,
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
  /** Typed-confirmation gate: confirm stays disabled until matched. */
  confirmDisabled?: boolean;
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
            disabled={busy || confirmDisabled}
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
        <div className="dialog-head">
          <h2>{title}</h2>
          <button
            type="button"
            className="dialog-close"
            aria-label="Close"
            onClick={onClose}
          >
            <X size={18} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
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
