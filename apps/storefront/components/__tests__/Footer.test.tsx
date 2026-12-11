import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderToString } from 'react-dom/server';
import { render, screen, act } from '@testing-library/react';
import type { StorefrontConfig } from '@/lib/api/storefront-config';
import Footer from '../Footer';

// P5: Footer is a Server Component taking config as a prop; the platform
// behaviour under test now lives in the FooterAppLinks client island, which
// Footer renders — the assertions below are unchanged.
vi.mock('../EcoMateAttribution', () => ({
  default: () => <span>attribution</span>,
}));

const CONFIG = {
  store: { name: 'Test Store', phone: '01700000000' },
  social: {},
  footer: {},
  menu: {},
} as unknown as StorefrontConfig;

const setUserAgent = (ua: string) => {
  Object.defineProperty(window.navigator, 'userAgent', {
    value: ua,
    configurable: true,
  });
};

/**
 * App-store links render only from tenant-configured store URLs (the
 * Capacitor mobile-download fallback was removed 2026-12-04). Nothing
 * reads navigator, so server and client HTML always match.
 */
describe('Footer hydration safety', () => {
  const ANDROID_UA =
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36';
  const originalUA = window.navigator.userAgent;

  beforeEach(() => {
    setUserAgent(ANDROID_UA);
  });

  afterEach(() => {
    setUserAgent(originalUA);
  });

  const renderFooter = () => render(<Footer config={CONFIG} />);

  it('server renders no platform-specific store link', () => {
    const html = renderToString(<Footer config={CONFIG} />);

    expect(html).not.toContain('mobile-download');
    expect(html).not.toContain('Download App on Mobile');
  });

  it('never reads the user agent during render', () => {
    // The bug is a render-time branch on navigator, not a wrong value. So the
    // read itself is trapped: if the component touches navigator while
    // rendering, this throws and the test fails, whatever the user agent says.
    // The effect is excluded by construction — it does not run under
    // renderToString, which is exactly the boundary being asserted.
    const realNavigator = window.navigator;
    Object.defineProperty(window, 'navigator', {
      value: new Proxy(
        {},
        {
          get() {
            throw new Error('navigator read during render');
          },
        },
      ),
      configurable: true,
    });

    try {
      expect(() => renderToString(<Footer config={CONFIG} />)).not.toThrow();
    } finally {
      Object.defineProperty(window, 'navigator', {
        value: realNavigator,
        configurable: true,
      });
    }
  });

  it('renders no app links when no store URL is configured', async () => {
    renderFooter();
    await act(async () => {});

    expect(screen.queryByText('Get it on')).toBeNull();
    expect(screen.queryByText('Download App on Mobile :')).toBeNull();
  });

  it('prefers an admin-configured store URL over the platform fallback', async () => {
    const config = {
      ...CONFIG,
      playStoreUrl: 'https://play.google.com/store/apps/details?id=ecomate',
    } as unknown as StorefrontConfig;

    render(<Footer config={config} />);

    // Configured explicitly, so it renders on the server too — no divergence.
    expect(screen.getByText('Download on')).toBeTruthy();

    await act(async () => {});
    expect(screen.getByText('Download on')).toBeTruthy();
    expect(screen.queryByText('Get it on')).toBeNull();
  });
});

/**
 * Footer brand fallback — the brand block renders the same mark the
 * storefront header renders for this tenant, from the same display
 * mode. Tenant logo when one is set up, else the V2 EcoMate mark
 * (never the bare name alone when the tenant has no logo at all, and
 * never the old two-petal `/icons/ecomate.svg` — EcoMateAttribution
 * is mocked here, so any EcoMate svg in this HTML comes from the
 * brand block itself).
 */
describe('Footer brand fallback', () => {
  const ECOMATE_MARK = '<title>EcoMate</title>';
  const V2_VIEWBOX = 'viewBox="0 0 192 192"';

  const configWith = (overrides: Record<string, unknown>) =>
    ({
      ...CONFIG,
      systems: [{ display: 'name' }],
      branding: {},
      ...overrides,
    }) as unknown as StorefrontConfig;

  it("renders the tenant logo when one is configured ('logo' mode)", () => {
    const html = renderToString(
      <Footer
        config={configWith({
          systems: [{ display: 'logo' }],
          branding: { storeLogo: 'https://cdn.example/logo.png' },
        })}
      />,
    );
    expect(html).toContain('https://cdn.example/logo.png');
    expect(html).not.toContain(ECOMATE_MARK);
  });

  it("renders the V2 EcoMate mark when no logo is configured ('logo' mode)", () => {
    const html = renderToString(
      <Footer
        config={configWith({
          systems: [{ display: 'logo' }],
          branding: {},
        })}
      />,
    );
    expect(html).toContain(ECOMATE_MARK);
    expect(html).toContain(V2_VIEWBOX);
    expect(html).not.toContain('/icons/ecomate.svg');
    expect(html).not.toContain('https://cdn.example/logo.png');
  });

  it("renders the V2 EcoMate mark + name when no favicon is configured ('name+logo' mode)", () => {
    const html = renderToString(
      <Footer
        config={configWith({
          systems: [{ display: 'name+logo' }],
          branding: {},
        })}
      />,
    );
    expect(html).toContain(ECOMATE_MARK);
    expect(html).toContain(V2_VIEWBOX);
    expect(html).not.toContain('/icons/ecomate.svg');
  });

  it("renders the tenant favicon + name when one is configured ('name+logo' mode)", () => {
    const html = renderToString(
      <Footer
        config={configWith({
          systems: [{ display: 'name+logo' }],
          branding: { storefrontFavicon: 'https://cdn.example/favicon.png' },
        })}
      />,
    );
    expect(html).toContain('https://cdn.example/favicon.png');
    expect(html).not.toContain(ECOMATE_MARK);
  });

  it("keeps the bare name when the tenant has a logo but chose 'name' display", () => {
    const html = renderToString(
      <Footer
        config={configWith({
          systems: [{ display: 'name' }],
          branding: { storeLogo: 'https://cdn.example/logo.png' },
        })}
      />,
    );
    expect(html).not.toContain(ECOMATE_MARK);
  });

  it("renders the V2 EcoMate mark + name when the tenant has NO logo at all ('name' mode)", () => {
    const html = renderToString(
      <Footer
        config={configWith({
          systems: [{ display: 'name' }],
          branding: {},
        })}
      />,
    );
    expect(html).toContain(ECOMATE_MARK);
    expect(html).toContain(V2_VIEWBOX);
    expect(html).not.toContain('/icons/ecomate.svg');
  });
});
describe('Tenant-configured footer groups', () => {
  const withFooter = (footer: unknown) =>
    ({ ...CONFIG, menu: { footer } }) as unknown as StorefrontConfig;

  it('renders only configured groups/items with resolved URLs', () => {
    const html = renderToString(
      <Footer
        config={withFooter({
          version: 1,
          configured: true,
          groups: [
            {
              id: 'g1',
              title: 'Our Shop',
              items: [
                { id: 'i1', type: 'category', label: 'Clothing', url: '/category/clothing' },
                { id: 'i2', type: 'brand', label: 'Acme', url: '/brand/acme' },
              ],
            },
          ],
          columns: [],
        })}
      />,
    );
    expect(html).toContain('Our Shop');
    expect(html).toContain('/category/clothing');
    expect(html).toContain('/brand/acme');
    expect(html).not.toContain('Shop By');
    expect(html).not.toContain('iPhone');
  });

  it('configured-empty footer stays empty — no default merge', () => {
    const html = renderToString(
      <Footer config={withFooter({ version: 1, configured: true, groups: [], columns: [] })} />,
    );
    expect(html).not.toContain('Information');
    expect(html).not.toContain('Shop By');
    expect(html).not.toContain('Consumer Policy');
    expect(html).not.toContain('Samsung');
  });

  it('hides empty groups', () => {
    const html = renderToString(
      <Footer
        config={withFooter({
          version: 1,
          configured: true,
          groups: [{ id: 'g1', title: 'Empty Group', items: [] }],
          columns: [],
        })}
      />,
    );
    expect(html).not.toContain('Empty Group');
  });
});
