import { Info } from 'lucide-react'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import { cn } from '@/lib/utils'

/**
 * Page/section explanations live behind this info (i) affordance, not as
 * visible text blocks under the title (owner UX rule): clean minimal
 * pages, explanation one tap/click away — popover, so it works on touch
 * as well as mouse. Tutorials/how-to live in Help Center, separate.
 */
export function PageInfo({
  text,
  className,
}: {
  text: string
  className?: string
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type='button'
          aria-label='About this page'
          title='About this page'
          className={cn(
            'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            className,
          )}
        >
          <Info className='h-4 w-4' />
        </button>
      </PopoverTrigger>
      <PopoverContent align='start' className='w-auto max-w-xs p-3 text-sm'>
        {text}
      </PopoverContent>
    </Popover>
  )
}
