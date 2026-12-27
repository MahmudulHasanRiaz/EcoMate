import { useMemo, useState, type JSX } from 'react'
import { useLocation, useNavigate, Link } from '@tanstack/react-router'
import { Search, SearchX } from 'lucide-react'
import { cn } from '@/lib/utils'
import { buttonVariants } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ScrollArea } from '@/components/ui/scroll-area'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'

type SidebarNavItem = {
  href: string
  title: string
  icon: JSX.Element
  /** Extra search terms (moved settings stay findable). */
  keywords?: string
  /** Hidden from the nav list; shown only as a search result. */
  searchOnly?: boolean
}

type SidebarNavGroup = {
  groupLabel: string
  items: SidebarNavItem[]
}

type SidebarNavProps = React.HTMLAttributes<HTMLElement> & {
  items?: SidebarNavItem[]
  groups?: SidebarNavGroup[]
}

/**
 * Settings navigation (cycle-7 lane A): search box filters items by
 * title (group labels stay visible while their items match), group
 * labels render as real headings instead of aria-only dividers, and a
 * no-match search shows an honest empty state — never a blank nav.
 */
export function SidebarNav({ className, items, groups, ...props }: SidebarNavProps) {
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const [val, setVal] = useState(pathname ?? '')
  const [query, setQuery] = useState('')

  const allGroups: SidebarNavGroup[] = useMemo(
    () => groups ?? [{ groupLabel: '', items: items ?? [] }],
    [groups, items]
  )
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const visibleGroups = allGroups
    .map((group) => ({
      ...group,
      items: tokens.length
        ? group.items.filter((item) =>
            tokens.every((token) =>
              `${group.groupLabel} ${item.title} ${item.keywords ?? ''}`
                .toLowerCase().includes(token)
            )
          )
        : group.items.filter((item) => !item.searchOnly),
    }))
    .filter((group) => group.items.length > 0)
  const noMatches = tokens.length > 0 && visibleGroups.length === 0

  const handleSelect = (e: string) => {
    setVal(e)
    navigate({ to: e })
  }

  const searchBox = (
    <div className='relative px-1 pb-2'>
      <Search
        aria-hidden
        className='pointer-events-none absolute inset-s-3 top-1/2 size-3.5 -translate-y-[calc(50%+4px)] text-muted-foreground'
      />
      <Input
        type='search'
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder='Search settings…'
        aria-label='Search settings'
        className='h-8 rounded-[4px] ps-8 text-[13px]'
      />
    </div>
  )

  const emptyState = (
    <div className='flex flex-col items-center gap-1.5 px-3 py-6 text-center text-[13px] text-muted-foreground'>
      <SearchX aria-hidden className='size-5' />
      <span>No settings match “{query.trim()}”</span>
    </div>
  )

  const itemLink = (item: SidebarNavItem, extra?: string) => (
    <Link
      key={item.href}
      to={item.href}
      title={item.title}
      aria-current={pathname === item.href ? 'page' : undefined}
      className={cn(
        buttonVariants({ variant: 'ghost' }),
        pathname === item.href
          ? 'bg-muted hover:bg-accent'
          : 'hover:bg-accent hover:underline',
        'h-8 justify-start text-[13px]',
        extra
      )}
    >
      <span className='me-2 shrink-0'>{item.icon}</span>
      <span className='truncate'>{item.title}</span>
    </Link>
  )

  return (
    <>
      <div className='p-1 md:hidden'>
        {searchBox}
        {noMatches ? (
          emptyState
        ) : (
          <Select value={val} onValueChange={handleSelect}>
            <SelectTrigger className='h-12 w-full sm:w-48' aria-label='Select setting'>
              <SelectValue placeholder='Select setting' />
            </SelectTrigger>
            <SelectContent>
              {visibleGroups.map((group) =>
                group.groupLabel ? (
                  <SelectGroup key={group.groupLabel}>
                    <SelectLabel>{group.groupLabel}</SelectLabel>
                    {group.items.map((item) => (
                      <SelectItem key={item.href} value={item.href}>
                        <div className='flex gap-x-4 px-2 py-1'>
                          <span className='scale-125'>{item.icon}</span>
                          <span className='text-md'>{item.title}</span>
                        </div>
                      </SelectItem>
                    ))}
                  </SelectGroup>
                ) : (
                  group.items.map((item) => (
                    <SelectItem key={item.href} value={item.href}>
                      <div className='flex gap-x-4 px-2 py-1'>
                        <span className='scale-125'>{item.icon}</span>
                        <span className='text-md'>{item.title}</span>
                      </div>
                    </SelectItem>
                  ))
                )
              )}
            </SelectContent>
          </Select>
        )}
      </div>

      {/* Medium screens (horizontal scroll) */}
      <div className='hidden md:block lg:hidden'>
        {searchBox}
        {noMatches ? (
          emptyState
        ) : (
          <ScrollArea
            orientation='horizontal'
            type='always'
            className='w-full min-w-40 bg-background px-1 py-2'
          >
            <nav
              className={cn('flex space-x-2 py-1', className)}
              aria-label='Settings'
              {...props}
            >
              {visibleGroups.map((group) => (
                <div
                  key={group.groupLabel || 'settings'}
                  role='group'
                  aria-label={group.groupLabel || undefined}
                  className='flex items-center space-x-2'
                >
                  {group.groupLabel && (
                    <span className='whitespace-nowrap ps-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground'>
                      {group.groupLabel}
                    </span>
                  )}
                  {group.items.map((item) =>
                    itemLink(item, 'whitespace-nowrap')
                  )}
                </div>
              ))}
            </nav>
          </ScrollArea>
        )}
      </div>

      {/* Large screens (vertical scrollable sidebar) */}
      <div className='hidden min-h-0 w-full min-w-40 flex-1 flex-col bg-background px-1 py-2 pe-3 lg:flex'>
        {searchBox}
        {noMatches ? (
          emptyState
        ) : (
          <div className='min-h-0 flex-1 overflow-y-auto overscroll-contain pe-1'>
            <nav
              className={cn('flex flex-col space-y-1', className)}
              aria-label='Settings'
              {...props}
            >
              {visibleGroups.map((group, groupIndex) => (
                <div
                  key={group.groupLabel || 'settings'}
                  role='group'
                  aria-label={group.groupLabel || undefined}
                  className={cn(
                    'space-y-0.5',
                    groupIndex > 0 && 'mt-2 border-t border-border/70 pt-2'
                  )}
                >
                  {group.groupLabel && (
                    <p className='px-3 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground'>
                      {group.groupLabel}
                    </p>
                  )}
                  {group.items.map((item) => itemLink(item, 'w-full'))}
                </div>
              ))}
            </nav>
          </div>
        )}
      </div>
    </>
  )
}
