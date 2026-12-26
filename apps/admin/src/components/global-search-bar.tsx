import { SearchIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useSearch } from '@/context/search-provider'
import { Button } from './ui/button'
import { useEntitlementsStore } from '@/stores/entitlements-store'

export function GlobalSearchBar({
  className,
  ...props
}: React.ComponentProps<'button'>) {
  const { openSearch, open } = useSearch()
  const features = useEntitlementsStore((s) => s.features)
  // Global search is its own licence feature (admin_global_search):
  // no feature, no search box (Cmd+K navigation commands still work).
  const canGlobalSearch =
    features.includes('*') || features.includes('admin_global_search')
  if (!canGlobalSearch) return null

  return (
    <Button
      {...props}
      variant='outline'
      aria-expanded={open}
      aria-label='Search orders, products, customers'
      title='Search (⌘K)'
      aria-keyshortcuts='Meta+K Control+K'
      className={cn(
        // Shrinkable (max-width, never fixed flex-none): the search
        // truncates before the store/org name or user name does.
        // Mobile: icon-only on the left (brand sits centre); the full
        // search field returns from sm up.
        'group relative h-10 w-10 shrink-0 justify-start rounded-md bg-muted/25 text-sm font-normal text-muted-foreground shadow-none hover:bg-accent sm:h-8 sm:w-full sm:min-w-0 sm:flex-1 sm:max-w-40 sm:pe-12 md:max-w-44 lg:max-w-56 xl:max-w-72',
        className,
      )}
      onClick={openSearch}
    >
      <SearchIcon
        aria-hidden='true'
        className='absolute inset-s-3 top-1/2 -translate-y-1/2 sm:inset-s-1.5'
        size={16}
      />
      <span className='ms-6 hidden truncate sm:inline'>
        Search orders, products, customers...
      </span>
      <kbd className='pointer-events-none absolute inset-e-[0.3rem] top-[0.3rem] hidden h-5 items-center gap-1 rounded border bg-muted px-1.5 font-mono text-[10px] font-medium opacity-100 select-none sm:flex'>
        <span className='text-xs'>⌘</span>K
      </kbd>
    </Button>
  )
}
