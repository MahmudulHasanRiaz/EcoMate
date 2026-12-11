// Tenant-configurable storefront footer — admin builder types/helpers.
// Mirrors the backend contract in
// apps/backend/src/system-settings/footer-config.ts (single source of
// truth is menu_config.footer, version 1).

export type FooterItemType = 'page' | 'category' | 'brand' | 'system' | 'custom'

export interface FooterItem {
  id: string
  type: FooterItemType
  refId?: string
  systemKey?: string
  label?: string
  url?: string
  visible: boolean
}

export interface FooterGroup {
  id: string
  title: string
  visible: boolean
  items: FooterItem[]
}

export interface FooterConfig {
  version: 1
  configured: boolean
  groups: FooterGroup[]
}

export const FOOTER_MAX_GROUPS = 6
export const FOOTER_MAX_ITEMS_PER_GROUP = 12

export const SYSTEM_FOOTER_LINKS: { key: string; label: string; url: string }[] = [
  { key: 'home', label: 'Home', url: '/' },
  { key: 'shop', label: 'Shop', url: '/products' },
  { key: 'support', label: 'Support Center', url: '/support' },
  { key: 'contact', label: 'Contact us', url: '/support' },
  { key: 'tracking', label: 'Order Tracking', url: '/orders' },
  { key: 'account', label: 'My Account', url: '/account' },
]

export function emptyFooterConfig(): FooterConfig {
  return { version: 1, configured: true, groups: [] }
}

export function genFooterId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

export function newFooterGroup(): FooterGroup {
  return { id: genFooterId('group'), title: '', visible: true, items: [] }
}

/** Identity used for dedupe: same entity/system/custom URL twice is one link. */
export function footerItemKey(item: FooterItem): string {
  if (item.type === 'system') return `system:${item.systemKey}`
  if (item.type === 'custom') return `custom:${item.url}`
  return `${item.type}:${item.refId}`
}

/** Add items to a group, skipping duplicates and respecting the item cap. */
export function addFooterItems(
  config: FooterConfig,
  groupId: string,
  items: FooterItem[],
): FooterConfig {
  const existing = new Set(
    config.groups.flatMap((g) => g.items.map(footerItemKey)),
  )
  const fresh = items.filter((i) => !existing.has(footerItemKey(i)))
  return {
    ...config,
    configured: true,
    groups: config.groups.map((g) =>
      g.id === groupId
        ? { ...g, items: [...g.items, ...fresh].slice(0, FOOTER_MAX_ITEMS_PER_GROUP) }
        : g,
    ),
  }
}

export function moveFooterItem(
  config: FooterConfig,
  itemId: string,
  targetGroupId: string,
): FooterConfig {
  let moved: FooterItem | undefined
  const without = config.groups.map((g) => ({
    ...g,
    items: g.items.filter((i) => {
      if (i.id === itemId) {
        moved = i
        return false
      }
      return true
    }),
  }))
  if (!moved) return config
  const target = without.find((g) => g.id === targetGroupId)
  if (!target || target.items.length >= FOOTER_MAX_ITEMS_PER_GROUP) return config
  return {
    ...config,
    configured: true,
    groups: without.map((g) =>
      g.id === targetGroupId ? { ...g, items: [...g.items, moved as FooterItem] } : g,
    ),
  }
}

export function reorder<T>(list: T[], index: number, direction: -1 | 1): T[] {
  const target = index + direction
  if (target < 0 || target >= list.length) return list
  const next = [...list]
  const [item] = next.splice(index, 1)
  next.splice(target, 0, item)
  return next
}
