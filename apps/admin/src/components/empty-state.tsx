import type { ComponentType, ReactNode } from 'react'
import { Inbox } from 'lucide-react'
import { cn } from '@/lib/utils'

/**
 * The one compact empty state (audit 2026-12-26: huge empty boxes and
 * duplicate empty messages). Small, centred, one line of guidance and
 * an optional CTA slot — render this INSTEAD of a table + pagination,
 * never stacked with a second "no results" message.
 */
export function EmptyState({
  icon: Icon = Inbox,
  title,
  description,
  action,
  className,
}: {
  icon?: ComponentType<{ className?: string }>
  title: string
  description?: string
  /** CTA slot — a Button/Link that resolves the empty state. */
  action?: ReactNode
  className?: string
}) {
  return (
    <div
      className={cn(
        'flex flex-col items-center gap-1.5 rounded-md border border-dashed border-input bg-surface px-4 py-6 text-center',
        className,
      )}
    >
      <span className='flex size-8 items-center justify-center rounded-md border border-border bg-sunken text-muted-foreground'>
        <Icon className='size-4' aria-hidden />
      </span>
      <p className='text-sm font-semibold text-foreground'>{title}</p>
      {description && (
        <p className='max-w-sm text-[13px] leading-snug text-muted-foreground'>{description}</p>
      )}
      {action && <div className='mt-2 flex items-center gap-2'>{action}</div>}
    </div>
  )
}
