import { describe, it, expect } from 'vitest';
import { renderToString } from 'react-dom/server';
import { BrandMark } from '../BrandMark';
import type { ResolvedBrandMark } from '@/lib/brand-mark';

// The V2 Polished three-leaf mark — the first leaf path of
// brand/01_Main-Icon/EcoMate_Icon_Final.svg. The OLD two-petal mark
// (public/icons/ecomate.svg before this fix) has viewBox `0 0 16 14`
// and a first path starting `M8 1C8 1 3.5 3.5`; it must never render.
const V2_FIRST_LEAF = 'M 98.33 26.71';
const OLD_MARK_VIEWBOX = '0 0 16 14';
const OLD_MARK_PATH = 'M8 1C8 1 3.5 3.5';

describe('BrandMark', () => {
  it("renders the tenant logo on its own in 'logo' mode", () => {
    const html = renderToString(
      <BrandMark
        mark={{
          kind: 'logo',
          src: 'https://cdn.example/logo.png',
          name: 'Test Store',
        }}
      />,
    );
    expect(html).toContain('https://cdn.example/logo.png');
    expect(html).toContain('Test Store logo');
    expect(html).not.toContain('<title>EcoMate</title>');
  });

  it("renders favicon + name in 'name+logo' mode", () => {
    const html = renderToString(
      <BrandMark
        mark={{
          kind: 'favicon',
          src: 'https://cdn.example/favicon.png',
          name: 'Test Store',
        }}
      />,
    );
    expect(html).toContain('https://cdn.example/favicon.png');
    expect(html).toContain('Test Store');
    expect(html).not.toContain('<title>EcoMate</title>');
  });

  it("renders the bare name in 'name' mode", () => {
    const html = renderToString(
      <BrandMark mark={{ kind: 'name', src: '', name: 'Test Store' }} />,
    );
    expect(html).toContain('Test Store');
    expect(html).not.toContain('<title>EcoMate</title>');
    expect(html).not.toContain('<img');
  });

  it("renders the V2 EcoMate mark above the name for 'ecomate' (stack)", () => {
    const html = renderToString(
      <BrandMark
        mark={{ kind: 'ecomate', src: '', name: 'Test Store' }}
        stack
      />,
    );
    expect(html).toContain('viewBox="0 0 192 192"');
    expect(html).toContain('<title>EcoMate</title>');
    expect(html).toContain(V2_FIRST_LEAF);
    expect(html).not.toContain(OLD_MARK_VIEWBOX);
    expect(html).not.toContain(OLD_MARK_PATH);
    expect(html).toContain('Test Store');
    expect(html).toContain('flex-col');
  });

  it("renders the V2 EcoMate mark alone for 'ecomate' in logo mode", () => {
    const html = renderToString(
      <BrandMark mark={{ kind: 'ecomate', src: '', name: '' }} />,
    );
    expect(html).toContain('viewBox="0 0 192 192"');
    expect(html).toContain(V2_FIRST_LEAF);
    expect(html).not.toContain(OLD_MARK_VIEWBOX);
  });

  it("renders the V2 EcoMate mark alone for 'generic' (no branding)", () => {
    const html = renderToString(
      <BrandMark mark={{ kind: 'generic', src: '', name: '' }} />,
    );
    expect(html).toContain('viewBox="0 0 192 192"');
    expect(html).toContain('<title>EcoMate</title>');
    expect(html).not.toContain(OLD_MARK_VIEWBOX);
    expect(html).not.toContain('<img');
  });

  it('never renders the old two-petal mark in any kind', () => {
    const marks: ResolvedBrandMark[] = [
      { kind: 'ecomate', src: '', name: 'Test Store' },
      { kind: 'ecomate', src: '', name: '' },
      { kind: 'generic', src: '', name: '' },
    ];
    for (const mark of marks) {
      const html = renderToString(<BrandMark mark={mark} />);
      expect(html).not.toContain(OLD_MARK_VIEWBOX);
      expect(html).not.toContain(OLD_MARK_PATH);
      expect(html).not.toContain('/icons/ecomate.svg');
    }
  });
});
