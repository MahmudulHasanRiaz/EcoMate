// The generic LandingFooter is rendered by the landing page itself
// (suppressed for Gur/Food own-footer templates), never here — a
// layout-level footer duplicated below those sign-offs.
// Landing pages use only the shared root fonts (Geist via `font-sans`).
// This layout previously declared a second Bangla font instance
// (--font-hind-siliguri, 5 weights × 2 subsets), but that variable was
// never referenced anywhere in the landing subtree — the wrapper only
// ever applied `font-sans` — so the duplicate preloaded up to 10 extra
// woff2 files with zero visual effect. Removed; rendering is unchanged.
export default function LandingLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="font-sans">
      {children}
    </div>
  );
}
