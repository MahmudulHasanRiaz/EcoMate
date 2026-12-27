import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
const accountMenu = readFileSync(
  new URL('./components/account-menu.tsx', import.meta.url),
  'utf8',
);
const appShell = readFileSync(
  new URL('./components/app-shell.tsx', import.meta.url),
  'utf8',
);

describe('console shell viewport safety', () => {
  it('uses dynamic viewport height, never 100vh, in shell surfaces', () => {
    expect(css).not.toContain('100vh');
    expect(css).toContain('height: 100dvh');
    expect(css).toContain('calc(100dvh - var(--em-topbar-height))');
  });

  it('keeps sidebar/settings nav scrollable with safe-area bottom padding', () => {
    expect(css).toContain('overscroll-behavior: contain');
    expect(css).toContain('env(safe-area-inset-bottom)');
  });

  it('shows visible sidebar/settings group labels (audit 2026-12-26)', () => {
    expect(css).toContain('.nav-group-label');
    expect(css).toContain('.settings-nav-group-label');
    expect(css).toContain('.nav-group + .nav-group');
    expect(css).toContain('.settings-nav-group + .settings-nav-group');
  });

  it('expands the console theme submenu inline on mobile', () => {
    expect(css).toContain('@media (max-width: 640px)');
    expect(css).toMatch(/\.menu-sub \{\s+position: static;/);
  });

  it('caps account menu to the viewport', () => {
    expect(css).toContain('width: min(320px, calc(100vw - 16px))');
    expect(css).toContain(
      'max-height: calc(100dvh - var(--em-topbar-height) - 16px)',
    );
  });
  it('account widget is profile-only; platform Settings stays in the sidebar', () => {
    expect(accountMenu).not.toContain("navigate({ to: '/settings' })");
    expect(accountMenu).not.toContain('SettingsIcon');
    expect(accountMenu).toContain('ProfileDialog');
    expect(accountMenu).toContain('ChangePasswordDialog');
    expect(appShell).toContain("{ to: '/settings', label: 'Settings'");
  });

  it('theme submenu flies inward and is not clipped by the menu', () => {
    // Base .menu must not be a scroll box, or it clips the left fly-out.
    expect(css).toMatch(/\.menu \{[^}]*overflow: visible;/);
    expect(css).toContain('right: calc(100% + 4px)');
    // Short viewports: menu scrolls, submenu expands inline instead.
    expect(css).toContain('@media (max-height: 520px)');
  });

  it('360px topbar: 40px targets, truncating brand, no 36px help', () => {
    expect(css).toContain('.search-trigger--help { width: 40px; height: 40px;');
    expect(css).toContain('.hamburger { width: 40px; height: 40px; }');
    expect(css).toContain('.search-trigger--icon { width: 40px; height: 40px; }');
    expect(css).toContain('.account-btn { min-width: 40px; min-height: 40px;');
    expect(css).toContain('.brand--topbar { min-height: 0; min-width: 0;');
    expect(appShell).not.toContain('width: 36');
  });

  it('KPI palette is one accent hue + state colour, skeleton visible', () => {
    const tokens = readFileSync(
      new URL('./styles/tokens.css', import.meta.url),
      'utf8',
    );
    expect(tokens).not.toContain('168, 85, 247');
    expect(css).toContain('.metric--state-warning');
    expect(css).toContain('background: var(--em-skeleton');
    expect(tokens).toContain('--em-skeleton:');
  });

  it('toggle excluded from generic card button rule, no undefined muted token', () => {
    expect(css).toContain(':not(.sx-toggle)');
    expect(css).not.toContain('var(--em-muted)');
  });
  it('360px tables + modern native controls (lane B 2026-12-27)', () => {
    const tokens = readFileSync(
      new URL('./styles/tokens.css', import.meta.url),
      'utf8',
    );
    // Accent-as-text uses the AA ink step, never the 4.26:1 fill step.
    expect(tokens).toContain('--em-accent-ink: #9296f8');
    expect(css).not.toMatch(/(?<![-\w])color: ?var\(--em-accent\)/);
    expect(css).toContain('color: var(--em-accent-ink)');
    // Native select chevron + accent-coloured radio/range.
    expect(css).toContain(':root select {');
    expect(css).toContain('accent-color: var(--em-accent)');
    // Denser table cells at 360px; plan grid cannot force 300px.
    expect(css).toContain('minmax(min(300px, 100%), 1fr)');
    expect(css).toMatch(/@media \(max-width: 640px\) \{[\s\S]*?\.data-table td/);
    // Radius cap: no token above the 6px dialog step.
    expect(tokens).not.toMatch(/--em-radius-(sm|md|lg): (8|10|12)px/);
    expect(tokens).toContain('--em-radius-dialog: 6px');
  });
});
