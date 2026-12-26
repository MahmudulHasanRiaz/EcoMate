import { Link, Navigate, useLocation } from '@tanstack/react-router';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  BookOpen,
  Building,
  ChartColumn,
  CreditCard,
  Gauge,
  Globe,
  HelpCircle,
  Images,
  Layers,
  LayoutDashboard,
  LayoutTemplate,
  ListChecks,
  MessagesSquare,
  Newspaper,
  Puzzle,
  Quote,
  Scale,
  ScrollText,
  ChevronDown,
  Search as SearchIcon,
  Settings as SettingsIcon,
  ShieldCheck,
  FlaskConical,
  Tags,
  UserPlus,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { useAuth } from '../auth';
import { useBranding } from '../lib/branding';
import { readNavCollapsed, writeNavCollapsed } from '../lib/nav-collapse';
import { AccountMenu } from './account-menu';
import { MfaSetupBanner } from './mfa-setup-banner';
import { NotificationsBell } from './notifications-bell';
import { useLanguage } from '../lib/i18n';
import { SessionSplash } from './session-splash';
import { SearchPalette } from './search-palette';
import { isNavActive } from './ui';

/* Nav icons (lucide-react 1.x: Building / ChartColumn are the current
 * names — Building2 / BarChart3 were removed as deprecated aliases).
 * Group labels are VISIBLE (audit 2026-12-26: 24 flat items, admin
 * pages below the fold with no grouping cue). `badge` is the error/
 * count slot: set it only from real data — no shell-level counts
 * exist yet, so no item carries one today. */
const NAV_GROUPS: {
  label: string;
  items: { to: string; label: string; icon: LucideIcon; badge?: number; badgeLabel?: string }[];
}[] = [
  {
    label: 'Overview',
    items: [{ to: '/', label: 'Overview', icon: LayoutDashboard }],
  },
  {
    label: 'Tenants',
    items: [
      { to: '/tenants', label: 'Tenants', icon: Building },
      { to: '/leads', label: 'Leads', icon: UserPlus },
      { to: '/inbox', label: 'Inbox', icon: MessagesSquare },
    ],
  },
  {
    label: 'Billing',
    items: [
      { to: '/billing', label: 'Billing', icon: CreditCard },
      { to: '/plans', label: 'Plans', icon: Layers },
      { to: '/features', label: 'Features', icon: ListChecks },
    ],
  },
  {
    label: 'Pricing',
    items: [
      { to: '/pricing/rate-cards', label: 'Rate cards', icon: Tags },
      { to: '/pricing/margin', label: 'Margin', icon: Scale },
      { to: '/pricing/what-if', label: 'What-if', icon: FlaskConical },
      { to: '/pricing/approvals', label: 'Approvals', icon: ShieldCheck },
    ],
  },
  {
    label: 'Platform',
    items: [
      { to: '/domains', label: 'Domains', icon: Globe },
      { to: '/usage', label: 'Usage', icon: Gauge },
      { to: '/metrics', label: 'Metrics', icon: ChartColumn },
      { to: '/add-ons', label: 'Add-ons', icon: Puzzle },
    ],
  },
  {
    label: 'Website',
    items: [
      { to: '/landing', label: 'Landing', icon: LayoutTemplate },
      { to: '/media', label: 'Media', icon: Images },
      { to: '/case-studies', label: 'Case studies', icon: BookOpen },
      { to: '/blog', label: 'Blog', icon: Newspaper },
      { to: '/client-reviews', label: 'Client Reviews', icon: Quote },
    ],
  },
  {
    label: 'Administration',
    items: [
      { to: '/settings', label: 'Settings', icon: SettingsIcon },
      { to: '/users', label: 'Users', icon: Users },
      { to: '/audit', label: 'Audit', icon: ScrollText },
      { to: '/help', label: 'Help', icon: HelpCircle },
    ],
  },
];

let savedNavScrollTop = 0;

function BrandMark() {
  const { platformName, logoUrl } = useBranding();
  if (logoUrl) {
    return (
      <img
        className="brand-logo-img"
        src={logoUrl}
        alt={`${platformName} logo`}
      />
    );
  }
  // Lettermark fallback (D2): the platform initial, never a bare square.
  return (
    <span className="brand-mark" aria-hidden>
      {platformName.slice(0, 1).toUpperCase()}
    </span>
  );
}

/* StackMate collapse/expand icons, verbatim paths (panel + arrow). */
function SidebarExpandIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <line x1="9" y1="3" x2="9" y2="21" />
      <line x1="12" y1="12" x2="17" y2="12" />
      <polyline points="14,9 17,12 14,15" />
    </svg>
  );
}

function SidebarCollapseIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <line x1="9" y1="3" x2="9" y2="21" />
      <line x1="12" y1="12" x2="17" y2="12" />
      <polyline points="15,9 12,12 15,15" />
    </svg>
  );
}

/**
 * Console shell (StackMate Neon layout, EcoMate landing-indigo accent).
 *
 * - Topbar (48px, sticky, all widths): mobile hamburger + brand (mobile
 *   only), the global search button (desktop, centered), and the account
 *   menu at the right end. The account widget moved here from the sidebar
 *   bottom — it is no longer in the sidebar at all.
 * - Sidebar: brand, nav (icon + label), and the collapse/extend toggle
 *   in the bottom corner — the spot the account widget vacated. Collapsing
 *   turns the sidebar into a 64px icon rail (desktop only; mobile keeps
 *   the drawer). The state persists in localStorage.
 * - secondaryNav: an optional second nav column beside the content (used
 *   by Settings). Entering a page with a secondary nav collapses the main
 *   menu VISUALLY ONLY — the stored pin is untouched, so leaving restores
 *   it. Only an explicit toggle press persists (StackMate pin rule). The
 *   hover expansion is suppressed on these pages (data-secondary-nav):
 *   the push would shift the secondary nav's links under the pointer.
 * - Hovering the collapsed rail expands the sidebar as an OVERLAY
 *   (audit 2026-12-27: the in-flow push shoved content sideways and
 *   the rail had no tooltips). The grid column stays rail-width, the
 *   canvas never moves, and rail items carry tooltips whenever the
 *   overlay is suppressed (secondary-nav pages / right after toggle).
 * - After a toggle click the hover expansion is suppressed until the
 *   pointer leaves the sidebar (data-flyout-suppressed): without this,
 *   collapsing leaves the pointer resting over the rail, the hover
 *   re-expands at once, and the click looks like it did nothing (Boss,
 *   2026-11-18).
 */
export function AppShell({
  children,
  secondaryNav,
}: {
  children: ReactNode;
  secondaryNav?: ReactNode;
}) {
  const { session, sessionStatus } = useAuth();
  const { platformName } = useBranding();
  const { t } = useLanguage();
  const pathname = useLocation({ select: (location) => location.pathname });
  const [navOpen, setNavOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchActionsFirst, setSearchActionsFirst] = useState(false);
  const [navCollapsed, setNavCollapsed] = useState<boolean>(() =>
    secondaryNav ? true : readNavCollapsed(),
  );
  // True right after a toggle click, until the pointer leaves the sidebar
  // (or focus moves anywhere — keyboard users). Gates the hover flyout so
  // a collapse is actually visible instead of being masked by the flyout.
  // Focus clears it at the shell level, not just inside the sidebar:
  // after a keyboard collapse + blur, the next Tab lands on the hamburger
  // (the element after the toggle in tab order), so an aside-only focus
  // handler would leave the flyout suppressed for a whole Tab cycle.
  const [flyoutSuppressed, setFlyoutSuppressed] = useState(false);
  const sidebarRef = useRef<HTMLElement>(null);
  const [navCanScrollDown, setNavCanScrollDown] = useState(false);
  const updateNavScrollHint = () => {
    const el = sidebarRef.current;
    if (!el) return;
    // Remember across the per-route shell remount (router renders a
    // fresh AppShell per route) so the nav does not jump to the top.
    savedNavScrollTop = el.scrollTop;
    setNavCanScrollDown(el.scrollTop + el.clientHeight < el.scrollHeight - 4);
  };
  useEffect(() => {
    const el = sidebarRef.current;
    if (el && savedNavScrollTop > 0) el.scrollTop = savedNavScrollTop;
    updateNavScrollHint();
    window.addEventListener('resize', updateNavScrollHint);
    return () => window.removeEventListener('resize', updateNavScrollHint);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Cmd/Ctrl+K opens the search palette from anywhere in the console.
  // Skipped while typing in a text field, so it never hijacks input.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.key.toLowerCase() === 'k'
      ) {
        const target = event.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.isContentEditable)
        ) {
          return;
        }
        event.preventDefault();
        setSearchActionsFirst(false);
        setSearchOpen(true);
        return;
      }
      // C = command/actions palette (chunk D), only when not typing
      // and no modifier is held, so it never hijacks text or shortcuts.
      if (
        event.key.toLowerCase() === 'c' &&
        !event.metaKey && !event.ctrlKey && !event.altKey
      ) {
        const target = event.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable)
        ) {
          return;
        }
        event.preventDefault();
        setSearchActionsFirst(true);
        setSearchOpen(true);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  // Session check before render: while boot auth is unresolved show
  // the branded splash — redirecting on the initial null session is
  // what flashed the login page on every reload.
  if (sessionStatus === 'loading') return <SessionSplash />;
  if (!session) return <Navigate to="/login" />;

  const toggleCollapsed = () => {
    setNavCollapsed((current) => {
      const next = !current;
      writeNavCollapsed(next);
      return next;
    });
  };

  return (
    <div
      className="shell"
      data-nav-open={navOpen ? 'true' : 'false'}
      data-nav-collapsed={navCollapsed ? 'true' : 'false'}
      data-secondary-nav={secondaryNav ? 'true' : 'false'}
      data-flyout-suppressed={flyoutSuppressed ? 'true' : 'false'}
      onFocus={() => setFlyoutSuppressed(false)}
    >
      <a className="skip-link" href="#main-content">
        {t('Skip to content')}
      </a>
      <button
        type="button"
        className="sidebar-backdrop"
        aria-label={t('Close navigation')}
        onClick={() => setNavOpen(false)}
      />
      <aside
        id="console-nav"
        className="sidebar"
        ref={sidebarRef}
        onScroll={updateNavScrollHint}
        onMouseLeave={() => setFlyoutSuppressed(false)}
      >
        <Link to="/" className="brand" onClick={() => setNavOpen(false)}>
          <BrandMark />
          <span className="brand-name">
            <strong>{platformName}</strong>
          </span>
        </Link>
        <nav className="nav" aria-label={t('SaaS navigation')}>
          {NAV_GROUPS.map((group) => (
            <div
              className="nav-group"
              key={group.label}
              role="group"
              aria-label={t(group.label)}
            >
              <div className="nav-group-label" aria-hidden="true">
                {t(group.label)}
              </div>
              {group.items.map((item) => {
                const Icon = item.icon;
                return (
                  <Link
                    key={item.to}
                    to={item.to}
                    className={`nav-link${isNavActive(pathname, item.to) ? ' nav-link--active' : ''}`}
                    aria-current={isNavActive(pathname, item.to) ? 'page' : undefined}
                    aria-label={t(item.label)}
                    data-tooltip={t(item.label)}
                    onClick={() => setNavOpen(false)}
                  >
                    <Icon size={16} strokeWidth={2} aria-hidden="true" />
                    <span className="nav-label">{t(item.label)}</span>
                    {item.badge ? (
                      <span
                        className="nav-badge"
                        aria-label={item.badgeLabel ?? String(item.badge)}
                      >
                        {item.badge}
                      </span>
                    ) : null}
                  </Link>
                );
              })}
            </div>
          ))}
        </nav>
        {navCanScrollDown ? (
          <button
            type="button"
            className="nav-scroll-hint"
            aria-label={t('Scroll navigation')}
            onClick={() =>
              sidebarRef.current?.scrollBy({ top: 240, behavior: 'smooth' })
            }
          >
            <ChevronDown size={16} strokeWidth={2} aria-hidden="true" />
          </button>
        ) : null}
        <button
          type="button"
          className="nav-collapse-btn"
          aria-label={navCollapsed ? t('Expand menu') : t('Collapse menu')}
          data-tooltip={navCollapsed ? t('Expand menu') : t('Collapse menu')}
          aria-expanded={!navCollapsed}
          onClick={(event) => {
            toggleCollapsed();
            // Suppress the hover flyout until the pointer leaves the
            // sidebar: after collapsing, the pointer rests over the rail
            // and the flyout would re-open at once, making the click look
            // like it did nothing (the toggle label flips but the menu
            // still looks expanded — the next click then feels reversed).
            setFlyoutSuppressed(true);
            // The flyout opens on :focus-within, so without this the
            // button keeps focus after collapsing and the sidebar stays
            // expanded as an overlay instead of visibly collapsing to
            // the 64px rail. Blurring lets the rail actually collapse;
            // keyboard users still get the flyout by tabbing to a link.
            event.currentTarget.blur();
          }}
        >
          {navCollapsed ? <SidebarExpandIcon /> : <SidebarCollapseIcon />}
          <span className="nav-label">
            {navCollapsed ? t('Expand menu') : t('Collapse menu')}
          </span>
        </button>
      </aside>
      <div className="shell-main">
        <div className="topbar">
          <button
            type="button"
            className="hamburger"
            aria-label={navOpen ? t('Close navigation') : t('Open navigation')}
            aria-expanded={navOpen}
            aria-controls="console-nav"
            onClick={() => setNavOpen((open) => !open)}
          >
            ☰
          </button>
          <Link
            to="/"
            className="brand brand--topbar"
            onClick={() => setNavOpen(false)}
          >
            <BrandMark />
            <span>
              <strong>{platformName}</strong>
            </span>
          </Link>
          <div className="topbar-search">
            <button
              type="button"
              className="search-trigger"
              aria-label={t('Search the console')}
              onClick={() => { setSearchActionsFirst(false); setSearchOpen(true); }}
            >
              <SearchIcon size={16} strokeWidth={2} aria-hidden="true" />
              <span className="search-trigger-label">{t('Search tenants, users, invoices…')}</span>
              <kbd className="search-trigger-kbd">⌘K</kbd>
            </button>
          </div>
          <div className="topbar-right">
            <button
              type="button"
              className="search-trigger search-trigger--icon"
              aria-label={t('Search the console')}
              onClick={() => { setSearchActionsFirst(false); setSearchOpen(true); }}
            >
              <SearchIcon size={16} strokeWidth={2} aria-hidden="true" />
            </button>
            <Link
              to="/help"
              className="search-trigger"
              style={{ width: 36, padding: 0, justifyContent: 'center', textDecoration: 'none' }}
              aria-label={t('Help & tutorials')}
              data-tooltip={t('Help & tutorials')}
            >
              <HelpCircle size={16} strokeWidth={2} aria-hidden="true" />
            </Link>
            <NotificationsBell />
            <AccountMenu />
          </div>
        </div>
        {secondaryNav ? (
          <div className="shell-body">
            {secondaryNav}
            <main className="main" id="main-content" tabIndex={-1}>
              <MfaSetupBanner />
              {children}
            </main>
          </div>
        ) : (
          <main className="main" id="main-content" tabIndex={-1}>
            <MfaSetupBanner />
            {children}
          </main>
        )}
        <footer className="shell-footer">
          <span>
            {platformName} · {t('SaaS console')}
          </span>
        </footer>
      </div>
      <SearchPalette open={searchOpen} actionsFirst={searchActionsFirst} onClose={() => setSearchOpen(false)} />
    </div>
  );
}
