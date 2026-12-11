/**
 * Dynamic favicon: serves the operator-managed favicon from
 * GET /public/branding when one is set (a data:image/* upload decoded
 * inline, or an https URL fetched and proxied), and falls back to the
 * built-in EcoMate brand tile otherwise — brand blue (#1446CB) tile
 * with the white V2 leaf mark, byte-faithful to
 * brand/app-tile-and-favicon/EcoMate_Icon_Final_White_on_Brand.svg.
 * Replaces the static app/icon.svg (deleted) — the browser's
 * /favicon.ico and /icon.* requests all resolve to this route.
 */
import { fetchBranding } from '@/lib/branding';
import { V2_LEAF_PATHS } from '@/components/brand-mark';

const BUILT_IN_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192">
  <rect x="0" y="0" width="192" height="192" rx="43" fill="#1446CB"/>
  <g transform="translate(-8.42,-10.13) scale(1.099)" fill="#FFFFFF">${V2_LEAF_PATHS.map((d) => `<path d="${d}"/>`).join('')}</g>
</svg>
`;

function builtInIcon(): Response {
  return new Response(BUILT_IN_ICON, {
    headers: { 'Content-Type': 'image/svg+xml' },
  });
}

export const dynamic = 'force-dynamic';

export default async function Icon() {
  const { faviconUrl } = await fetchBranding();
  if (!faviconUrl) return builtInIcon();

  // Data URL (console upload): decode the base64 payload inline.
  const dataMatch = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(faviconUrl);
  if (dataMatch) {
    try {
      const bytes = Buffer.from(
        faviconUrl.slice(dataMatch[0].length),
        'base64',
      );
      if (bytes.length === 0) return builtInIcon();
      return new Response(bytes as unknown as BodyInit, {
        headers: { 'Content-Type': dataMatch[1] },
      });
    } catch {
      return builtInIcon();
    }
  }

  // Same-origin path or https URL: fetch and proxy the bytes (the
  // branding fetch already validated the URL is https or same-origin).
  if (faviconUrl.startsWith('/')) {
    // A same-origin path would recurse into this app; the favicon is
    // operator-managed, so only absolute https URLs are proxied.
    return builtInIcon();
  }
  try {
    const response = await fetch(faviconUrl, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return builtInIcon();
    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.startsWith('image/')) return builtInIcon();
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength === 0) return builtInIcon();
    return new Response(bytes, {
      headers: { 'Content-Type': contentType },
    });
  } catch {
    return builtInIcon();
  }
}
