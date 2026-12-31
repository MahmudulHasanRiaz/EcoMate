import React from 'react'
import { useNavigate } from '@tanstack/react-router'
import {
  ArrowRight,
  Laptop,
  Moon,
  Sun,
  SearchX,
  AlertCircle,
  RotateCcw,
  Clock,
} from 'lucide-react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { useSearch } from '@/context/search-provider'
import { useTheme } from '@/context/theme-provider'
import {
  CommandDialog,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from '@/components/ui/command'
import { sidebarData } from './layout/data/sidebar-data'
import { filterNavItems } from './layout/data/sidebar-filter'
import { useEntitlementsStore } from '@/stores/entitlements-store'
import { useAuthStore } from '@/stores/auth-store'
import { ScrollArea } from './ui/scroll-area'
import { formatMoney, humanizeEnum } from '@/lib/format'

function formatCurrency(n: number) {
  return formatMoney(n)
}

export function CommandPalette() {
  const navigate = useNavigate()
  const { setTheme } = useTheme()
  const features = useEntitlementsStore((s) => s.features)
  // Permissions must reach the nav filter or permission-gated pages
  // (Inbox: view_inbox) vanish from ⌘K while showing in the sidebar.
  const permissions = useAuthStore((s) => s.auth.user?.permissions)
  const {
    open,
    setOpen,
    mode,
    query,
    results,
    isLoading,
    error,
    recentSearches,
    search,
    clearRecentSearches,
    addRecentSearch,
  } = useSearch()

  const runCommand = React.useCallback(
    (command: () => unknown) => {
      setOpen(false)
      command()
    },
    [setOpen],
  )

  const filteredNavGroups = React.useMemo(
    () => sidebarData.navGroups
      .map((g) => ({ ...g, items: filterNavItems(g.items, features, permissions ?? []) }))
      .filter((g) => g.items.length > 0),
    [features, permissions],
  )

  const handleSelect = (
    type: 'order' | 'product' | 'customer',
    id: string,
    label: string,
  ) => {
    addRecentSearch(label)
    runCommand(() => {
      const paths: Record<string, string> = {
        order: `/op/orders/${id}`,
        product: `/op/products/${id}`,
        customer: `/op/customers/${id}`,
      }
      navigate({ to: paths[type] })
    })
  }

  // Every entitled page as a flat searchable command. Typing "order"
  // must find All Orders / Returns / … in BOTH modes — previously nav
  // commands only existed with an empty query in command mode, so a
  // typed query searched the API alone and often returned one result
  // in a huge blank dialog (audit 2026-12-26).
  // Cross-workspace: every panel's pages are in the palette from any
  // workspace (sidebarData carries op/hr/inbox/mon). Same-title pages
  // in different workspaces (Dashboard ×3, Help Center ×2) get a
  // workspace suffix so duplicates read as distinct destinations,
  // never identical rows. Synonyms make "billing"/"plan" find
  // Billing & Plan even though the URL says subscription.
  const panelLabel = (url: string) =>
    url.startsWith('/hr/')
      ? 'HR'
      : url.startsWith('/mon/')
        ? 'Admin'
        : url.startsWith('/inbox')
          ? 'Inbox'
          : 'Operations'
  const synonyms = (url: string) =>
    url === '/inbox/performance'
      ? ' staff performance report response time average fastest slowest reply analytics'
      : url === '/inbox'
      ? ' unified messenger instagram whatsapp tiktok chat messages conversations'
      : url === '/mon/subscription'
        ? ' billing plan subscription invoice payment plan upgrade'
        : url === '/op/channels/website'
          ? ' ecomate website logo branding homepage menu domain seo template pixel tracking checkout delivery contact social settings'
          : url.includes('/settings')
          ? ' settings config setup preferences'
          : url.startsWith('/hr/')
            ? ' hr employee staff people'
            : ''
  const navEntries = React.useMemo(() => {
    const raw = filteredNavGroups.flatMap((group) =>
      group.items.flatMap((navItem) =>
        navItem.url
          ? [{ group: group.title || 'Go to', title: navItem.title, url: navItem.url, keywords: `${navItem.title} ${navItem.url.replace(/[/-]/g, ' ')}${synonyms(navItem.url)}` }]
          : (navItem.items ?? []).filter((sub) => sub.url).map((sub) => ({
              group: group.title || 'Go to',
              title: `${navItem.title} › ${sub.title}`,
              url: sub.url as string,
              keywords: `${navItem.title} ${sub.title} ${(sub.url ?? '').replace(/[/-]/g, ' ')}${synonyms(sub.url ?? '')}`,
            })),
      ),
    )
    const titleCounts = new Map<string, number>()
    for (const e of raw) titleCounts.set(e.title, (titleCounts.get(e.title) ?? 0) + 1)
    return raw.map((e) =>
      (titleCounts.get(e.title) ?? 0) > 1
        ? { ...e, title: `${e.title} · ${panelLabel(e.url)}` }
        : e,
    )
  }, [filteredNavGroups])
  const dedupedNavEntries = React.useMemo(() => {
    const seen = new Set<string>()
    return navEntries.filter((e) => {
      const key = `${e.url}|${e.title}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }, [navEntries])
  const queryTokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const matchingNav = queryTokens.length
    ? dedupedNavEntries.filter((entry) =>
        queryTokens.every((token) => entry.keywords.toLowerCase().includes(token)),
      )
    : dedupedNavEntries
  const navByGroup = React.useMemo(() => {
    const groups = new Map<string, typeof matchingNav>()
    for (const entry of matchingNav) {
      groups.set(entry.group, [...(groups.get(entry.group) ?? []), entry])
    }
    return [...groups.entries()]
  }, [matchingNav])
  const themeCommands = [
    { label: 'Light theme', value: 'light' as const, icon: Sun },
    { label: 'Dark theme', value: 'dark' as const, icon: Moon },
    { label: 'System theme', value: 'system' as const, icon: Laptop },
  ].filter(
    (cmd) =>
      !queryTokens.length ||
      queryTokens.every((token) => cmd.label.toLowerCase().includes(token)),
  )

  // Dedupe entity rows by id — the API can return the same record
  // twice (e.g. order matched by id and by phone).
  const dedupeById = <T extends { id: string }>(items: T[]) => {
    const seen = new Set<string>()
    return items.filter((item) => {
      if (seen.has(item.id)) return false
      seen.add(item.id)
      return true
    })
  }
  const apiResults = {
    orders: dedupeById(results.orders),
    products: dedupeById(results.products),
    customers: dedupeById(results.customers),
  }
  const hasApiResults =
    apiResults.orders.length > 0 ||
    apiResults.products.length > 0 ||
    apiResults.customers.length > 0

  const canGlobalSearch =
    features.includes('*') || features.includes('admin_global_search')
  const showApiSection =
    canGlobalSearch && query.length >= 2 && !isLoading && !error

  // Create actions deep-link with ?new=1: the list page auto-opens
  // its create dialog and consumes the param (useNewParam). Order
  // create is a full page, so it navigates straight there.
  const actions = [
    { label: 'New order', feature: 'admin_orders', to: '/op/orders/create', search: undefined },
    { label: 'New product', feature: 'admin_products', to: '/op/products', search: { new: 1 } },
    { label: 'New coupon', feature: 'admin_coupons', to: '/op/coupons', search: { new: 1 } },
    { label: 'New task', feature: 'admin_tasks', to: '/op/tasks', search: { new: 1 } },
    { label: 'Import customers', feature: 'admin_customers', to: '/op/customers', search: { import: 1 } },
  ].filter(
    (action) =>
      (features.includes('*') || features.includes(action.feature)) &&
      (!queryTokens.length ||
        queryTokens.every((t) =>
          `${action.label} create add`.toLowerCase().includes(t),
        )),
  )

  return (
    <CommandDialog modal shouldFilter={false} open={open} onOpenChange={setOpen} className='max-w-xl'>
      <CommandInput
        placeholder={
          mode === 'search' && canGlobalSearch
            ? 'Search orders, products, customers…'
            : 'Type a command or search...'
        }
        value={query}
        onValueChange={search}
      />
      <CommandList>
        <ScrollArea type='hover' className='max-h-80 pe-1'>
          {/* Loading state */}
          {isLoading && (
            <div className='flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground'>
              <EcoMateLoader size='sm' />
              Searching...
            </div>
          )}

          {/* Error state */}
          {error && (
            <div className='flex items-center justify-center gap-2 py-8 text-sm text-red-500'>
              <AlertCircle className='h-4 w-4' />
              {error}
              <button
                className='underline hover:no-underline ms-2'
                onClick={() => search(query)}
              >
                <RotateCcw className='h-3 w-3 inline me-1' />
                Retry
              </button>
            </div>
          )}

          {/* No results */}
          {canGlobalSearch && !isLoading && !error && query.length >= 2 && !hasApiResults && matchingNav.length === 0 && themeCommands.length === 0 && actions.length === 0 && (
            <div className='flex flex-col items-center gap-2 py-8 text-sm text-muted-foreground'>
              <SearchX className='h-8 w-8' />
              <span>
                No results found for &ldquo;{query}&rdquo;
              </span>
            </div>
          )}

          {/* API Results */}
          {showApiSection && hasApiResults && (
            <>
              {apiResults.orders.length > 0 && (
                <CommandGroup heading='Orders'>
                  {apiResults.orders.map((order) => (
                    <CommandItem
                      key={`order-${order.id}`}
                      value={`order-${order.displayId}`}
                      onSelect={() =>
                        handleSelect(
                          'order',
                          order.id,
                          `#${order.displayId}`,
                        )
                      }
                    >
                      <div className='flex w-full items-center justify-between gap-2'>
                        <div className='flex items-center gap-2 min-w-0'>
                          <ArrowRight className='size-3 shrink-0 text-muted-foreground/80' />
                          <span className='font-medium'>
                            #{order.displayId}
                          </span>
                          {order.customerName && (
                            <span className='text-muted-foreground truncate'>
                              {order.customerName}
                            </span>
                          )}
                        </div>
                        <div className='flex items-center gap-2 shrink-0'>
                          {order.total != null && (
                            <span className='text-xs tabular-nums'>
                              {formatCurrency(order.total)}
                            </span>
                          )}
                          {order.status && (
                            <span className='text-[10px] px-1.5 py-0.5 rounded-full bg-muted'>
                              {humanizeEnum(order.status)}
                            </span>
                          )}
                        </div>
                      </div>
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}

              {apiResults.products.length > 0 && (
                <CommandGroup heading='Products'>
                  {apiResults.products.map((product) => (
                    <CommandItem
                      key={`product-${product.id}`}
                      value={`product-${product.name}`}
                      onSelect={() =>
                        handleSelect(
                          'product',
                          product.id,
                          product.name || '',
                        )
                      }
                    >
                      <div className='flex w-full items-center justify-between gap-2'>
                        <div className='flex items-center gap-2 min-w-0'>
                          <ArrowRight className='size-3 shrink-0 text-muted-foreground/80' />
                          <span className='truncate'>{product.name}</span>
                        </div>
                        <div className='flex items-center gap-2 shrink-0'>
                          {product.sku && (
                            <span className='text-[10px] text-muted-foreground'>
                              {product.sku}
                            </span>
                          )}
                          {product.price != null && (
                            <span className='text-xs tabular-nums'>
                              {formatCurrency(product.price)}
                            </span>
                          )}
                        </div>
                      </div>
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}

              {apiResults.customers.length > 0 && (
                <CommandGroup heading='Customers'>
                  {apiResults.customers.map((customer) => (
                    <CommandItem
                      key={`customer-${customer.id}`}
                      value={`customer-${customer.name}`}
                      onSelect={() =>
                        handleSelect(
                          'customer',
                          customer.id,
                          customer.name || '',
                        )
                      }
                    >
                      <div className='flex w-full items-center gap-2'>
                        <ArrowRight className='size-3 shrink-0 text-muted-foreground/80' />
                        <span>{customer.name}</span>
                        <span className='text-xs text-muted-foreground'>
                          {customer.phone}
                        </span>
                        {customer.email && (
                          <span className='text-xs text-muted-foreground hidden sm:inline'>
                            {customer.email}
                          </span>
                        )}
                      </div>
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}

              <CommandSeparator />
            </>
          )}

          {/* Recent Searches (only when input is empty) */}
          {query.length === 0 && recentSearches.length > 0 && (
            <CommandGroup heading='Recent Searches'>
              {recentSearches.map((s, i) => (
                <CommandItem
                  key={`recent-${i}`}
                  value={`recent-${s}`}
                  onSelect={() => search(s)}
                >
                  <Clock className='size-3 text-muted-foreground/80' />
                  <span>{s}</span>
                </CommandItem>
              ))}
              <CommandItem onSelect={clearRecentSearches}>
                <span className='text-xs text-muted-foreground'>
                  Clear recent searches
                </span>
              </CommandItem>
            </CommandGroup>
          )}

          {/* Navigation commands + theme: grouped, filtered by the
              typed query in both modes, shown with an empty query too
              so the palette is never a blank dialog. */}
          {!isLoading && !error && (navByGroup.length > 0 || themeCommands.length > 0 || actions.length > 0) && (
            <>
              {actions.length > 0 && (
                <CommandGroup heading='Actions'>
                  {actions.map((action) => (
                    <CommandItem
                      key={action.label}
                      value={action.label}
                      onSelect={() =>
                        runCommand(() =>
                          navigate({
                            to: action.to as never,
                            search: action.search as never,
                          }),
                        )
                      }
                    >
                      <ArrowRight className='size-3 shrink-0 text-muted-foreground/80' />
                      <span className='truncate'>{action.label}</span>
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}
              {navByGroup.map(([groupTitle, entries]) => (
                <CommandGroup key={groupTitle} heading={groupTitle}>
                  {entries.map((entry) => (
                    <CommandItem
                      key={`nav-${entry.url}-${entry.title}`}
                      value={entry.title}
                      onSelect={() => runCommand(() => navigate({ to: entry.url }))}
                    >
                      <ArrowRight className='size-3 shrink-0 text-muted-foreground/80' />
                      <span className='truncate'>{entry.title}</span>
                    </CommandItem>
                  ))}
                </CommandGroup>
              ))}
              {themeCommands.length > 0 && (
                <CommandGroup heading='Theme'>
                  {themeCommands.map(({ label, value, icon: Icon }) => (
                    <CommandItem
                      key={value}
                      value={label}
                      onSelect={() => runCommand(() => setTheme(value))}
                    >
                      <Icon className='size-3' /> <span>{label}</span>
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}
            </>
          )}
        </ScrollArea>
      </CommandList>
    </CommandDialog>
  )
}
