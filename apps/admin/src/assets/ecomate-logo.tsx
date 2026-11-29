import { type SVGProps } from 'react'
import { cn } from '@/lib/utils'

/**
 * The REAL EcoMate logo — the leaf mark from the storefront
 * (`apps/storefront/public/icons/ecomate.svg`, the "on EcoMate"
 * attribution mark) and the admin favicon (`public/images/favicon.svg`,
 * the same leaf in a navy circle). Two overlapping petals, drawn in
 * `currentColor` so it follows the text/brand colour of wherever it
 * sits (light + dark themes).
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
      viewBox='0 0 16 14'
      xmlns='http://www.w3.org/2000/svg'
      fill='currentColor'
      className={cn('size-6', className)}
      {...props}
    >
      <title>EcoMate</title>
      <path
        d='M8 1C8 1 3.5 3.5 2 7C0.5 10.5 3 13 8 13C13 13 15.5 10.5 14 7C12.5 3.5 8 1 8 1Z'
        opacity='0.35'
      />
      <path
        d='M8 3C8 3 5 4.75 4 7C3 9.25 4.5 11 8 11C11.5 11 13 9.25 12 7C11 4.75 8 3 8 3Z'
        opacity='0.5'
      />
    </svg>
  )
}
