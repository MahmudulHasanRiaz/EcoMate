/**
 * LEGACY — DO NOT USE. This was the shadcn `Command` icon used as a
 * stand-in "EcoMate logo" on the auth pages (login round 4, Boss
 * caught it live: "aslo shadcn er ta kno?"). The real EcoMate mark
 * is `EcoMateLogo` (`./ecomate-logo`, the leaf from the storefront's
 * ecomate.svg). Nothing imports this file anymore; it is kept only
 * because the snapshot push cannot express a deletion.
 */
import { type SVGProps } from 'react'
import { cn } from '@/lib/utils'

export function Logo({ className, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg
      id='admin-logo'
      viewBox='0 0 24 24'
      xmlns='http://www.w3.org/2000/svg'
      height='24'
      width='24'
      fill='none'
      stroke='currentColor'
      strokeWidth='2'
      strokeLinecap='round'
      strokeLinejoin='round'
      className={cn('size-6', className)}
      {...props}
    >
      <title>Admin</title>
      <path d='M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3' />
    </svg>
  )
}
