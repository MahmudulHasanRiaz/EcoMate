/**
 * EcoMate V2 mark — the final brand mark (V2 Polished, approved
 * 2026-11-29): three identical leaves forming an "E", from
 * brand/logo/EcoMate_Icon_Final.svg (viewBox 0 0 192 192).
 *
 * The paths paint with `currentColor`, so the mark is theme-aware via
 * CSS: brand blue (#1446CB) on light, lifted brand blue (#5B8CFF) on
 * dark (see .mk-logo-mark in globals.css). Never hardcode a fill here.
 * Plain component — safe to import from server and client components.
 */
export const V2_LEAF_PATHS = [
  'M 98.33 26.71 C 75.42 43.69 34.42 82.87 66.20 107.43 C 59.44 98.66 60.88 81.85 86.90 61.92 C 102.94 49.73 105.11 36.19 98.33 26.71 Z',
  'M 115.08 56.21 C 92.17 73.19 51.17 112.37 82.95 136.93 C 76.19 128.16 77.63 111.35 103.65 91.42 C 119.69 79.23 121.86 65.69 115.08 56.21 Z',
  'M 131.83 85.71 C 108.92 102.69 67.92 141.87 99.70 166.43 C 92.94 157.66 94.38 140.85 120.40 120.92 C 136.44 108.73 138.61 95.19 131.83 85.71 Z',
] as const;

export function EcoMateMark({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 192 192"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
    >
      {V2_LEAF_PATHS.map((d) => (
        <path key={d.slice(0, 12)} d={d} />
      ))}
    </svg>
  );
}

/**
 * Two-tone wordmark: "Eco" in brand blue, "Mate" in navy/white, Plus
 * Jakarta Sans Bold, tracking -2% (brand guideline, .mk-logo-word).
 * Only splits when the name IS EcoMate; any other operator brand name
 * renders plain so a white-label name is never sliced in two.
 */
export function BrandWordmark({
  name,
  twoTone = true,
}: {
  name: string;
  twoTone?: boolean;
}) {
  if (twoTone && name.toLowerCase() === 'ecomate') {
    return (
      <span className="mk-logo-word">
        <span className="mk-logo-eco">Eco</span>
        <span className="mk-logo-mate">Mate</span>
      </span>
    );
  }
  return <span className="mk-logo-word">{name}</span>;
}

/**
 * Official EcoMate lockup (brand/lockup/EcoMate_Lockup_Light.svg /
 * _Dark.svg geometry, viewBox 0 0 536 119): three-leaf mark + two-tone
 * Plus Jakarta Sans Bold wordmark, tracking -2. This is the ONLY way
 * the name is shown beside the mark — never a tile icon with the name
 * typed manually next to it. Colours come from .mk-lockup in
 * globals.css: mark + "Eco" #1446CB light / #5B8CFF dark, "Mate"
 * navy #031233 light / white dark.
 */
export function EcoMateLockup({ className }: { className?: string }) {
  return (
    <svg
      className={className ?? 'mk-lockup'}
      viewBox="0 0 536 119"
      role="img"
      aria-label="EcoMate"
      focusable="false"
    >
      <g transform="translate(16,16)">
        <g transform="scale(0.62) translate(-54.57,-26.71)">
          {V2_LEAF_PATHS.map((d) => (
            <path key={d.slice(0, 12)} className="mk-lockup-mark" d={d} />
          ))}
        </g>
        <text
          x="66.15"
          y="80.81"
          fontFamily="Plus Jakarta Sans"
          fontWeight="700"
          fontSize="100"
          letterSpacing="-2"
        >
          <tspan className="mk-lockup-eco">Eco</tspan>
          <tspan className="mk-lockup-mate">Mate</tspan>
        </text>
      </g>
    </svg>
  );
}
