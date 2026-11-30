import { ImageResponse } from 'next/og';
import { V2_LEAF_PATHS } from '@/components/brand-mark';

/**
 * Open Graph image (1200×630): deep-navy brand surface, white V2 leaf
 * mark, two-tone wordmark (Eco #5B8CFF, Mate white) and the official
 * tagline. Next.js serves this at /opengraph-image and the metadata in
 * layout.tsx picks it up automatically. The wordmark font (Plus Jakarta
 * Sans Bold) is fetched from Google Fonts at generation time; any
 * failure falls back to the default sans — the image still renders.
 */
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

async function loadWordmarkFont(): Promise<ArrayBuffer | null> {
  // next/og only accepts TTF/OTF — woff2 ("Unsupported OpenType signature
  // wOF2") breaks the build. The v1 css API still serves TTF, so request
  // weight 700 through it (no UA needed) and take the truetype URL.
  try {
    const cssRes = await fetch(
      'https://fonts.googleapis.com/css?family=Plus+Jakarta+Sans:700',
      { signal: AbortSignal.timeout(5_000) },
    );
    if (!cssRes.ok) return null;
    const css = await cssRes.text();
    const ttf = /url\((https:[^)]+\.ttf)\) format\('truetype'\)/.exec(css);
    if (!ttf) return null;
    const fontRes = await fetch(ttf[1], { signal: AbortSignal.timeout(5_000) });
    if (!fontRes.ok) return null;
    return fontRes.arrayBuffer();
  } catch {
    return null;
  }
}

export default async function OgImage() {
  const fontData = await loadWordmarkFont();
  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'center',
          padding: '72px 84px',
          backgroundColor: '#020923',
          backgroundImage:
            'radial-gradient(520px 320px at 82% 18%, rgba(5,85,255,0.45), rgba(5,85,255,0) 70%)',
          color: '#ffffff',
          fontFamily: 'Plus Jakarta Sans, sans-serif',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 28 }}>
          <svg width="132" height="132" viewBox="0 0 192 192" fill="#ffffff">
            {V2_LEAF_PATHS.map((d) => (
              <path key={d.slice(0, 12)} d={d} />
            ))}
          </svg>
          <div style={{ display: 'flex', fontSize: 104, fontWeight: 700, letterSpacing: -2 }}>
            <span style={{ color: '#5B8CFF' }}>Eco</span>
            <span>Mate</span>
          </div>
        </div>
        <div
          style={{
            marginTop: 36,
            fontSize: 34,
            fontWeight: 500,
            color: '#B9C4E4',
            letterSpacing: 0.2,
          }}
        >
          The Operating System for Modern Commerce
        </div>
      </div>
    ),
    {
      ...size,
      fonts: fontData
        ? [{ name: 'Plus Jakarta Sans', data: fontData, weight: 700, style: 'normal' }]
        : [],
    },
  );
}
