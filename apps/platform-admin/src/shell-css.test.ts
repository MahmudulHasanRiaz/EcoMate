import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');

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

  it('separates sidebar groups with dividers only, no visual group labels', () => {
    expect(css).not.toContain('.nav-group-label');
    expect(css).not.toContain('.settings-nav-group-label');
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
  it('toggle excluded from generic card button rule, no undefined muted token', () => {
    expect(css).toContain(':not(.sx-toggle)');
    expect(css).not.toContain('var(--em-muted)');
  });
});
