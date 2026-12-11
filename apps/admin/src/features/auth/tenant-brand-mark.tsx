import { useState } from 'react'
import { EcoMateLogo } from '@/assets/ecomate-logo'
import { mediaUrl } from '@/lib/utils'
import type { BrandMark } from './branding'

/**
 * The tenant's brand mark on the auth pages — rendered EXACTLY the way
 * the storefront header renders the same tenant (StoreBrand), from
 * the same display mode (`branding.display`, systems[0].display):
 *
 * - 'logo': the store logo on its own, as-is (wide/short logos keep
 *   their shape, `h-10 w-auto`) — no name, no tile beside it.
 * - 'name+logo': the storefront favicon (32px) beside the store name.
 * - 'name': the store name alone.
 * - 'ecomate' (login round 3 fallback — the tenant set up NO logo):
 *   the EcoMate logo above the name, stacked and centred — never the
 *   bare name alone. In 'logo' mode the name is empty, so this is the
 *   EcoMate logo alone. The mark is the REAL EcoMate leaf
 *   (`EcoMateLogo`, from the storefront's ecomate.svg) at logo size
 *   (`size-10`, no bordered tile), in the auth brand colour: here it
 *   IS the logo, not an icon chip. (Login round 4: the shadcn
 *   `Command` icon used to stand in for EcoMate here — Boss caught
 *   it live. It is gone; nothing on the auth pages uses it anymore.)
 *
 * There is no initials tile: the storefront never renders one. A
 * plain <img> (not SafeImage) is deliberate here: SafeImage degrades
 * to a "No Image" picture on error, while a brand mark must degrade
 * to the name text. A broken image URL therefore falls through to
 * the name instead of showing a placeholder.
 */
export function TenantBrandMark({ mark }: { mark: BrandMark }) {
  const [imgFailed, setImgFailed] = useState(false)

  if (mark.kind === 'logo' && mark.src && !imgFailed) {
    return (
      <img
        src={mediaUrl(mark.src)}
        alt={mark.name ? `${mark.name} logo` : 'Store logo'}
        className='h-10 w-auto max-w-60 object-contain'
        onError={() => setImgFailed(true)}
      />
    )
  }

  if (mark.kind === 'favicon' && mark.src && !imgFailed) {
    return (
      <span className='flex items-center gap-2'>
        <img
          src={mediaUrl(mark.src)}
          alt=''
          className='size-8 rounded-[3px] object-contain'
          onError={() => setImgFailed(true)}
        />
        <h1 className='text-base font-medium tracking-tight'>{mark.name}</h1>
      </span>
    )
  }

  if (mark.kind === 'name' && mark.name) {
    return (
      <h1 className='text-base font-medium tracking-tight'>{mark.name}</h1>
    )
  }

  if (mark.kind === 'ecomate') {
    return (
      <span className='flex flex-col items-center gap-1.5'>
        <EcoMateLogo
          className='size-10 text-[var(--auth-brand)]'
          aria-label='EcoMate'
        />
        {mark.name ? (
          <h1 className='text-base font-medium tracking-tight'>{mark.name}</h1>
        ) : null}
      </span>
    )
  }

  return (
    <span className='flex size-10 items-center justify-center rounded-[3px] border bg-background'>
      <EcoMateLogo className='size-5 text-[var(--auth-brand)]' />
    </span>
  )
}
