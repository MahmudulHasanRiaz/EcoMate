import { cn } from '@/lib/utils'

/**
 * The one admin page-title format (Boss, 2027-01-01). Long titles
 * truncate on one line (full text in `title`), never break or
 * overwrite header actions. Use on every page instead of ad-hoc
 * h1/h2 classes; dashboard.css also unifies legacy h1/h2 in Main.
 */
export function PageTitle({
  children,
  className,
  as: Tag = 'h2',
}: {
  children: React.ReactNode
  className?: string
  as?: 'h1' | 'h2'
}) {
  const text = typeof children === 'string' ? children : undefined
  return (
    <Tag className={cn('page-title flex items-center gap-2', className)} title={text}>
      {children}
    </Tag>
  )
}
