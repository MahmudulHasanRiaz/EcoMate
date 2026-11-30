import { EcoMateLogo } from '../assets/ecomate-logo';

/**
 * The EcoMate brand loader — the FINAL V2 Polished three-leaf "E"
 * mark, gently spinning. This is the ONLY loader in the console:
 * no lucide loader icon, no shadcn spinner icon, no
 * border-circle spinner anywhere (the old ring spinner is gone).
 *
 * Colour comes from the `.ecomate-loader` class in styles.css —
 * THEME-AWARE, per the brand guideline (brand/guideline): brand blue
 * #1446CB on light; on dark the blue is lifted to #5B8CFF so it
 * stays alive on dark — never plain blue on a dark background.
 * (The console is dark by default.) Sizes: `sm` fits inline in
 * buttons (16px), `md` inline/card (24px), `lg` full-page (48px).
 *
 * Motion: one slow spin (1s linear, `ecomate-loader-spin` keyframes
 * in styles.css). `prefers-reduced-motion` stops the spin.
 */
const SIZES = {
  sm: 'ecomate-loader--sm',
  md: 'ecomate-loader--md',
  lg: 'ecomate-loader--lg',
} as const;

export type EcoMateLoaderSize = keyof typeof SIZES;

export function EcoMateLoader({
  size = 'md',
  className,
}: {
  size?: EcoMateLoaderSize;
  className?: string;
}) {
  return (
    <EcoMateLogo
      role="status"
      aria-label="Loading"
      className={`ecomate-loader ${SIZES[size]}${className ? ` ${className}` : ''}`}
    />
  );
}
