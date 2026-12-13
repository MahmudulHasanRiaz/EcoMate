import { EcoMateLockup } from '@/components/brand-mark';
import '@/components/public-site/public-site.css';

/**
 * Reload/navigation shell. This MUST match the public-site header
 * exactly (full official lockup, same bar) — the old mk header here
 * flashed for a few milliseconds on every reload before the real
 * page replaced it. Theme colours come from the pre-paint init
 * script in app/layout.tsx (data-theme + .dark).
 */
export default function Loading() {
  return (
    <div className="ps-root" aria-busy="true" aria-label="Loading">
      <header className="site-header">
        <div className="bar">
          <span className="logo" aria-hidden="true">
            <EcoMateLockup className="logo-lockup" />
          </span>
          <span className="ps-skel" style={{ width: 120, height: 36, borderRadius: 999 }} />
        </div>
      </header>
      <main className="wrap" style={{ paddingTop: 40 }}>
        <span className="ps-skel" style={{ display: 'block', width: 'min(560px, 90%)', height: 44, margin: '0 auto' }} />
        <span className="ps-skel" style={{ display: 'block', width: 'min(420px, 80%)', height: 18, margin: '18px auto 0' }} />
        <span className="ps-skel" style={{ display: 'block', width: 220, height: 48, borderRadius: 999, margin: '26px auto 0' }} />
      </main>
    </div>
  );
}
