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
  SidebarGroupLabel,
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
  const { state, isMobile } = useSidebar()
  const href = useLocation({ select: (location) => location.href })

  // Smart accordion: one collapsible group open at a time per NavGroup.
  // The group holding the current route is always open — on first load and
  // on every navigation (the effect below re-opens it). Opening another
  // group closes the previous one; the open group can still be closed
  // manually and stays closed until the next navigation. The effect reads
  // items through a ref so a parent re-render never yanks manual state.
  const itemsRef = useRef(items)
  itemsRef.current = items
  const [openKey, setOpenKey] = useState<string | null>(() => activeCollapsibleKey(items, href))
  useEffect(() => {
    const key = activeCollapsibleKey(itemsRef.current, href)
    if (key) setOpenKey(key)
  }, [href])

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
        open={openKey === item.title}
        onOpenChange={(next) => setOpenKey(next ? item.title : null)}
      />
    )
  }

  // Group the flat items by their presentational section, rendering a
  // non-clickable label between groups. Order is preserved; nothing is dropped.
  const renderBlocks = () => {
    const blocks: ReactNode[] = []
    let currentSection: string | null = null
    let currentItems: NavItem[] = []
    let n = 0

    const flush = () => {
      if (currentItems.length > 0) {
        blocks.push(
          <SidebarMenu key={`m-${n++}`} className="space-y-0.5 px-1.5">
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
        currentSection = s
        if (s) {
          blocks.push(
            <SidebarGroupLabel
              key={`l-${n++}`}
              className={cn(
                'px-2.5 text-[10px] font-semibold tracking-wider text-ink-muted/80 uppercase select-none transition-colors',
                n > 1 ? 'pt-3 pb-1' : 'pt-1 pb-1'
              )}
            >
              {s}
            </SidebarGroupLabel>
          )
        }
      }
      currentItems.push(item)
    })
    flush()
    return blocks
  }

  return (
    <SidebarGroup className="py-1">
      {title && (
        <SidebarGroupLabel className="px-2.5 pt-1.5 pb-1 text-[10px] font-semibold tracking-wider text-ink-muted/80 uppercase select-none">
          {title}
        </SidebarGroupLabel>
      )}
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
  const isExternal =
    !item.url!.startsWith('/op/') &&
    !item.url!.startsWith('/mon/') &&
    !item.url!.startsWith('/hr/')
  const isActive = isExternal ? false : checkIsActive(href, item)

  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        asChild
        isActive={isActive}
        tooltip={item.title}
        className="nav-item min-h-[30px] h-auto py-1 px-2 text-[12.5px] font-medium rounded-md gap-2"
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
            to={item.url}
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
  const itemRef = useRef<HTMLLIElement>(null)
  const contentId = useId()
  // Reveal the sub-items after expanding. The old code called
  // scrollIntoView({block:'nearest'}) on the trigger <li> in the same
  // commit that opened the group: the trigger was already visible and the
  // CollapsibleContent height animation (180ms, overflow hidden) had not
  // run yet, so 'nearest' scrolled nothing and the sub-items landed below
  // the fold. Wait for the animation, then scroll ONLY the sidebar's own
  // scroll container (never the page) by the exact delta that brings the
  // expanded group's bottom into view.
  useEffect(() => {
    if (!open) return
    const timer = setTimeout(() => {
      const item = itemRef.current
      const scroller = item?.closest<HTMLElement>("[data-slot='sidebar-content']")
      if (!item || !scroller) return
      const delta = sidebarRevealDelta(
        scroller.getBoundingClientRect(),
        item.getBoundingClientRect(),
      )
      if (delta !== 0) scroller.scrollBy({ top: delta, behavior: 'smooth' })
    }, 200)
    return () => clearTimeout(timer)
  }, [open])

  return (
    <Collapsible
      asChild
      open={open}
      onOpenChange={onOpenChange}
      className="group/collapsible"
    >
      <SidebarMenuItem ref={itemRef as never}>
        <CollapsibleTrigger asChild>
          <SidebarMenuButton
            tooltip={item.title}
            isActive={isActive}
            aria-expanded={open}
            aria-controls={contentId}
            className="nav-item min-h-[30px] h-auto py-1 px-2 text-[12.5px] font-medium rounded-md gap-2"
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
          <SidebarMenuSub className="border-l border-border/60 ml-3.5 pl-2 space-y-0.5 my-0.5">
            {item.items.map((subItem) => {
              const isSubActive = checkIsActive(href, subItem)
              return (
                <SidebarMenuSubItem key={subItem.title}>
                  <SidebarMenuSubButton
                    asChild
                    isActive={isSubActive}
                    className="nav-sub-item min-h-[26px] h-auto py-1 px-2 text-[12px] font-medium rounded-md gap-2"
                  >
                    <Link to={subItem.url} aria-current={isSubActive ? 'page' : undefined} onClick={() => setOpenMobile(false)} className="flex w-full items-center gap-2">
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
    <SidebarMenuItem>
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
          className="rounded-[6px] border border-border/80 shadow-xl bg-popover/95 backdrop-blur-md min-w-[210px] p-1 animate-in fade-in zoom-in-95 duration-100"
        >
          <DropdownMenuLabel className="px-2.5 py-1.5 text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
            {item.title} {item.badge ? `(${item.badge})` : ''}
          </DropdownMenuLabel>
          <DropdownMenuSeparator className="bg-border/60 my-1" />
          <div className="space-y-0.5">
            {item.items.map((sub) => {
              const isSubActive = checkIsActive(href, sub)
              return (
                <DropdownMenuItem key={`${sub.title}-${sub.url}`} asChild className="focus:bg-surface-raised rounded-md">
                  <Link
                    to={sub.url}
                    className={cn(
                      'flex items-center gap-2 px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors',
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
  const belowFold = item.bottom - scroller.bottom
  if (belowFold <= 0) return 0
  return Math.min(belowFold, Math.max(0, item.top - scroller.top))
}

/** Title of the collapsible group holding the current route, if any. */
function activeCollapsibleKey(items: NavItem[], href: string): string | null {
  return items.find((item) => item.items && checkIsActive(href, item, true))?.title ?? null
}

function checkIsActive(href: string, item: NavItem, mainNav = false) {
  return (
    href === item.url || // /endpoint?search=param
    href.split('?')[0] === item.url || // endpoint
    // Child match is query-insensitive too, so a filtered list such as
    // /op/orders?status=pending still keeps its group open and highlighted.
    !!item?.items?.filter((i) => i.url === href.split('?')[0]).length || // if child nav is active
    (mainNav &&
      href.split('/')[1] !== '' &&
      href.split('/')[1] === item?.url?.split('/')[1])
  )
}
