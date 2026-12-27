import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { apiClient } from '@/lib/api-client'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import {
  AlertTriangle, ArrowDown, ArrowUp, Plus, RotateCcw, Search, Trash2, X,
} from 'lucide-react'
import {
  addFooterItems,
  emptyFooterConfig,
  FOOTER_MAX_GROUPS,
  FOOTER_MAX_ITEMS_PER_GROUP,
  genFooterId,
  moveFooterItem,
  newFooterGroup,
  reorder,
  SYSTEM_FOOTER_LINKS,
  type FooterConfig,
  type FooterGroup,
  type FooterItem,
  type FooterItemType,
} from './footer-config'

export interface FooterCategoryOption { id: string; name: string; slug: string }
interface PageOption { id: string; title: string; slug: string; type?: string; isActive: boolean }
interface BrandOption { id: string; name: string; slug: string; isActive: boolean }

type PickerType = FooterItemType

const PICKER_TABS: { type: PickerType; label: string }[] = [
  { type: 'page', label: 'Pages' },
  { type: 'category', label: 'Categories' },
  { type: 'brand', label: 'Brands' },
  { type: 'system', label: 'System' },
  { type: 'custom', label: 'Custom link' },
]

export function FooterBuilder({
  config,
  onChange,
  categories,
  brokenItemIds,
  onUseDefaults,
}: {
  config: FooterConfig
  onChange: (config: FooterConfig) => void
  categories: FooterCategoryOption[]
  brokenItemIds: string[]
  onUseDefaults: () => void
}) {
  const { data: pages = [] } = useQuery({
    queryKey: ['cms-pages'],
    queryFn: () =>
      apiClient.get<any>('/cms-pages').then((r) => {
        const d = r.data?.data || r.data || []
        return (Array.isArray(d) ? d : []) as PageOption[]
      }),
    staleTime: 60000,
  })
  const { data: brands = [] } = useQuery({
    queryKey: ['brands', 'footer-picker'],
    queryFn: () =>
      apiClient.get<any>('/brands').then((r) => {
        const d = r.data?.data || r.data || []
        return (Array.isArray(d) ? d : []) as BrandOption[]
      }),
    staleTime: 60000,
  })

  const broken = useMemo(() => {
    const set = new Set(brokenItemIds)
    // Local broken detection too: ref no longer in the loaded lists.
    const pageIds = new Set(pages.map((p) => p.id))
    const catIds = new Set(categories.map((c) => c.id))
    const brandIds = new Set(brands.map((b) => b.id))
    for (const group of config.groups) {
      for (const item of group.items) {
        if (!item.refId) continue
        if (item.type === 'page' && pages.length && !pageIds.has(item.refId)) set.add(item.id)
        if (item.type === 'category' && categories.length && !catIds.has(item.refId)) set.add(item.id)
        if (item.type === 'brand' && brands.length && !brandIds.has(item.refId)) set.add(item.id)
      }
    }
    return set
  }, [brokenItemIds, config, pages, categories, brands])

  const labelFor = (item: FooterItem): string => {
    if (item.label) return item.label
    if (item.type === 'page') return pages.find((p) => p.id === item.refId)?.title || 'Missing page'
    if (item.type === 'category') return categories.find((c) => c.id === item.refId)?.name || 'Missing category'
    if (item.type === 'brand') return brands.find((b) => b.id === item.refId)?.name || 'Missing brand'
    if (item.type === 'system') return SYSTEM_FOOTER_LINKS.find((l) => l.key === item.systemKey)?.label || 'System link'
    return item.label || 'Custom link'
  }

  const update = (next: FooterConfig) => onChange({ ...next, configured: true })
  const updateGroup = (group: FooterGroup) =>
    update({ ...config, groups: config.groups.map((g) => (g.id === group.id ? group : g)) })

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle className="text-lg">Footer Groups</CardTitle>
            <CardDescription>
              Choose how many groups appear, their names and order, and which
              pages, categories, brands or links each group contains.
              {!config.configured && ' Showing starter defaults — save to make them yours.'}
            </CardDescription>
          </div>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={onUseDefaults}>
              <RotateCcw className="h-4 w-4 mr-1" /> Use defaults
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => update(emptyFooterConfig())}
              disabled={config.groups.length === 0}
            >
              <X className="h-4 w-4 mr-1" /> Clear
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {broken.size > 0 && (
          <p className="flex items-center gap-2 text-sm text-amber-600 dark:text-amber-400">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            {broken.size} item{broken.size > 1 ? 's reference' : ' references'} a page,
            category or brand that no longer exists. Remove it before saving.
          </p>
        )}

        {config.groups.length === 0 ? (
          <p className="text-sm text-muted-foreground italic py-4 text-center border rounded-lg bg-muted/20">
            No footer groups. The EcoMate Website footer will show no link groups.
          </p>
        ) : (
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {config.groups.map((group, gi) => (
              <FooterGroupCard
                key={group.id}
                group={group}
                groups={config.groups}
                broken={broken}
                labelFor={labelFor}
                pages={pages}
                brands={brands}
                categories={categories}
                onChange={updateGroup}
                onDelete={() =>
                  update({ ...config, groups: config.groups.filter((g) => g.id !== group.id) })
                }
                onMoveGroup={(dir) =>
                  update({ ...config, groups: reorder(config.groups, gi, dir) })
                }
                canMoveUp={gi > 0}
                canMoveDown={gi < config.groups.length - 1}
                onAddItems={(items) => update(addFooterItems(config, group.id, items))}
                onMoveItem={(itemId, targetGroupId) =>
                  update(moveFooterItem(config, itemId, targetGroupId))
                }
              />
            ))}
          </div>
        )}

        <Button
          variant="outline"
          disabled={config.groups.length >= FOOTER_MAX_GROUPS}
          onClick={() => update({ ...config, groups: [...config.groups, newFooterGroup()] })}
        >
          <Plus className="h-4 w-4 mr-1" /> Add Group
          {config.groups.length >= FOOTER_MAX_GROUPS && ` (max ${FOOTER_MAX_GROUPS})`}
        </Button>

        <FooterPreview config={config} labelFor={labelFor} broken={broken} />
      </CardContent>
    </Card>
  )
}

function FooterPreview({
  config,
  labelFor,
  broken,
}: {
  config: FooterConfig
  labelFor: (item: FooterItem) => string
  broken: Set<string>
}) {
  const groups = config.groups
    .filter((g) => g.visible)
    .map((g) => ({
      ...g,
      items: g.items.filter((i) => i.visible && !broken.has(i.id)),
    }))
    .filter((g) => g.items.length > 0)
  return (
    <div className="border rounded-lg p-4 bg-muted/20">
      <Label className="text-sm font-medium mb-3 block">Preview</Label>
      {groups.length === 0 ? (
        <p className="text-sm text-muted-foreground italic">No link groups will show.</p>
      ) : (
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-6">
          {groups.map((g) => (
            <div key={g.id}>
              {g.title && <p className="font-bold text-sm mb-2">{g.title}</p>}
              <ul className="space-y-1.5">
                {g.items.map((i) => (
                  <li key={i.id} className="text-xs text-muted-foreground">{labelFor(i)}</li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function FooterGroupCard({
  group,
  groups,
  broken,
  labelFor,
  pages,
  brands,
  categories,
  onChange,
  onDelete,
  onMoveGroup,
  canMoveUp,
  canMoveDown,
  onAddItems,
  onMoveItem,
}: {
  group: FooterGroup
  groups: FooterGroup[]
  broken: Set<string>
  labelFor: (item: FooterItem) => string
  pages: PageOption[]
  brands: BrandOption[]
  categories: FooterCategoryOption[]
  onChange: (group: FooterGroup) => void
  onDelete: () => void
  onMoveGroup: (dir: -1 | 1) => void
  canMoveUp: boolean
  canMoveDown: boolean
  onAddItems: (items: FooterItem[]) => void
  onMoveItem: (itemId: string, targetGroupId: string) => void
}) {
  const [pickerOpen, setPickerOpen] = useState(false)
  const updateItem = (item: FooterItem) =>
    onChange({ ...group, items: group.items.map((i) => (i.id === item.id ? item : i)) })

  return (
    <Card className="border-dashed">
      <CardHeader className="p-3 pb-0 space-y-2">
        <div className="flex items-center gap-1.5">
          <Input
            value={group.title}
            onChange={(e) => onChange({ ...group, title: e.target.value })}
            placeholder="Group name"
            className="h-8 text-sm font-medium flex-1 min-w-0"
          />
          <Button variant="ghost" size="icon" className="h-7 w-7 shrink-0" disabled={!canMoveUp}
            onClick={() => onMoveGroup(-1)} title="Move group left">
            <ArrowUp className="h-3.5 w-3.5 -rotate-90" />
          </Button>
          <Button variant="ghost" size="icon" className="h-7 w-7 shrink-0" disabled={!canMoveDown}
            onClick={() => onMoveGroup(1)} title="Move group right">
            <ArrowDown className="h-3.5 w-3.5 -rotate-90" />
          </Button>
          <Button variant="ghost" size="icon" className="h-7 w-7 shrink-0 text-destructive"
            onClick={onDelete} title="Delete group">
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </div>
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <Switch
            checked={group.visible}
            onCheckedChange={(v) => onChange({ ...group, visible: v })}
          />
          Show this group
        </label>
      </CardHeader>
      <CardContent className="p-3 space-y-2">
        {group.items.length === 0 ? (
          <p className="text-xs text-muted-foreground italic text-center py-2">No links yet</p>
        ) : (
          group.items.map((item, idx) => (
            <div key={item.id} className="border rounded-md p-2 space-y-1.5 bg-card">
              <div className="flex items-center gap-1.5">
                <span className="flex-1 text-sm font-medium truncate min-w-0">
                  {labelFor(item)}
                </span>
                <span className="text-[10px] uppercase tracking-wide text-muted-foreground shrink-0">
                  {item.type}
                </span>
                {broken.has(item.id) && (
                  <span className="flex items-center gap-1 text-[11px] text-amber-600 shrink-0">
                    <AlertTriangle className="h-3 w-3" /> Broken
                  </span>
                )}
              </div>
              <Input
                value={item.label || ''}
                onChange={(e) => updateItem({ ...item, label: e.target.value || undefined })}
                placeholder="Label override (optional)"
                className="h-7 text-xs"
              />
              {item.type === 'custom' && (
                <Input
                  value={item.url || ''}
                  onChange={(e) => updateItem({ ...item, url: e.target.value })}
                  placeholder="/path or https://…"
                  className="h-7 text-xs"
                />
              )}
              <div className="flex items-center gap-1">
                <label className="flex items-center gap-1.5 text-xs text-muted-foreground mr-auto">
                  <Switch
                    checked={item.visible}
                    onCheckedChange={(v) => updateItem({ ...item, visible: v })}
                  />
                  Show
                </label>
                <Button variant="ghost" size="icon" className="h-6 w-6" disabled={idx === 0}
                  onClick={() => onChange({ ...group, items: reorder(group.items, idx, -1) })}
                  title="Move up">
                  <ArrowUp className="h-3 w-3" />
                </Button>
                <Button variant="ghost" size="icon" className="h-6 w-6"
                  disabled={idx === group.items.length - 1}
                  onClick={() => onChange({ ...group, items: reorder(group.items, idx, 1) })}
                  title="Move down">
                  <ArrowDown className="h-3 w-3" />
                </Button>
                {groups.length > 1 && (
                  <select
                    aria-label="Move to group"
                    className="h-6 text-xs border rounded bg-background max-w-[110px]"
                    value={group.id}
                    onChange={(e) => onMoveItem(item.id, e.target.value)}
                  >
                    {groups.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.title || 'Unnamed group'}
                      </option>
                    ))}
                  </select>
                )}
                <Button variant="ghost" size="icon" className="h-6 w-6 text-destructive"
                  onClick={() => onChange({ ...group, items: group.items.filter((i) => i.id !== item.id) })}
                  title="Remove item">
                  <Trash2 className="h-3 w-3" />
                </Button>
              </div>
            </div>
          ))
        )}

        {pickerOpen ? (
          <FooterItemPicker
            pages={pages}
            brands={brands}
            categories={categories}
            disabled={group.items.length >= FOOTER_MAX_ITEMS_PER_GROUP}
            onAdd={(items) => {
              onAddItems(items)
              setPickerOpen(false)
            }}
            onClose={() => setPickerOpen(false)}
          />
        ) : (
          <Button
            variant="ghost"
            size="sm"
            className="w-full text-xs"
            disabled={group.items.length >= FOOTER_MAX_ITEMS_PER_GROUP}
            onClick={() => setPickerOpen(true)}
          >
            <Plus className="h-3 w-3 mr-1" /> Add links
            {group.items.length >= FOOTER_MAX_ITEMS_PER_GROUP &&
              ` (max ${FOOTER_MAX_ITEMS_PER_GROUP})`}
          </Button>
        )}
      </CardContent>
    </Card>
  )
}

function FooterItemPicker({
  pages,
  brands,
  categories,
  disabled,
  onAdd,
  onClose,
}: {
  pages: PageOption[]
  brands: BrandOption[]
  categories: FooterCategoryOption[]
  disabled: boolean
  onAdd: (items: FooterItem[]) => void
  onClose: () => void
}) {
  const [tab, setTab] = useState<PickerType>('page')
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [customLabel, setCustomLabel] = useState('')
  const [customUrl, setCustomUrl] = useState('')

  const options = useMemo(() => {
    const q = search.trim().toLowerCase()
    const match = (name: string) => !q || name.toLowerCase().includes(q)
    if (tab === 'page') return pages.filter((p) => match(p.title)).map((p) => ({ id: p.id, name: p.title }))
    if (tab === 'category') return categories.filter((c) => match(c.name)).map((c) => ({ id: c.id, name: c.name }))
    if (tab === 'brand') return brands.filter((b) => match(b.name)).map((b) => ({ id: b.id, name: b.name }))
    if (tab === 'system') return SYSTEM_FOOTER_LINKS.filter((l) => match(l.label)).map((l) => ({ id: l.key, name: l.label }))
    return []
  }, [tab, search, pages, categories, brands])

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const confirm = () => {
    if (tab === 'custom') {
      if (!customLabel.trim() || !customUrl.trim()) return
      onAdd([{
        id: genFooterId('item'),
        type: 'custom',
        label: customLabel.trim(),
        url: customUrl.trim(),
        visible: true,
      }])
      return
    }
    onAdd(
      [...selected].map((id) =>
        tab === 'system'
          ? { id: genFooterId('item'), type: 'system' as const, systemKey: id, visible: true }
          : { id: genFooterId('item'), type: tab, refId: id, visible: true },
      ),
    )
  }

  return (
    <div className="border rounded-md p-2 space-y-2 bg-muted/20">
      <div className="flex flex-wrap gap-1">
        {PICKER_TABS.map((t) => (
          <button
            key={t.type}
            type="button"
            onClick={() => {
              setTab(t.type)
              setSelected(new Set())
            }}
            className={`px-2 py-1 text-xs rounded-md font-medium ${
              tab === t.type ? 'bg-background shadow-sm' : 'text-muted-foreground'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === 'custom' ? (
        <div className="space-y-1.5">
          <Input value={customLabel} onChange={(e) => setCustomLabel(e.target.value)}
            placeholder="Label" className="h-8 text-sm" />
          <Input value={customUrl} onChange={(e) => setCustomUrl(e.target.value)}
            placeholder="/path or https://…" className="h-8 text-sm" />
        </div>
      ) : (
        <>
          <div className="relative">
            <Search className="h-3.5 w-3.5 absolute left-2 top-2.5 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={`Search ${tab}s…`}
              className="h-8 text-sm pl-7"
            />
          </div>
          <div className="max-h-44 overflow-y-auto space-y-1">
            {options.length === 0 ? (
              <p className="text-xs text-muted-foreground italic py-2 text-center">
                Nothing found.
              </p>
            ) : (
              options.map((o) => (
                <label key={o.id} className="flex items-center gap-2 text-sm p-1.5 rounded hover:bg-muted/40 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={selected.has(o.id)}
                    onChange={() => toggle(o.id)}
                    className="rounded"
                  />
                  <span className="truncate">{o.name}</span>
                </label>
              ))
            )}
          </div>
        </>
      )}

      <div className="flex gap-2">
        <Button size="sm" className="flex-1" disabled={disabled || (tab !== 'custom' && selected.size === 0)}
          onClick={confirm}>
          Add{tab !== 'custom' && selected.size > 0 ? ` (${selected.size})` : ''}
        </Button>
        <Button size="sm" variant="outline" onClick={onClose}>Cancel</Button>
      </div>
    </div>
  )
}
