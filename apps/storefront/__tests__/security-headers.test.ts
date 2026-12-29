import { describe, it, expect } from 'vitest';
import { NextResponse } from 'next/server';
import { PHASE_PRODUCTION_BUILD } from 'next/constants';
import nextConfigFactory from '../next.config';
import { applySecurityHeaders } from '../proxy';

describe('storefront security headers (proxy-owned CSP/XFO)', () => {
  it('serves an ENFORCING CSP denying framing by default', () => {
    const res = applySecurityHeaders(NextResponse.next(), null);
    const csp = res.headers.get('content-security-policy')!;
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain('https://connect.facebook.net');
    expect(csp).toContain('https://www.googletagmanager.com');
    expect(csp).toContain('https://analytics.tiktok.com');
    expect(csp).toContain('https://static.cloudflareinsights.com');
    expect(csp).toContain('report-uri /api/csp-report');
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(res.headers.get('x-frame-options')).toBe('DENY');
  });

  it('signed preview allows only the admin origin to frame', () => {
    const res = applySecurityHeaders(
      NextResponse.next(),
      'https://features-test-store.staging.faah.net',
    );
    const csp = res.headers.get('content-security-policy')!;
    expect(csp).toContain(
      'frame-ancestors https://features-test-store.staging.faah.net',
    );
    expect(csp).not.toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('frame-ancestors *');
    expect(res.headers.get('x-frame-options')).toBeNull();
  });

  it('next.config keeps other hardening, no static CSP/XFO to intersect', async () => {
    const config = await nextConfigFactory(PHASE_PRODUCTION_BUILD);
    const headers = await config.headers!();
    const global = headers.find((h) => h.source === '/:path*')!;
    const byKey = new Map(global.headers.map((h) => [h.key, h.value]));
    expect(byKey.has('Content-Security-Policy')).toBe(false);
    expect(byKey.has('X-Frame-Options')).toBe(false);
    expect(byKey.get('X-Content-Type-Options')).toBe('nosniff');
    expect(byKey.get('Strict-Transport-Security')).toContain(
      'max-age=63072000',
    );
    expect(
      headers.some((h) =>
        h.headers.some(
          (x) => x.key === 'Content-Security-Policy-Report-Only',
        ),
      ),
    ).toBe(false);
  });
});
