import type { SVGProps } from 'react';

/**
 * The REAL EcoMate logo — the V2 Polished three-leaf "E" mark
 * (brand/01_Main-Icon/EcoMate_Icon_Final.svg; the same three paths
 * the console login bundles as `EcoMateLogo` and the packing app
 * bundles as assets/brand/ecomate_mark.svg). Drawn in `currentColor`
 * so callers set the brand colour (`text-[#1446CB]` for EcoMate's
 * own blue) via className.
 *
 * Do NOT substitute the old two-petal mark (the two overlapping
 * petals in the old `public/icons/ecomate.svg`, viewBox `0 0 16 14`)
 * or any icon-font glyph: the V2 three-leaf mark is the final brand
 * since 2026-11-30.
 */
export function EcoMateLogo({ className, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 192 192"
      xmlns="http://www.w3.org/2000/svg"
      fill="currentColor"
      className={className}
      {...props}
    >
      <title>EcoMate</title>
      <path d="M 98.33 26.71 C 75.42 43.69 34.42 82.87 66.20 107.43 C 59.44 98.66 60.88 81.85 86.90 61.92 C 102.94 49.73 105.11 36.19 98.33 26.71 Z" />
      <path d="M 115.08 56.21 C 92.17 73.19 51.17 112.37 82.95 136.93 C 76.19 128.16 77.63 111.35 103.65 91.42 C 119.69 79.23 121.86 65.69 115.08 56.21 Z" />
      <path d="M 131.83 85.71 C 108.92 102.69 67.92 141.87 99.70 166.43 C 92.94 157.66 94.38 140.85 120.40 120.92 C 136.44 108.73 138.61 95.19 131.83 85.71 Z" />
    </svg>
  );
}
