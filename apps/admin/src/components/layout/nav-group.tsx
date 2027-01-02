import { type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { Link, useLocation } from '@tanstack/react-router'
import { Minus, Plus } from 'lucide-react'
import { cn } from '@/lib/utils'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import {
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  useSidebar,
} from '@/components/ui/sidebar'
import { Badge } from '../ui/badge'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu'
import {
  type NavCollapsible,
  type NavItem,
  type NavLink,
  type NavGroup as NavGroupProps,
} from './types'

export function NavGroup({ title, items }: NavGroupProps) {
  const { state, isMobile, openMobile } = useSidebar()
  const href = useLocation({ select: (location) => location.href })

  // Accordion that never hides the current page (tenant-admin-redesign
  // spec §4: "opening one group must not hide the page the user is on").
  // Two bits of state replace the single openKey of the old accordion:
  //  - openKey: the group the user opened by hand. The accordion applies
  //    among MANUAL opens only (opening C closes a hand-opened B) and
  //    never closes the group holding the current route.
  //  - activeClosed: set when the user manually closes the group holding
  //    the current route — it stays closed (manual close is kept) until
  //    the next navigation.
  // Openness of the active group is DERIVED (activeKey below), so it opens
  // on first load, re-opens on every navigation, and any hand-opened group
  // collapses on navigation — the accordion across navigation still holds.
  const activeKey = activeCollapsibleKey(items, href)
  const [openKey, setOpenKey] = useState<string | null>(null)
  const [activeClosed, setActiveClosed] = useState(false)
  useEffect(() => {
    // Navigation resets manual state: the active group auto-opens again.
    setOpenKey(null)
    setActiveClosed(false)
  }, [href])

  const isOpen = (item: NavCollapsible) =>
    openKey === item.title ||
    (item.title === activeKey && !activeClosed)

  const onItemOpenChange = (item: NavCollapsible, next: boolean) => {
    if (next) {
      // Re-opening the active group clears its manual close; opening any
      // other group must NOT resurrect a deliberately closed active group.
      if (item.title === activeKey) setActiveClosed(false)
      setOpenKey(item.title)
      return
    }
    // Manual close: clear the hand-open flag when it was this item, and
    // remember the close when it is the active group (the derived open
    // would otherwise re-open it instantly).
    setOpenKey((current) => (current === item.title ? null : current))
    if (item.title === activeKey) setActiveClosed(true)
  }

  const renderItem = (item: NavItem, key: string) => {
    if (!item.items) return <SidebarMenuLink key={key} item={item} href={href} />
    if (state === 'collapsed' && !isMobile) {
      return <SidebarMenuCollapsedDropdown key={key} item={item} href={href} />
    }
    return (
      <SidebarMenuCollapsible
        key={key}
        item={item}
        href={href}
        open={isOpen(item)}
        onOpenChange={(next) => onItemOpenChange(item, next)}
      />
    )
  }

  // Group the flat items by their presentational section. Groups are
  // separated by a clean divider only — no visual group-name label
  // (Boss, 2026-12-06: the names were noisy and ate sidebar space).
  // The section name survives as the menu's aria-label for screen
  // readers. Order is preserved; nothing is dropped.
  const renderBlocks = () => {
    const blocks: ReactNode[] = []
    let currentSection: string | null = null
    let currentItems: NavItem[] = []
    let n = 0

    const flush = () => {
      if (currentItems.length > 0) {
        blocks.push(
          <SidebarMenu
            key={`m-${n++}`}
            className="gap-0.5 px-1"
            aria-label={currentSection ?? undefined}
          >
            {currentItems.map((item) => renderItem(item, `${item.title}`))}
          </SidebarMenu>
        )
        currentItems = []
      }
    }

    items.forEach((item) => {
      const s = item.section ?? null
      if (s !== currentSection) {
        flush()
        // Every block after the first content block gets a hairline
        // divider — including the first section that follows the
        // section-less Dashboard item. No divider at the very top.
        const hasPreceding = blocks.length > 0
        currentSection = s
        if (hasPreceding) {
          blocks.push(
            <div
              key={`d-${n++}`}
              data-sidebar-group-divider
              aria-hidden
              className="mx-2 my-1 border-t border-border/70"
            />
          )
        }
      }
      currentItems.push(item)
    })
    flush()
    return blocks
  }

  // Reveal-on-load and on every open: after the 180ms expand animation,
  // scroll ONLY the sidebar's own scroll container by the exact delta that
  // brings the relevant block into view — the group the user just opened,
  // else the block/page holding the current route. This is what makes the
  // active item visible on load instead of sitting below the fold (spec
  // §4) and keeps hand-opened lower groups reachable. Hidden targets
  // (icon-collapsed rail) measure 0×0, which sidebarRevealDelta treats as
  // "already visible", so no scroll happens there.
  const navRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (isMobile ? !openMobile : state !== 'expanded') return
    const timer = setTimeout(() => {
      const root = navRef.current
      if (!root) return
      const scroller = root.closest<HTMLElement>("[data-slot='sidebar-content']")
      if (!scroller) return
      const key = openKey ?? activeKey
      // No manual open: reveal the active item itself, not just its
      // group block (the item can sit below/above the fold inside an
      // already-open group).
      let target: HTMLElement | null = openKey
        ? null
        : root.querySelector<HTMLElement>('[aria-current="page"]')
      if (!target && key) {
        target =
          Array.from(root.querySelectorAll<HTMLElement>('li[data-nav-key]')).find(
            (li) => li.dataset.navKey === key,
          ) ?? null
      }
      if (!target) target = root.querySelector<HTMLElement>('[aria-current="page"]')
      if (!target) return
      const delta = sidebarRevealDelta(
        scroller.getBoundingClientRect(),
        target.getBoundingClientRect(),
      )
      if (delta !== 0) scroller.scrollBy({ top: delta, behavior: 'smooth' })
    }, 200)
    return () => clearTimeout(timer)
  }, [href, openKey, activeKey, activeClosed, state, isMobile, openMobile])

  return (
    // No visual group-name label — the title is accessibility-only.
    <SidebarGroup className="px-1 py-0.5" ref={navRef} aria-label={title || undefined}>
      {renderBlocks()}
    </SidebarGroup>
  )
}

/**
 * Submenu expand/collapse indicator: plus when closed, minus when open.
 * No arrows or chevrons anywhere in the sidebar (Boss rule). Decorative —
 * the trigger itself carries aria-expanded.
 */
function ExpandToggle({ open }: { open: boolean }) {
  const Icon = open ? Minus : Plus
  return (
    <Icon
      className="ms-auto size-3.5 shrink-0 text-ink-muted/70"
      aria-hidden
      data-expand-toggle={open ? 'minus' : 'plus'}
    />
  )
}

function NavBadge({ children }: { children: ReactNode }) {
  return (
    <Badge className="rounded-full px-1.5 py-0.5 text-[9px] font-bold leading-none bg-primary/15 text-primary dark:text-primary-ink border border-primary/20 shadow-2xs">
      {children}
    </Badge>
  )
}

function SidebarMenuLink({ item, href }: { item: NavLink; href: string }) {
  const { setOpenMobile } = useSidebar()
  // Internal routes are app-relative paths for ANY panel (/op, /mon, /hr,
  // /inbox, …) and must go through the router <Link> so the /admin
  // basepath is applied. Only absolute URLs (e.g. the POS Terminal origin)
  // are external. A prefix whitelist here silently turned every Unified
  // Inbox sidebar link into a raw anchor to /inbox/... — a 404 outside
  // the admin basepath.
  const isExternal = !item.url!.startsWith('/') || item.url!.startsWith('//')
  const isActive = isExternal ? false : checkIsActive(href, item)

  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        asChild
        isActive={isActive}
        tooltip={item.title}
        className="nav-item min-h-[30px] h-auto py-0.5 px-2 text-[12.5px] font-medium rounded-md gap-2"
      >
        {isExternal ? (
          <a
            href={item.url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => setOpenMobile(false)}
            className="flex w-full items-center gap-2"
          >
            {item.icon && (
              <span className="nav-chip" aria-hidden>
                <item.icon className="size-3.5" />
              </span>
            )}
            <span className="min-w-0 flex-1 whitespace-normal break-words font-medium leading-tight" title={item.title}>
              {item.title}
            </span>
            {item.badge && <NavBadge>{item.badge}</NavBadge>}
          </a>
        ) : (
          <Link
            {...linkProps(item.url)}
            aria-current={isActive ? 'page' : undefined}
            onClick={() => setOpenMobile(false)}
            className="flex w-full items-center gap-2"
          >
            {item.icon && (
              <span className="nav-chip" aria-hidden>
                <item.icon className="size-3.5" />
              </span>
            )}
            <span className="min-w-0 flex-1 whitespace-normal break-words font-medium leading-tight" title={item.title}>
              {item.title}
            </span>
            {item.badge && <NavBadge>{item.badge}</NavBadge>}
          </Link>
        )}
      </SidebarMenuButton>
    </SidebarMenuItem>
  )
}

function SidebarMenuCollapsible({
  item,
  href,
  open,
  onOpenChange,
}: {
  item: NavCollapsible
  href: string
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { setOpenMobile } = useSidebar()
  const isActive = checkIsActive(href, item)
  const contentId = useId()

  return (
    <Collapsible
      asChild
      open={open}
      onOpenChange={onOpenChange}
      className="group/collapsible"
    >
      {/* data-nav-key identifies the group's row for NavGroup's
          reveal-on-open/load scroll (the effect lives in NavGroup, which
          owns the scroll container context). */}
      <SidebarMenuItem data-nav-key={item.title}>
        <CollapsibleTrigger asChild>
          <SidebarMenuButton
            tooltip={item.title}
            isActive={isActive}
            aria-expanded={open}
            aria-controls={contentId}
            className="nav-item min-h-[30px] h-auto py-0.5 px-2 text-[12.5px] font-medium rounded-md gap-2"
          >
            {item.icon && (
              <span className="nav-chip" aria-hidden>
                <item.icon className="size-3.5" />
              </span>
            )}
            <span className="min-w-0 flex-1 whitespace-normal break-words font-medium leading-tight" title={item.title}>
              {item.title}
            </span>
            {item.badge && <NavBadge>{item.badge}</NavBadge>}
            <ExpandToggle open={open} />
          </SidebarMenuButton>
        </CollapsibleTrigger>
        <CollapsibleContent id={contentId} className="CollapsibleContent">
          <SidebarMenuSub className="border-l border-border/60 ml-3 mr-0 pl-1.5 pr-0 py-0 gap-0.5 my-0.5">
            {item.items.map((subItem) => {
              const isSubActive =
                subItem.url === activeSubUrl(href, item.items)
              return (
                <SidebarMenuSubItem key={subItem.title}>
                  <SidebarMenuSubButton
                    asChild
                    isActive={isSubActive}
                    className="nav-sub-item min-h-[26px] h-auto py-0.5 px-1.5 text-[12px] font-medium rounded-md gap-2"
                  >
                    <Link {...linkProps(subItem.url)} aria-current={isSubActive ? 'page' : undefined} onClick={() => setOpenMobile(false)} className="flex w-full items-center gap-2">
                      {subItem.icon && (
                        <span className="nav-chip" aria-hidden>
                          <subItem.icon className="size-3" />
                        </span>
                      )}
                      <span className="min-w-0 flex-1 whitespace-normal break-words font-medium leading-tight" title={subItem.title}>
                        {subItem.title}
                      </span>
                      {subItem.badge && <NavBadge>{subItem.badge}</NavBadge>}
                    </Link>
                  </SidebarMenuSubButton>
                </SidebarMenuSubItem>
              )
            })}
          </SidebarMenuSub>
        </CollapsibleContent>
      </SidebarMenuItem>
    </Collapsible>
  )
}

function SidebarMenuCollapsedDropdown({
  item,
  href,
}: {
  item: NavCollapsible
  href: string
}) {
  const isActive = checkIsActive(href, item)

  return (
    <SidebarMenuItem data-nav-key={item.title}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <SidebarMenuButton
            tooltip={item.title}
            isActive={isActive}
            aria-haspopup="menu"
            className="nav-item group h-[30px] px-2 text-[12.5px] font-medium rounded-md gap-2"
          >
            {item.icon && (
              <span className="nav-chip" aria-hidden>
                <item.icon className="size-3.5" />
              </span>
            )}
            <span className="min-w-0 flex-1 whitespace-normal break-words font-medium leading-tight" title={item.title}>
              {item.title}
            </span>
            {item.badge && <NavBadge>{item.badge}</NavBadge>}
            <Plus className="ms-auto size-3.5 shrink-0 text-ink-muted/70 group-data-[state=open]:hidden" aria-hidden />
            <Minus className="ms-auto hidden size-3.5 shrink-0 text-ink-muted/70 group-data-[state=open]:block" aria-hidden />
          </SidebarMenuButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          side="right"
          align="start"
          sideOffset={6}
          className="rounded-lg border border-border/80 shadow-xl bg-popover/95 backdrop-blur-md min-w-[210px] p-0.5 animate-in fade-in zoom-in-95 duration-100"
        >
          <DropdownMenuLabel className="px-2 py-1 text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
            {item.title} {item.badge ? `(${item.badge})` : ''}
          </DropdownMenuLabel>
          <DropdownMenuSeparator className="bg-border/60 my-0.5" />
          <div className="space-y-0.5">
            {item.items.map((sub) => {
              const isSubActive = checkIsActive(href, sub)
              return (
                <DropdownMenuItem key={`${sub.title}-${sub.url}`} asChild className="focus:bg-surface-raised rounded-md">
                  <Link
                    {...linkProps(sub.url)}
                    className={cn(
                      'flex items-center gap-2 px-2 py-1 text-xs font-medium rounded-md transition-colors',
                      isSubActive ? 'bg-primary-soft text-primary-ink font-semibold' : 'text-muted-foreground hover:text-foreground hover:bg-surface-raised'
                    )}
                  >
                    {sub.icon && (
                      <span className="nav-chip" aria-hidden>
                        <sub.icon className="size-3" />
                      </span>
                    )}
                    <span className="min-w-0 flex-1 whitespace-normal break-words" title={sub.title}>{sub.title}</span>
                    {sub.badge && (
                      <span className="ms-auto text-[10px] bg-primary/10 text-primary px-1.5 py-0.5 rounded-full font-semibold">
                        {sub.badge}
                      </span>
                    )}
                  </Link>
                </DropdownMenuItem>
              )
            })}
          </div>
        </DropdownMenuContent>
      </DropdownMenu>
    </SidebarMenuItem>
  )
}

/**
 * How far the sidebar scroll container must scroll so an expanded group
 * (trigger + sub-items) is fully visible: 0 when it already fits, the
 * overflow amount when its bottom is below the fold, capped so the
 * trigger itself never scrolls above the container top (a group taller
 * than the container aligns its trigger to the top instead).
 */
export function sidebarRevealDelta(
  scroller: { top: number; bottom: number },
  item: { top: number; bottom: number },
): number {
  // Above the fold (scroll hid the active item / Dashboard): scroll up
  // so its top is visible.
  if (item.top < scroller.top) return item.top - scroller.top
  const belowFold = item.bottom - scroller.bottom
  if (belowFold <= 0) return 0
  return Math.min(belowFold, Math.max(0, item.top - scroller.top))
}

/** Title of the collapsible group holding the current route, if any. */
function activeCollapsibleKey(items: NavItem[], href: string): string | null {
  return items.find((item) => item.items && checkIsActive(href, item))?.title ?? null
}

/** Pathname without query, for active matching. */
function pathnameOf(href: string) {
  return href.split('?')[0]
}

/** Exact match, or a detail/child route under the item at a segment
 * boundary (/op/orders/123 activates /op/orders, never /op/orders-x). */
function urlMatchesPath(url: unknown, pathname: string): url is string {
  if (typeof url !== 'string' || !url.startsWith('/')) return false
  const path = url.split('?')[0]
  return pathname === path || pathname.startsWith(`${path}/`)
}

/** Split a nav url with query (?folder=products, ?tab=queue) into
 * router Link props — TanStack `to` is a pathname, search is separate. */
function linkProps(url: string | undefined) {
  const [to, query] = (url ?? '/').split('?')
  if (!query) return { to }
  return { to, search: Object.fromEntries(new URLSearchParams(query)) }
}

/** Query nav urls are active only when the href carries that query. */
function urlMatchesHref(url: unknown, href: string): boolean {
  if (typeof url !== 'string' || !url.startsWith('/')) return false
  const [path, query] = url.split('?')
  if (!urlMatchesPath(url, pathnameOf(href))) return false
  if (!query) return true
  const hrefParams = new URLSearchParams(href.split('?')[1] ?? '')
  return [...new URLSearchParams(query)].every(([k, v]) => hrefParams.get(k) === v && pathnameOf(href) === path)
}

/** The one sub-item that owns the current route: longest matching URL. */
function activeSubUrl(
  href: string,
  items: { url: unknown }[],
): string | null {
  let best: string | null = null
  for (const item of items) {
    if (urlMatchesHref(item.url, href) && (!best || (item.url as string).length > best.length)) {
      best = item.url as string
    }
  }
  return best
}

function checkIsActive(href: string, item: NavItem) {
  if (urlMatchesHref(item.url, href)) return true
  return !!item.items?.some((i) => urlMatchesHref(i.url, href))
}
