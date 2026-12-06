import { describe, it, expect } from 'vitest';
import { renderToString } from 'react-dom/server';
import { EcoMateLoader } from '../EcoMateLoader';

// The V2 Polished three-leaf mark — the first leaf path of
// brand/01_Main-Icon/EcoMate_Icon_Final.svg. The storefront has ONE
// loader: this mark, leaves assembling top-to-bottom, holding solid, then releasing and never
// spinning as a whole — never a lucide loader icon
// and never a border-circle spinner. Boss rule (2026-11-30): every
// loader everywhere is our latest icon, animated.
const V2_FIRST_LEAF = 'M 98.33 26.71';

describe('EcoMateLoader', () => {
  it('renders the V2 three-leaf mark assembling leaf-by-leaf, never spinning, with role=status', () => {
    const html = renderToString(<EcoMateLoader size="lg" />);
    expect(html).toContain(V2_FIRST_LEAF);
    expect(html).toContain('viewBox="0 0 192 192"');
    expect(html).toContain('ecomate-loader');
    expect(html).not.toContain('animate-spin');
    expect(html.match(/ecomate-loader__leaf/g)?.length).toBe(3);
    expect(html).toContain('animation-delay:0ms');
    expect(html).toContain('animation-delay:160ms');
    expect(html).toContain('animation-delay:320ms');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-label="Loading"');
    expect(html).toContain('h-12');
    // Theme-aware per the brand guideline: brand blue on light
    // (the storefront is light-only, so there is no dark variant).
    expect(html).toContain('text-brand-blue');
    // No lucide loader markup may render (lucide spinners carry a
    // `lucide-loader-*` class on their svg).
    expect(html).not.toContain('lucide-loader');
  });

  it('tone="current" inherits the surrounding text colour (coloured button)', () => {
    const html = renderToString(<EcoMateLoader size="sm" tone="current" />);
    expect(html).toContain('h-5');
    expect(html).not.toContain('text-brand-blue');
  });

  it('sm fits a button (20px), md is the default', () => {
    expect(renderToString(<EcoMateLoader size="sm" />)).toContain('h-5');
    expect(renderToString(<EcoMateLoader />)).toContain('h-6');
  });
});
