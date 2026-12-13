/**
 * Instant loading shell for dynamic routes (blog, signup, sign-in…).
 * Shown the moment navigation starts — same dark-first chrome as the
 * real pages, same header pill, hero bars and mock panel geometry —
 * so a route change never sits on a blank white wait. The home page
 * is statically prerendered, so this rarely shows there; the streamed
 * sections on home use SectionSkeletons.tsx instead.
 */
import { BrandWordmark, EcoMateMark } from '@/components/brand-mark';

export default function Loading() {
  return (
    <div className="mk-page" aria-hidden="true">
      <header className="mk-nav">
        <div className="mk-nav-bar">
          <span className="mk-logo" aria-hidden="true">
            <span className="mk-logo-mark"><EcoMateMark /></span>
            <BrandWordmark name="EcoMate" />
          </span>
          <span
            className="mk-sk motion-shimmer"
            style={{ width: 96, height: 34, borderRadius: 6, marginLeft: 'auto' }}
          />
        </div>
      </header>
      <main>
        <section className="mk-hero">
          <div className="mk-w">
            <span
              className="mk-sk motion-shimmer"
              style={{ width: 180, height: 22, borderRadius: 999 }}
            />
            <div style={{ display: 'grid', gap: 12, marginTop: 20 }}>
              <span
                className="mk-sk motion-shimmer"
                style={{ width: '82%', height: 44, borderRadius: 6 }}
              />
              <span
                className="mk-sk motion-shimmer"
                style={{ width: '64%', height: 44, borderRadius: 6 }}
              />
            </div>
            <div style={{ marginTop: 16 }}>
              <span
                className="mk-sk motion-shimmer"
                style={{ width: '52%', height: 20, borderRadius: 4 }}
              />
            </div>
            <div style={{ display: 'flex', gap: 12, marginTop: 24 }}>
              <span
                className="mk-sk motion-shimmer"
                style={{ width: 160, height: 40, borderRadius: 6 }}
              />
              <span
                className="mk-sk motion-shimmer"
                style={{ width: 140, height: 40, borderRadius: 6 }}
              />
            </div>
            <div
              className="mk-sk motion-shimmer"
              style={{ width: '100%', height: 220, borderRadius: 6, marginTop: 32 }}
            />
          </div>
        </section>
      </main>
    </div>
  );
}
