import type { SVGProps } from 'react';
import { EcoMateLogo } from './EcoMateLogo';

/**
 * The EcoMate brand loader — the FINAL V2 Polished three-leaf "E"
 * mark, gently spinning. This is the ONLY loader in the storefront:
 * no lucide loader icon, no shadcn spinner icon, no border-circle
 * spinner anywhere.
 *
 * THEME-AWARE, per the brand guideline (brand/guideline): brand blue
 * #1446CB is the default on light. The storefront is light-only (no
 * dark theme in this app), so there is no dark variant here — if a
 * dark theme is ever added, this loader needs a lifted-blue
 * (#5B8CFF) dark version, never plain blue on dark. Tone:
 * - `brand` (default): brand-blue mark, for pages and cards.
 * - `current`: inherits the surrounding text colour — for coloured
 *   buttons, where the mark must read white on the button fill.
 * Sizes: `sm` fits inline in buttons (20px), `md` inline/card (24px),
 * `lg` full-page (48px).
 *
 * Motion: one slow spin (Tailwind `animate-spin`, 1s linear).
 * `motion-reduce:animate-none` respects prefers-reduced-motion.
 */
const SIZES = {
  sm: 'h-5 w-5',
  md: 'h-6 w-6',
  lg: 'h-12 w-12',
} as const;

export type EcoMateLoaderSize = keyof typeof SIZES;
export type EcoMateLoaderTone = 'brand' | 'current';

export function EcoMateLoader({
  size = 'md',
  tone = 'brand',
  className,
  ...props
}: {
  size?: EcoMateLoaderSize;
  tone?: EcoMateLoaderTone;
  className?: string;
} & SVGProps<SVGSVGElement>) {
  return (
    <EcoMateLogo
      role="status"
      aria-label="Loading"
      className={`animate-spin motion-reduce:animate-none shrink-0 ${SIZES[size]}${tone === 'brand' ? ' text-brand-blue' : ''}${className ? ` ${className}` : ''}`}
      {...props}
    />
  );
}
