import { type SVGProps } from 'react'
import { cn } from '@/lib/utils'

/**
 * The REAL EcoMate logo — the V2 Polished three-leaf "E" mark
 * (brand/01_Main-Icon/EcoMate_Icon_Final.svg; the same three paths
 * the storefront bundles as `EcoMateLogo` and the console login
 * bundles in `apps/platform-admin/src/assets/ecomate-logo.tsx`).
 * Drawn in `currentColor` so it follows the text/brand colour of
 * wherever it sits (light + dark themes).
 *
 * Do NOT substitute the old two-petal mark (the two overlapping
 * petals in the old `public/icons/ecomate.svg`, viewBox `0 0 16 14`)
 * or any icon-font glyph: the V2 three-leaf mark is the final brand
 * since 2026-11-30.
 *
 * Login round 4: the auth brand header used to render the shadcn
 * `Command` icon (`@/assets/logo`, the ⌘-like mark) as the "EcoMate
 * logo" fallback — Boss caught it on the live screenshot ("Asar kotha
 * ecomate er logo... aslo shadcn er ta kno?"). That icon is gone from
 * the auth pages; this is the EcoMate mark.
 */
export function EcoMateLogo({ className, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg
      id='ecomate-logo'
      viewBox='0 0 192 192'
      xmlns='http://www.w3.org/2000/svg'
      fill='currentColor'
      className={cn('size-6', className)}
      {...props}
    >
      <title>EcoMate</title>
      <path d='M 98.33 26.71 C 75.42 43.69 34.42 82.87 66.20 107.43 C 59.44 98.66 60.88 81.85 86.90 61.92 C 102.94 49.73 105.11 36.19 98.33 26.71 Z' />
      <path d='M 115.08 56.21 C 92.17 73.19 51.17 112.37 82.95 136.93 C 76.19 128.16 77.63 111.35 103.65 91.42 C 119.69 79.23 121.86 65.69 115.08 56.21 Z' />
      <path d='M 131.83 85.71 C 108.92 102.69 67.92 141.87 99.70 166.43 C 92.94 157.66 94.38 140.85 120.40 120.92 C 136.44 108.73 138.61 95.19 131.83 85.71 Z' />
    </svg>
  )
}
