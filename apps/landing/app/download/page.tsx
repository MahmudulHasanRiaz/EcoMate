import type { Metadata } from 'next';
import { SiteHeader } from '@/components/site-header';
import {
  DOWNLOAD_APPS,
  DOWNLOAD_PLATFORMS,
  downloadHref,
  fetchDownloadsManifest,
  formatBuiltDate,
  formatSize,
} from '@/lib/downloads';

export const metadata: Metadata = {
  title: 'Download — EcoMate',
  description: 'Download the EcoMate apps for Android, iOS, Windows, macOS and Web.',
};

// Manifest is read at request time (60s cache in the fetch), so new
// builds show up here automatically after CI publishes them.
export const revalidate = 60;

export default async function DownloadPage() {
  const manifest = await fetchDownloadsManifest();
  const builds = manifest?.builds ?? [];
  const versionLine = manifest?.version
    ? `Version ${manifest.version}`
    : '';

  return (
    <>
      <SiteHeader />
      <main className="mk-download">
        <p className="eyebrow">Download</p>
        <h1>EcoMate apps</h1>
        {versionLine ? <p className="mk-download-version">{versionLine}</p> : null}

        {builds.length === 0 ? (
          <p className="mk-download-empty">
            Downloads are being prepared. Please check back soon.
          </p>
        ) : (
          DOWNLOAD_APPS.map(({ app, display }) => {
            const appBuilds = DOWNLOAD_PLATFORMS.map(({ platform, label }) => ({
              label,
              build: builds.find(
                (b) => b.app === app && b.platform === platform,
              ),
            })).filter((entry) => entry.build);
            if (appBuilds.length === 0) return null;
            return (
              <section key={app} className="mk-download-app">
                <h2>{display}</h2>
                <ul>
                  {appBuilds.map(({ label, build }) => (
                    <li key={label}>
                      <a href={downloadHref(build!)} download>
                        {label}
                      </a>
                      <span>
                        {[formatSize(build!.size), formatBuiltDate(build!.builtAt)]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })
        )}

        <p className="mk-download-note">
          iOS builds are unsigned and need TestFlight or the App Store to
          install on a real iPhone.
        </p>
      </main>
    </>
  );
}
