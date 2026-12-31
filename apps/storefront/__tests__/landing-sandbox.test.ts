import { describe, it, expect } from 'vitest';
import {
  LANDING_SANDBOX_ATTR,
  LANDING_SANDBOX_CSP,
  buildSandboxDocument,
  clampSandboxHeight,
  slimLandingProducts,
  validateCheckoutPayload,
  validateLeadPayload,
  validateNavigateUrl,
} from '@/lib/landing-sandbox';

describe('sandbox isolation contract', () => {
  it('allows scripts only — never same-origin, forms, popups or top navigation', () => {
    expect(LANDING_SANDBOX_ATTR).toBe('allow-scripts');
    expect(LANDING_SANDBOX_ATTR).not.toContain('allow-same-origin');
    expect(LANDING_SANDBOX_ATTR).not.toContain('allow-forms');
    expect(LANDING_SANDBOX_ATTR).not.toContain('allow-popups');
    expect(LANDING_SANDBOX_ATTR).not.toContain('allow-top-navigation');
  });

  it('document CSP blocks network egress, forms, base hijack and plugins', () => {
    expect(LANDING_SANDBOX_CSP).toContain("default-src 'none'");
    expect(LANDING_SANDBOX_CSP).toContain("connect-src 'none'");
    expect(LANDING_SANDBOX_CSP).toContain("form-action 'none'");
    expect(LANDING_SANDBOX_CSP).toContain("base-uri 'none'");
    expect(LANDING_SANDBOX_CSP).toContain("object-src 'none'");
    expect(LANDING_SANDBOX_CSP).not.toContain('unsafe-eval');
  });

  it('builds a srcDoc with CSP meta, bridge API, tenant html/css/js', () => {
    const doc = buildSandboxDocument({
      html: '<h1>Offer</h1><div id="ecomate-checkout-mount"></div>',
      css: '.hero{color:red}',
      js: 'EcoMate.track("Lead")',
      products: [{ id: 'p1', name: 'Widget', salePrice: 500, costPrice: 100 }],
      currency: 'BDT',
      title: 'Offer',
    });
    expect(doc).toContain('Content-Security-Policy');
    expect(doc).toContain('EcoMate');
    expect(doc).toContain('loadProducts');
    expect(doc).toContain('checkout');
    expect(doc).toContain('<h1>Offer</h1>');
    expect(doc).toContain('.hero{color:red}');
    // Internal fields never cross into the sandbox.
    expect(doc).not.toContain('costPrice');
  });

  it('full document is used as-is (not nested in body), CSP+bridge injected at head start, js last', () => {
    const doc = buildSandboxDocument({
      html: '<!DOCTYPE html><html lang="bn"><head><title>X</title><script>headJs()</script></head><body class="dark"><h1>Hi</h1></body></html>',
      css: 'h1{color:blue}',
      js: 'fieldJs()',
    });
    expect(doc.match(/<!DOCTYPE html>/gi)).toHaveLength(1);
    expect(doc).toContain('<html lang="bn">');
    expect(doc).toContain('<body class="dark">');
    // CSP precedes tenant head code; bridge precedes it too.
    expect(doc.indexOf('Content-Security-Policy')).toBeLessThan(doc.indexOf('headJs()'));
    expect(doc.indexOf('EcoMate')).toBeLessThan(doc.indexOf('headJs()'));
    expect(doc.indexOf('h1{color:blue}')).toBeLessThan(doc.indexOf('</head>'));
    expect(doc.indexOf('fieldJs()')).toBeGreaterThan(doc.indexOf('<h1>Hi</h1>'));
    expect(doc.indexOf('fieldJs()')).toBeLessThan(doc.indexOf('</body>'));
  });

  it('escapes </script> and </style> breakouts in custom js/css', () => {
    const doc = buildSandboxDocument({
      html: '',
      css: 'a{}</style><script>alert(1)</script>',
      js: 'x="</script><script>alert(2)"',
    });
    expect(doc).not.toContain('</style><script>alert(1)');
    expect(doc).not.toContain('"</script><script>alert(2)"');
  });

  it('slim products keep only public fields, https images, capped variants', () => {
    const [p] = slimLandingProducts([
      {
        id: 'p1', name: 'W', slug: 'w', salePrice: '500', basePrice: 700,
        stock: 9, costPrice: 1, supplierId: 's1',
        images: ['https://cdn.example/a.jpg', 'http://insecure/b.jpg'],
        variants: [{ id: 'v1', price: 500, stock: 3, isActive: true,
          attributeValues: [{ attributeValue: { value: 'Red' } }] }],
      },
    ]);
    expect(p).toMatchObject({ id: 'p1', price: 500, images: ['https://cdn.example/a.jpg'] });
    expect(p.variants[0]).toMatchObject({ id: 'v1', label: 'Red' });
    expect(JSON.stringify(p)).not.toContain('supplierId');
  });
});

describe('validateCheckoutPayload — parent rebuilds the order', () => {
  const allowed = new Set(['p1']);
  const base = {
    name: 'Buyer', phone: '01712345678', address: 'Dhaka',
    items: [{ productId: 'p1', quantity: 2 }],
  };

  it('accepts COD, drops tenant money fields, sends no hardcoded shipping charge', () => {
    const r = validateCheckoutPayload(
      { ...base, deliveryZone: 'outside_dhaka', price: 1, shippingCharge: 0,
        discount: 9999, customerId: 'victim', gatewayCode: 'bkash' },
      allowed,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload).toMatchObject({
      guestName: 'Buyer',
      paymentOptionType: 'CASH_ON_DELIVERY',
      gatewayCode: 'cash',
      items: [{ productId: 'p1', quantity: 2 }],
    });
    expect(r.payload).not.toHaveProperty('shippingCharge');
    expect(r.payload).not.toHaveProperty('discount');
    expect(r.payload).not.toHaveProperty('customerId');
    expect(JSON.stringify(r.payload)).not.toContain('"price"');
  });

  it('rejects unassigned products, bad quantity, bad phone, unknown payment', () => {
    expect(validateCheckoutPayload(
      { ...base, items: [{ productId: 'other-tenant', quantity: 1 }] }, allowed).ok).toBe(false);
    expect(validateCheckoutPayload(
      { ...base, items: [{ productId: 'p1', quantity: 1000 }] }, allowed).ok).toBe(false);
    expect(validateCheckoutPayload({ ...base, phone: '123' }, allowed).ok).toBe(false);
    expect(validateCheckoutPayload({ ...base, payment: 'bkash' }, allowed).ok).toBe(false);
    expect(validateCheckoutPayload({ ...base, items: [] }, allowed).ok).toBe(false);
  });
});

describe('checkout config parity', () => {
  const allowed = new Set(['p1']);
  const base = {
    name: 'Buyer', phone: '01712345678', address: 'Dhaka',
    items: [{ productId: 'p1', quantity: 1 }],
  };

  it('options-mode shipping uses a validated configured option id', () => {
    const config = {
      shippingMode: 'options',
      shippingOptions: [{ id: 'opt-1', amount: 60 }, { id: 'opt-2', amount: 120 }],
    };
    const r = validateCheckoutPayload({ ...base, shippingOptionId: 'opt-2' }, allowed, config);
    expect(r.ok && r.payload.selectedShippingOptionId).toBe('opt-2');
    const forged = validateCheckoutPayload({ ...base, shippingOptionId: 'forged' }, allowed, config);
    expect(forged.ok).toBe(false);
  });

  it('enforces tenant-required district/thana/email and COD availability', () => {
    const config = { districtRequired: true, thanaRequired: true, emailRequired: true };
    expect(validateCheckoutPayload(base, allowed, config).ok).toBe(false);
    const ok = validateCheckoutPayload(
      { ...base, district: 'Dhaka', thana: 'Mirpur', email: 'a@b.com' }, allowed, config);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.payload).toMatchObject({ district: 'Dhaka', thana: 'Mirpur', guestEmail: 'a@b.com' });
    expect(validateCheckoutPayload(base, allowed, { codEnabled: false }).ok).toBe(false);
  });

  it('online/partial payment runs the same engine (parent popup)', () => {
    const full = validateCheckoutPayload(
      { ...base, paymentOptionType: 'FULL_PAYMENT', gatewayCode: 'bkash', notes: 'call first' }, allowed);
    expect(full.ok).toBe(true);
    if (full.ok) expect(full.payload).toMatchObject({
      paymentOptionType: 'FULL_PAYMENT', gatewayCode: 'bkash', customerNotes: 'call first' });
    const partial = validateCheckoutPayload(
      { ...base, paymentOptionType: 'PARTIAL_PAYMENT', partialAmount: 200 }, allowed);
    expect(partial.ok && partial.payload.partialAmount).toBe(200);
    expect(validateCheckoutPayload(
      { ...base, paymentOptionType: 'PARTIAL_PAYMENT' }, allowed).ok).toBe(false);
    expect(validateCheckoutPayload(
      { ...base, paymentOptionType: 'FULL_PAYMENT' }, allowed,
      { paymentOptions: { FULL_PAYMENT: false } }).ok).toBe(false);
  });

  it('lead payload keeps only assigned items and a valid phone', () => {
    const r = validateLeadPayload(
      { name: 'Buyer', phone: '01712345678', address: 'Dhaka',
        items: [{ productId: 'p1', quantity: 2 }, { productId: 'other', quantity: 1 }] },
      allowed,
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.payload.items).toEqual([{ id: 'p1', quantity: 2 }]);
    expect(validateLeadPayload({ phone: '123' }, allowed).ok).toBe(false);
  });
});

describe('bridge guards', () => {
  it('navigate allows only https/mailto/tel', () => {
    expect(validateNavigateUrl('https://example.com')).toBe('https://example.com');
    expect(validateNavigateUrl('javascript:alert(1)')).toBeNull();
    expect(validateNavigateUrl('data:text/html,x')).toBeNull();
    expect(validateNavigateUrl('//evil.example')).toBeNull();
  });

  it('height is clamped', () => {
    expect(clampSandboxHeight(10)).toBe(200);
    expect(clampSandboxHeight(999999)).toBe(20000);
    expect(clampSandboxHeight('x')).toBeNull();
  });
});
