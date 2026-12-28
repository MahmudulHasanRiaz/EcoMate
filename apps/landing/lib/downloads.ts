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
  return 'http://media:80/downloads/downloads.json';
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

/**
 * Latest app builds from the public EcoMate-Releases repo (Boss
 * 2026-12-29): CI publishes a rolling `<app>-latest` release per app,
 * this page reads them server-side with a 5-minute cache so the
 * newest build appears automatically — no redeploy, and visitors
 * never hit the unauthenticated GitHub API rate limit themselves.
 * Never throws: unreachable/invalid = no live apps (coming soon).
 */
export type DownloadPlatform = 'android' | 'windows' | 'macos' | 'ios';

export interface ReleaseAsset {
  platform: DownloadPlatform;
  label: string;
  recommended: boolean;
  size: number;
  url: string;
}

export interface AppRelease {
  app: string;
  publishedAt: string;
  assets: ReleaseAsset[];
}

export const RELEASE_APPS = ['inbox', 'ecomate', 'orders', 'packing', 'pos'] as const;

export function classifyReleaseAsset(name: string): { platform: DownloadPlatform; label: string; recommended: boolean } | null {
  const n = name.toLowerCase();
  if (n.endsWith('.apk')) {
    if (n.includes('arm64')) return { platform: 'android', label: 'Android · arm64', recommended: true };
    if (n.includes('armeabi')) return { platform: 'android', label: 'Android · armeabi-v7a', recommended: false };
    if (n.includes('x86_64')) return { platform: 'android', label: 'Android · x86_64', recommended: false };
    return { platform: 'android', label: 'Android · APK', recommended: true };
  }
  if (n.includes('windows') || n.includes('-win') || n.endsWith('.exe') || n.endsWith('.msi'))
    return { platform: 'windows', label: 'Windows', recommended: true };
  if (n.includes('macos') || n.includes('darwin') || n.endsWith('.dmg'))
    return { platform: 'macos', label: 'macOS', recommended: true };
  if (n.includes('ios') || n.endsWith('.ipa'))
    return { platform: 'ios', label: 'iOS', recommended: true };
  return null;
}

const ASSET_ORDER = ['Android · arm64', 'Android · armeabi-v7a', 'Android · x86_64', 'Windows', 'macOS', 'iOS'];

export function parseAppReleases(data: unknown): AppRelease[] {
  if (!Array.isArray(data)) return [];
  const byTag = new Map<string, Record<string, unknown>>();
  for (const r of data) {
    if (r && typeof r === 'object' && typeof (r as Record<string, unknown>).tag_name === 'string')
      byTag.set((r as Record<string, unknown>).tag_name as string, r as Record<string, unknown>);
  }
  const out: AppRelease[] = [];
  for (const app of RELEASE_APPS) {
    const rel = byTag.get(`${app}-latest`);
    if (!rel || !Array.isArray(rel.assets)) continue;
    const assets: ReleaseAsset[] = [];
    for (const a of rel.assets as Array<Record<string, unknown>>) {
      if (typeof a?.name !== 'string' || typeof a?.browser_download_url !== 'string') continue;
      const slot = classifyReleaseAsset(a.name);
      if (!slot) continue;
      assets.push({ ...slot, size: typeof a.size === 'number' ? a.size : 0, url: a.browser_download_url });
    }
    if (!assets.length) continue;
    assets.sort((x, y) => ASSET_ORDER.indexOf(x.label) - ASSET_ORDER.indexOf(y.label));
    out.push({
      app,
      publishedAt: typeof rel.published_at === 'string' ? rel.published_at : '',
      assets,
    });
  }
  return out;
}

export async function fetchAppReleases(): Promise<AppRelease[]> {
  try {
    const response = await fetch(
      'https://api.github.com/repos/MahmudulHasanRiaz/EcoMate-Releases/releases?per_page=20',
      {
        next: { revalidate: 300 },
        signal: AbortSignal.timeout(5_000),
        headers: { accept: 'application/vnd.github+json' },
      },
    );
    if (!response.ok) return [];
    return parseAppReleases(await response.json());
  } catch {
    return [];
  }
}
