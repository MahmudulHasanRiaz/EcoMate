import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useLocation, useNavigate } from '@tanstack/react-router';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  HelpCircle,
  Keyboard,
  KeyRound,
  LogOut,
  Settings as SettingsIcon,
  ShieldCheck,
  SunMoon,
  Languages,
  User,
  type LucideIcon,
} from 'lucide-react';
import { useAuth } from '../auth';
import { fetchApiHealth } from '../lib/api-status';
import { userAvatarUrl } from '../lib/media';
import {
  applyTheme,
  resolveThemeChoice,
  type ThemeChoice,
} from '../lib/theme';
import { roleLabel } from '../lib/users';
import { useLanguage } from '../lib/i18n';
import { Avatar } from './avatar';
import { ChangePasswordDialog, ProfileDialog, ShortcutsDialog } from './account-dialogs';

/* ------------------------------------------------------------------ */
/* Menu — dropdown (StackMate primitives pattern). Outside click + Esc  */
/* close, arrow keys cycle items, focus returns to the trigger on      */
/* close. Any MenuItem click closes the menu after its action runs.    */
/* ------------------------------------------------------------------ */

const MenuContext = createContext<{
  close: () => void;
  /** Id of the one open submenu (null = none). Submenus are coordinated
   *  here so Theme and Language can never stack/swap: previously each
   *  MenuSub owned its state, both fly-outs occupied the same spot, and
   *  a click aimed at "Light" landed on "বাংলা" (audit 2026-12-26). */
  openSubId: string | null;
  setOpenSubId: (id: string | null) => void;
}>({
  close: () => undefined,
  openSubId: null,
  setOpenSubId: () => undefined,
});

export function Menu({
  trigger,
  triggerLabel,
  triggerClassName,
  children,
}: {
  trigger: ReactNode;
  triggerLabel: string;
  triggerClassName?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [openSubId, setOpenSubId] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const location = useLocation();

  const close = useCallback(() => {
    setOpen(false);
    setOpenSubId(null);
    triggerRef.current?.focus();
  }, []);

  // Menus never survive navigation (audit: ⋯ menu stayed over Billing).
  const pathname = location.pathname;
  useEffect(() => {
    setOpen(false);
    setOpenSubId(null);
  }, [pathname]);

  const menuItems = useCallback(
    () =>
      Array.from(
        wrapRef.current?.querySelectorAll<HTMLElement>(
          '[role="menuitem"], [role="menuitemradio"]',
        ) ?? [],
      ),
    [],
  );

  const focusItem = useCallback(
    (index: number) => {
      const items = menuItems();
      if (items.length === 0) return;
      const next = items[(index + items.length) % items.length];
      next?.focus();
    },
    [menuItems],
  );

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
        setOpenSubId(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, close]);

  const onWrapKeyDown = (e: React.KeyboardEvent) => {
    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setOpen(true);
        const last = e.key === 'ArrowUp';
        window.requestAnimationFrame(() => {
          const items = menuItems();
          items[last ? items.length - 1 : 0]?.focus();
        });
      }
      return;
    }
    if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      focusItem(e.key === 'Home' ? 0 : -1);
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const items = menuItems();
      const activeIdx = items.findIndex((el) => el === document.activeElement);
      if (activeIdx === -1) {
        focusItem(e.key === 'ArrowDown' ? 0 : items.length - 1);
      } else {
        focusItem(activeIdx + (e.key === 'ArrowDown' ? 1 : -1));
      }
    }
  };

  return (
    <div className="menu-wrap" ref={wrapRef} onKeyDown={onWrapKeyDown}>
      <button
        type="button"
        ref={triggerRef}
        className={triggerClassName}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={triggerLabel}
        onClick={() => setOpen((v) => !v)}
      >
        {trigger}
      </button>
      {open ? (
        <MenuContext.Provider
          value={{
            close: () => { setOpen(false); setOpenSubId(null); },
            openSubId,
            setOpenSubId,
          }}
        >
          <div className="menu" role="menu" aria-label={triggerLabel}>
            {children}
          </div>
        </MenuContext.Provider>
      ) : null}
    </div>
  );
}

export function MenuHeader({ children }: { children: ReactNode }) {
  return <div className="menu-header">{children}</div>;
}

export function MenuSectionLabel({ children }: { children: ReactNode }) {
  return <div className="menu-section-label">{children}</div>;
}

export function MenuDivider() {
  return <div className="menu-divider" role="separator" />;
}

export function MenuItem({
  icon: Icon,
  children,
  onClick,
  danger,
  checked,
  role = 'menuitem',
}: {
  icon?: LucideIcon;
  children: ReactNode;
  onClick?: () => void;
  danger?: boolean;
  checked?: boolean;
  role?: 'menuitem' | 'menuitemradio';
}) {
  const { close } = useContext(MenuContext);
  return (
    <button
      type="button"
      role={role}
      aria-checked={role === 'menuitemradio' ? (checked ?? false) : undefined}
      data-danger={danger || undefined}
      className="menu-item"
      onClick={() => {
        onClick?.();
        close();
      }}
    >
      {Icon ? <Icon size={16} strokeWidth={2} aria-hidden="true" /> : null}
      <span className="menu-item-label">{children}</span>
      {checked ? (
        <span className="menu-item-check" aria-hidden="true">
          <Check size={16} strokeWidth={2} />
        </span>
      ) : null}
    </button>
  );
}

/* ------------------------------------------------------------------ */
/* MenuSub — a submenu row inside a Menu (account menu "Theme"). The   */
/* fly-out opens to the LEFT of the menu (the account menu sits at the */
/* right edge). Hover opens it; click/Enter opens; ArrowLeft opens,    */
/* ArrowRight closes. A 150ms close delay bridges the 4px gap between   */
/* the trigger row and the panel so the pointer can travel across it   */
/* without the submenu vanishing.                                      */
/* ------------------------------------------------------------------ */

export function MenuSub({
  icon: Icon,
  label,
  children,
}: {
  icon?: LucideIcon;
  label: string;
  children: ReactNode;
}) {
  const { openSubId, setOpenSubId } = useContext(MenuContext);
  const id = useId();
  const open = openSubId === id;
  const openTimer = useRef<number | null>(null);
  const closeTimer = useRef<number | null>(null);
  // How the submenu was opened: a click on a hover-opened submenu PINS
  // it (must not toggle-close under the pointer — Boss bug); a second
  // click closes. Click-opened submenus toggle on click as usual.
  const pinnedRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const clearTimers = useCallback(() => {
    if (openTimer.current !== null) window.clearTimeout(openTimer.current);
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    openTimer.current = null;
    closeTimer.current = null;
  }, []);
  useEffect(() => clearTimers, [clearTimers]);
  useEffect(() => { if (!open) pinnedRef.current = false; }, [open]);

  const openNow = useCallback(() => {
    clearTimers();
    setOpenSubId(id);
  }, [clearTimers, id, setOpenSubId]);
  const closeNow = useCallback(() => {
    clearTimers();
    pinnedRef.current = false;
    if (openSubId === id) setOpenSubId(null);
  }, [clearTimers, id, openSubId, setOpenSubId]);

  // Hover intent: crossing the sibling row on the way elsewhere must not
  // swap submenus — open only after a short dwell, close after a grace
  // period that bridges the 4px gap to the fly-out.
  const onMouseEnter = () => {
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    if (open) return;
    openTimer.current = window.setTimeout(() => setOpenSubId(id), 140);
  };
  const onMouseLeave = () => {
    if (openTimer.current !== null) window.clearTimeout(openTimer.current);
    if (pinnedRef.current) return;
    closeTimer.current = window.setTimeout(() => {
      if (openSubId === id) setOpenSubId(null);
    }, 260);
  };

  const onTriggerClick = () => {
    if (!open) {
      pinnedRef.current = true;
      openNow();
    } else if (!pinnedRef.current) {
      pinnedRef.current = true; // pin the hover-opened submenu
      clearTimers();
    } else {
      closeNow();
    }
  };

  const openAndFocus = () => {
    pinnedRef.current = true;
    openNow();
    window.requestAnimationFrame(() => {
      panelRef.current
        ?.querySelector<HTMLElement>('[role="menuitem"], [role="menuitemradio"]')
        ?.focus();
    });
  };

  return (
    <div
      className="menu-sub-wrap"
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      <button
        type="button"
        ref={triggerRef}
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? `${id}-panel` : undefined}
        className="menu-item"
        onClick={onTriggerClick}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft' || e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openAndFocus();
          } else if (e.key === 'ArrowRight') {
            e.preventDefault();
            closeNow();
          }
        }}
      >
        {Icon ? <Icon size={16} strokeWidth={2} aria-hidden="true" /> : null}
        <span className="menu-item-label">{label}</span>
        <ChevronLeft
          size={16}
          strokeWidth={2}
          aria-hidden="true"
          className="menu-sub-chevron"
        />
      </button>
      {open ? (
        <div
          ref={panelRef}
          id={`${id}-panel`}
          className="menu-sub"
          role="menu"
          aria-label={label}
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight') {
              e.preventDefault();
              closeNow();
              triggerRef.current?.focus();
            }
          }}
        >
          {children}
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Account menu — StackMate Neon, landing-indigo accent. ONE button    */
/* (avatar + name + chevron) in the topbar opens a ~320px dark menu:   */
/* header (avatar, name, email, role), "Manage" (Profile, Change      */
/* password, Theme/Language submenus), a live API Status row, then     */
/* Sign out. The theme choice lives ONLY here — there is no           */
/* standalone theme toggle anywhere else in the console.               */
/*                                                                     */
/* Profile and Change password open CENTRED MODAL DIALOGS (live        */
/* StackMate) — they do not navigate. MFA setup + recovery codes live  */
/* on /account, reached from the Profile dialog's 2FA row. There is    */
/* Settings/Security/Help/Shortcuts entries (audit 2026-12-27).        */
/* Security lands on the policy section for SUPERADMIN, own 2FA        */
/* otherwise (inaccessible surfaces stay hidden, never locked).        */
/* the console theme; Status reads GET /api/health once per session.   */
/* ------------------------------------------------------------------ */

const THEME_CHOICES: { key: ThemeChoice; label: string }[] = [
  { key: 'system', label: 'System' },
  { key: 'dark', label: 'Dark' },
  { key: 'light', label: 'Light' },
];

type ApiStatus = 'checking' | 'ok' | 'down';

function useApiStatus(): ApiStatus {
  const { api } = useAuth();
  const [status, setStatus] = useState<ApiStatus>('checking');
  useEffect(() => {
    let alive = true;
    void fetchApiHealth(() =>
      api('/health')
        .then((r) => r.ok)
        .catch(() => false),
    ).then((ok) => {
      if (alive) setStatus(ok ? 'ok' : 'down');
    });
    return () => {
      alive = false;
    };
  }, [api]);
  return status;
}

export function AccountMenu() {
  const { session, logout } = useAuth();
  const navigate = useNavigate();
  const { lang, setLang, t } = useLanguage();
  const [themeChoice, setThemeChoice] = useState<ThemeChoice>(() =>
    resolveThemeChoice(),
  );
  const [profileOpen, setProfileOpen] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const apiStatus = useApiStatus();

  if (!session) return null;
  const { user } = session;

  const chooseTheme = (choice: ThemeChoice) => {
    setThemeChoice(choice);
    applyTheme(choice);
  };

  return (
    <>
      <Menu
        triggerLabel={t('Account menu')}
        triggerClassName="account-btn"
        trigger={
          <>
            <Avatar
              name={user.name}
              email={user.email}
              avatarUrl={userAvatarUrl(user)}
            />
            <span className="account-name">{user.name}</span>
            <ChevronDown
              size={14}
              strokeWidth={2}
              className="account-chevron"
            />
          </>
        }
      >
      <MenuHeader>
        <Avatar
          name={user.name}
          email={user.email}
          avatarUrl={userAvatarUrl(user)}
          size="lg"
        />
        <div className="menu-header-body">
          <div className="menu-header-name">{user.name}</div>
          <div className="menu-header-sub">{user.email}</div>
          <div className="menu-header-roles">
            <span className="badge badge--muted">{roleLabel(user.role)}</span>
          </div>
        </div>
      </MenuHeader>
      <MenuDivider />
      <MenuItem icon={User} onClick={() => setProfileOpen(true)}>
        {t('Profile')}
      </MenuItem>
      <MenuItem icon={KeyRound} onClick={() => setPasswordOpen(true)}>
        {t('Change password')}
      </MenuItem>
      <MenuDivider />
      <MenuItem
        icon={SettingsIcon}
        onClick={() => void navigate({ to: '/settings' })}
      >
        {t('Settings')}
      </MenuItem>
      <MenuItem
        icon={ShieldCheck}
        onClick={() =>
          user.role === 'SUPERADMIN'
            ? void navigate({
                to: '/settings/$sectionId',
                params: { sectionId: 'security' },
              })
            : void navigate({ to: '/account', hash: 'two-factor' })
        }
      >
        {t('Security')}
      </MenuItem>
      <MenuItem
        icon={HelpCircle}
        onClick={() => void navigate({ to: '/help' })}
      >
        {t('Help')}
      </MenuItem>
      <MenuItem icon={Keyboard} onClick={() => setShortcutsOpen(true)}>
        {t('Keyboard shortcuts')}
      </MenuItem>
      <MenuDivider />
      <MenuSub icon={SunMoon} label={t('Theme')}>
        {THEME_CHOICES.map((choice) => (
          <MenuItem
            key={choice.key}
            role="menuitemradio"
            checked={themeChoice === choice.key}
            onClick={() => chooseTheme(choice.key)}
          >
            {t(choice.label)}
          </MenuItem>
        ))}
      </MenuSub>
      <MenuSub icon={Languages} label={t('Language')}>
        <MenuItem role="menuitemradio" checked={lang==='en'} onClick={()=>setLang('en')}>English</MenuItem>
        <MenuItem role="menuitemradio" checked={lang==='bn'} onClick={()=>setLang('bn')}>বাংলা</MenuItem>
      </MenuSub>
      <div className="menu-status-row" role="status">
        <span className="menu-item-label">{t('Status')}</span>
        {apiStatus === 'ok' ? (
          <span className="badge badge--accent">{t('All OK')}</span>
        ) : apiStatus === 'down' ? (
          <span className="badge badge--danger">{t('Unavailable')}</span>
        ) : (
          <span className="badge badge--muted">{t('Checking…')}</span>
        )}
      </div>
      <MenuDivider />
      <MenuItem
        icon={LogOut}
        danger
        onClick={() => {
          logout();
          void navigate({ to: '/login' });
        }}
      >
        {t('Sign out')}
      </MenuItem>
      </Menu>
      <ProfileDialog
        open={profileOpen}
        onClose={() => setProfileOpen(false)}
        onChangePassword={() => {
          setProfileOpen(false);
          setPasswordOpen(true);
        }}
      />
      <ShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
      <ChangePasswordDialog
        open={passwordOpen}
        onClose={() => setPasswordOpen(false)}
      />
    </>
  );
}
