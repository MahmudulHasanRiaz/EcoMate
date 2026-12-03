/**
 * App downloads manifest for the /download page.
 *
 * CI publishes builds + `downloads.json` to the public EcoMate-Downloads
 * repo; the stack's downloads-sync service mirrors them onto OUR server
 * (downloads-data volume, served at `/downloads/*`). People always
 * download from our domain, never from GitHub (Boss rule 2026-12-03).
 * This page reads the mirrored manifest at request time with a 60s
 * cache, so a new build appears automatically — no redeploy.
 *
 * Manifest URL: `DOWNLOADS_MANIFEST_URL` env when set, otherwise the
 * internal media-static copy of the mirrored manifest.
 * The fetch never throws: unreachable/invalid manifest = empty state.
 */

export interface DownloadBuild {
  app: string;
  display: string;
  platform: string;
  file: string;
  url?: string;
  size: number;
  sha256: string;
  builtAt: string;
}

export interface DownloadsManifest {
  generatedAt: string;
  commit: string;
  version: string;
  builds: DownloadBuild[];
}

export const DOWNLOAD_APPS: Array<{ app: string; display: string }> = [
  { app: 'ecomate', display: 'EcoMate' },
  { app: 'packing', display: 'EcoMate Packing' },
  { app: 'orders', display: 'EcoMate Order Management' },
  { app: 'pos', display: 'EcoMate POS' },
];

export const DOWNLOAD_PLATFORMS: Array<{ platform: string; label: string }> = [
  { platform: 'android', label: 'Android' },
  { platform: 'ios', label: 'iOS' },
  { platform: 'windows', label: 'Windows' },
  { platform: 'macos', label: 'macOS' },
  { platform: 'web', label: 'Web' },
];

function manifestUrl(): string {
  const configured = (process.env.DOWNLOADS_MANIFEST_URL ?? '').trim();
  if (configured) return configured;
  return 'http://media-static:80/downloads/downloads.json';
}

function isBuild(value: unknown): value is DownloadBuild {
  if (typeof value !== 'object' || value === null) return false;
  const b = value as Record<string, unknown>;
  return (
    typeof b.app === 'string' &&
    typeof b.display === 'string' &&
    typeof b.platform === 'string' &&
    typeof b.file === 'string' &&
    typeof b.size === 'number' &&
    typeof b.sha256 === 'string' &&
    typeof b.builtAt === 'string'
  );
}

export function parseDownloadsManifest(
  data: unknown,
): DownloadsManifest | null {
  if (typeof data !== 'object' || data === null) return null;
  const m = data as Record<string, unknown>;
  if (!Array.isArray(m.builds)) return null;
  return {
    generatedAt: typeof m.generatedAt === 'string' ? m.generatedAt : '',
    commit: typeof m.commit === 'string' ? m.commit : '',
    version: typeof m.version === 'string' ? m.version : '',
    builds: m.builds.filter(isBuild),
  };
}

/** Server-side manifest fetch. Never throws. */
export async function fetchDownloadsManifest(): Promise<DownloadsManifest | null> {
  try {
    const response = await fetch(manifestUrl(), {
      next: { revalidate: 60 },
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return null;
    return parseDownloadsManifest(await response.json());
  } catch {
    return null;
  }
}

export function downloadHref(build: DownloadBuild): string {
  // Always our own domain: downloads-sync mirrors the files onto the
  // server; the manifest's GitHub URL is only the sync source.
  return `/downloads/${encodeURIComponent(build.file)}`;
}

export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
}

export function formatBuiltDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}
