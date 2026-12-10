import { describe, it, expect, vi } from 'vitest';
import { renderToString } from 'react-dom/server';

// The platform checkout form is parent-rendered; stub it so this test
// covers only the sandbox boundary.
vi.mock('../TemplateRenderer', () => ({
  CheckoutFormSection: () => <div data-testid="platform-checkout" />,
}));

import LandingCustomRenderer from '../CustomRenderer';

describe('LandingCustomRenderer sandbox boundary', () => {
  it('renders tenant code only inside an opaque-origin sandboxed iframe', () => {
    const html = renderToString(
      <LandingCustomRenderer
        html='<h1>Offer</h1><script>document.cookie</script>'
        css=".hero{color:red}"
        js="EcoMate.checkout.submit({})"
        products={[{ id: 'p1', name: 'Widget', salePrice: 500, variants: [] }]}
        productIds={['p1']}
        currency="BDT"
        title="Offer"
      />,
    );
    expect(html).toContain('<iframe');
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).not.toContain('allow-same-origin');
    // Tenant markup lives in the srcDoc attribute, never as parent DOM,
    // and no same-origin SDK <script> is injected into the parent.
    expect(html).not.toContain('<h1>Offer</h1>');
    expect(html).not.toContain('<script');
    expect(html).toContain('connect-src');
    // Platform checkout still renders in the parent.
    expect(html).toContain('data-testid="platform-checkout"');
  });
});
