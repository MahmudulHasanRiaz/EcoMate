import { Info } from 'lucide-react'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { translateText, useAdminLanguage } from '@/lib/language'

/**
 * Page/section explanations live behind this info (i) affordance, not as
 * visible text blocks under the title (owner UX rule): clean minimal
 * pages, explanation one tap/click away — popover, so it works on touch
 * as well as mouse. Tutorials/how-to live in Help Center, separate.
 *
 * Mobile/language contract (Boss, 2026-12-16: some info buttons did
 * nothing on phone and text ignored the EN/BN switcher):
 * - 32px tap target (negative margin keeps the layout footprint ~24px),
 *   never a hover-only tooltip / native title-only span.
 * - Content follows the language switcher: `textBn` when the caller has
 *   a real Bangla string, otherwise the phrase dictionary via
 *   translateText (long English sentences have exact PHRASES entries;
 *   the DOM translation layer alone left them English because its
 *   known-word threshold fails on full sentences).
 * - data-no-translate: this component localizes itself, so the DOM
 *   layer must not re-translate or "restore" its text/aria-label.
 */
export function PageInfo({
  text,
  textBn,
  className,
}: {
  text: string
  textBn?: string
  className?: string
}) {
  const bn = useAdminLanguage().language === 'bn'
  const label = bn ? 'এই পেজ সম্পর্কে' : 'About this page'
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type='button'
          data-no-translate
          aria-label={label}
          title={label}
          className={cn(
            '-m-1 inline-flex h-8 w-8 shrink-0 cursor-pointer touch-manipulation items-center justify-center rounded-full text-muted-foreground transition-[color,background-color,transform] duration-160 ease-out hover:bg-muted hover:text-foreground active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            className,
          )}
        >
          <Info className='h-4 w-4' aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent
        data-no-translate
        align='start'
        collisionPadding={12}
        className='w-auto max-w-[min(20rem,calc(100vw-1.5rem))] rounded-xl p-3 text-sm leading-relaxed'
      >
        {bn ? (textBn ?? translateText(text)) : text}
      </PopoverContent>
    </Popover>
  )
}
