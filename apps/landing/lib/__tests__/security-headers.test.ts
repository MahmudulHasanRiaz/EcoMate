import { describe, expect, it } from 'vitest';
import nextConfig, {
  LANDING_CSP,
  LANDING_SECURITY_HEADERS,
} from '../../next.config';

describe('landing security headers', () => {
  it('serves an enforcing CSP (not Report-Only)', async () => {
    const headers = await nextConfig.headers!();
    const global = headers.find((h) => h.source === '/:path*');
    expect(global).toBeDefined();
    const csp = global!.headers.find(
      (h) => h.key === 'Content-Security-Policy',
    );
    expect(csp).toBeDefined();
    expect(csp!.value).toBe(LANDING_CSP);
    expect(
      global!.headers.some((h) => h.key === 'Content-Security-Policy-Report-Only'),
    ).toBe(false);
  });

  it('allowlists only Turnstile, video players and own-tracking origins', () => {
    expect(LANDING_CSP).toContain('https://challenges.cloudflare.com');
    // Exact intended third-party origin list. Tracking origins belong
    // in script-src/connect-src only — never frame-src (least
    // privilege: no analytics tag may frame content).
    const origins = LANDING_CSP.match(/https:\/\/[a-z0-9.*-]+/g) ?? [];
    expect([...new Set(origins)]).toEqual([
      'https://challenges.cloudflare.com',
      'https://www.googletagmanager.com',
      'https://connect.facebook.net',
      'https://analytics.tiktok.com',
      'https://www.clarity.ms',
      'https://scripts.clarity.ms',
      'https://www.google-analytics.com',
      'https://region1.google-analytics.com',
      'https://www.facebook.com',
      'https://*.clarity.ms',
      'https://www.youtube-nocookie.com',
      'https://player.vimeo.com',
    ]);
    expect(LANDING_CSP).toContain(
      "script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com https://www.googletagmanager.com https://connect.facebook.net https://analytics.tiktok.com https://www.clarity.ms https://scripts.clarity.ms",
    );
    expect(LANDING_CSP).toContain(
      "connect-src 'self' https://challenges.cloudflare.com https://www.google-analytics.com https://region1.google-analytics.com https://analytics.tiktok.com https://www.facebook.com https://*.clarity.ms",
    );
  });

  it('allows the video players to frame (slider + detail embeds)', () => {
    expect(LANDING_CSP).toContain(
      'frame-src https://challenges.cloudflare.com https://www.youtube-nocookie.com https://player.vimeo.com',
    );
  });

  it('allows cross-origin video bytes (media library + direct mp4/webm)', () => {
    // Same breadth as img-src: the console picker stores absolute
    // media-library URLs (API origin), and video galleries allow direct
    // .mp4/.webm links. Without media-src, cross-origin <video> falls
    // back to default-src 'self' and is blocked.
    expect(LANDING_CSP).toContain("media-src 'self' https:");
  });

  it('blocks framing, sniffing, plugins and object embeds', () => {
    expect(LANDING_CSP).toContain("object-src 'none'");
    expect(LANDING_CSP).toContain("base-uri 'self'");
    expect(LANDING_CSP).toContain("form-action 'self'");
    const byKey = new Map(
      LANDING_SECURITY_HEADERS.map((h) => [h.key, h.value]),
    );
    expect(byKey.get('X-Frame-Options')).toBe('DENY');
    expect(byKey.get('X-Content-Type-Options')).toBe('nosniff');
    expect(byKey.get('Strict-Transport-Security')).toContain('max-age=63072000');
    expect(byKey.get('Referrer-Policy')).toBe(
      'strict-origin-when-cross-origin',
    );
  });
});
