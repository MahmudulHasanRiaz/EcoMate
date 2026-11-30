import { cn } from '@/lib/utils'
import { EcoMateLogo } from './ecomate-logo'

/**
 * The EcoMate brand loader — the FINAL V2 Polished three-leaf "E"
 * mark, gently spinning. This is the ONLY loader in the tenant admin:
 * no lucide loader icon, no shadcn spinner icon, no
 * border-circle spinner anywhere.
 *
 * THEME-AWARE, per the brand guideline (brand/guideline): brand blue
 * #1446CB is the default on light; on dark the blue is lifted to
 * #5B8CFF so it stays alive on dark — never plain blue on a dark
 * background. The mark is white only where the surface demands it:
 * pass a colour override (e.g. `text-white dark:text-white`) for a
 * coloured button. Sizes: `sm` fits inline in buttons (16px),
 * `md` inline/card (24px), `lg` full-page (48px).
 *
 * Motion: one slow spin (Tailwind `animate-spin`, 1s linear).
 * `motion-reduce:animate-none` respects prefers-reduced-motion.
 */
const SIZES = {
  sm: 'h-4 w-4',
  md: 'h-6 w-6',
  lg: 'h-12 w-12',
} as const

export type EcoMateLoaderSize = keyof typeof SIZES

export function EcoMateLoader({
  size = 'md',
  className,
}: {
  size?: EcoMateLoaderSize
  className?: string
}) {
  return (
    <EcoMateLogo
      role='status'
      aria-label='Loading'
      className={cn(
        'animate-spin motion-reduce:animate-none shrink-0',
        'text-[#1446CB] dark:text-[#5B8CFF]',
        SIZES[size],
        className,
      )}
    />
  )
}
