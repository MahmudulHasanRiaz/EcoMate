import type { SVGProps } from 'react'
import { cn } from '../lib/utils'

/**
 * The EcoMate brand loader — the FINAL V2 Polished three-leaf "E"
 * mark. This is the ONLY loader in the POS app: no lucide loader
 * icon, no shadcn spinner icon, no border-circle spinner.
 *
 * Motion (Boss, 2026-12-06): the whole mark NEVER spins. The three
 * leaves assemble top-to-bottom (160ms stagger), hold
 * briefly as the complete solid logo, then release sequentially
 * (1700ms loop, keyframes in index.css); travel and glow scale
 * with size, so tiny inline loaders stay crisp. Reduced motion
 * renders the static mark.
 *
 * Light-only, like the rest of POS: the app has no dark theme, so
 * there is no dark variant here — if a dark theme is ever added,
 * this loader needs a lifted-blue (#5B8CFF) dark version, never
 * plain blue on dark. Tone:
 * - `brand` (default): brand-blue #1446CB mark, for pages/cards.
 * - `current`: inherits the surrounding text colour — for the
 *   emerald login buttons, where the mark must read in the
 *   button's own dark text (text-slate-950 on bg-emerald-500).
 * Sizes: `sm` inline in buttons (16px), `md` inline/card (24px),
 * `lg` full-page (48px).
 *
 * The three leaf paths are verbatim from the admin EcoMateLogo
 * (apps/admin/src/assets/ecomate-logo.tsx) — do not redraw.
 */
const SIZES = {
  sm: 'ecomate-loader--sm h-4 w-4',
  md: 'ecomate-loader--md h-6 w-6',
  lg: 'ecomate-loader--lg h-12 w-12',
} as const

export type EcoMateLoaderSize = keyof typeof SIZES
export type EcoMateLoaderTone = 'brand' | 'current'

export function EcoMateLoader({
  size = 'md',
  tone = 'brand',
  className,
  ...props
}: {
  size?: EcoMateLoaderSize
  tone?: EcoMateLoaderTone
  className?: string
} & SVGProps<SVGSVGElement>) {
  return (
    <svg
      id='ecomate-logo'
      viewBox='0 0 192 192'
      xmlns='http://www.w3.org/2000/svg'
      fill='currentColor'
      role='status'
      aria-label='Loading'
      className={cn(
        'ecomate-loader shrink-0',
        tone === 'brand' && 'text-[#1446CB]',
        SIZES[size],
        className,
      )}
      {...props}
    >
      <title>EcoMate</title>
      <path className='ecomate-loader__leaf' style={{ animationDelay: '0ms' }} d='M 98.33 26.71 C 75.42 43.69 34.42 82.87 66.20 107.43 C 59.44 98.66 60.88 81.85 86.90 61.92 C 102.94 49.73 105.11 36.19 98.33 26.71 Z' />
      <path className='ecomate-loader__leaf' style={{ animationDelay: '160ms' }} d='M 115.08 56.21 C 92.17 73.19 51.17 112.37 82.95 136.93 C 76.19 128.16 77.63 111.35 103.65 91.42 C 119.69 79.23 121.86 65.69 115.08 56.21 Z' />
      <path className='ecomate-loader__leaf' style={{ animationDelay: '320ms' }} d='M 131.83 85.71 C 108.92 102.69 67.92 141.87 99.70 166.43 C 92.94 157.66 94.38 140.85 120.40 120.92 C 136.44 108.73 138.61 95.19 131.83 85.71 Z' />
    </svg>
  )
}
