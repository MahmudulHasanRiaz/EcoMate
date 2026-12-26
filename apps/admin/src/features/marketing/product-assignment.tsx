import { useState } from 'react'
import { useQuery, useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Search, Sparkles } from 'lucide-react'

import { marketingApi, apiErrorMessage, type ProductAssignment } from './api'
import { useMarketingAccess } from './access'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Switch } from '@/components/ui/switch'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from '@/components/ui/dialog'

export type AssignmentLevel = 'campaign' | 'adSet' | 'ad'

const LEVEL_LABEL: Record<AssignmentLevel, string> = {
  campaign: 'campaign',
  adSet: 'ad set',
  ad: 'ad',
}

function assignProduct(level: AssignmentLevel, id: string, productId: string | null) {
  if (level === 'campaign') return marketingApi.campaigns.assignProduct(id, productId)
  if (level === 'adSet') return marketingApi.adSets.assignProduct(id, productId)
  return marketingApi.ads.assignProduct(id, productId)
}

/**
 * Product assignment for one campaign / ad set / ad: shows the assigned
 * product (or the auto-detected suggestion, with one-click accept), and a
 * searchable picker for manual override / clearing.
 */
export function ProductAssignmentCell({
  level,
  entityId,
  entityName,
  assignment,
  onChanged,
}: {
  level: AssignmentLevel
  entityId: string
  entityName: string
  assignment: ProductAssignment
  onChanged: () => void
}) {
  const [pickerOpen, setPickerOpen] = useState(false)
  const { canManage } = useMarketingAccess()
  const assigned = assignment.assignedProduct ?? null
  const suggested = !assigned ? (assignment.suggestedProduct ?? null) : null

  const assignMut = useMutation({
    mutationFn: (productId: string | null) => assignProduct(level, entityId, productId),
    onSuccess: (_data, productId) => {
      toast.success(productId ? 'Product assigned' : 'Product assignment cleared')
      setPickerOpen(false)
      onChanged()
    },
    onError: (e: any) => toast.error(apiErrorMessage(e, 'Could not update product assignment')),
  })

  return (
    <div className="min-w-0">
      {assigned ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="max-w-44 truncate text-sm" title={assigned.name}>{assigned.name}</span>
          <Badge variant={assignment.assignmentSource === 'manual' ? 'outline' : 'info'}>
            {assignment.assignmentSource === 'manual' ? 'Manual' : 'Auto'}
          </Badge>
          {canManage && (
            <button
              type="button"
              className="text-xs text-primary underline"
              onClick={() => setPickerOpen(true)}
            >
              Change
            </button>
          )}
        </div>
      ) : suggested ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <Sparkles className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span className="max-w-44 truncate text-sm" title={suggested.reason ?? suggested.name}>
            {suggested.name}
          </span>
          {suggested.confidence != null && (
            <Badge variant="muted">{Math.round(suggested.confidence * 100)}%</Badge>
          )}
          {canManage && (
            <>
              <button
                type="button"
                className="text-xs text-primary underline"
                disabled={assignMut.isPending}
                onClick={() => assignMut.mutate(suggested.id)}
              >
                Accept
              </button>
              <button
                type="button"
                className="text-xs text-muted-foreground underline"
                onClick={() => setPickerOpen(true)}
              >
                Change
              </button>
            </>
          )}
        </div>
      ) : canManage ? (
        <button
          type="button"
          className="text-xs text-primary underline"
          onClick={() => setPickerOpen(true)}
        >
          Assign product
        </button>
      ) : (
        <span className="text-xs text-muted-foreground">—</span>
      )}

      {pickerOpen && (
        <ProductPicker
          title={`Assign product to ${LEVEL_LABEL[level]}`}
          entityName={entityName}
          assigned={assigned}
          saving={assignMut.isPending}
          onClose={() => setPickerOpen(false)}
          onPick={(productId) => assignMut.mutate(productId)}
        />
      )}
    </div>
  )
}

function ProductPicker({
  title,
  entityName,
  assigned,
  saving,
  onClose,
  onPick,
}: {
  title: string
  entityName: string
  assigned: { id: string; name: string } | null
  saving: boolean
  onClose: () => void
  onPick: (productId: string | null) => void
}) {
  const [search, setSearch] = useState('')
  const { data: products, isFetching } = useQuery({
    queryKey: ['marketing-product-search', search],
    queryFn: () => marketingApi.products.search(search.trim()).then((r) => r.data),
    enabled: search.trim().length >= 2,
  })

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
        <p className="-mt-2 truncate text-xs text-muted-foreground">{entityName}</p>
        <div className="relative">
          <Search className="absolute top-1/2 left-2.5 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search products by name or SKU"
            className="pl-8"
            aria-label="Search products"
            autoFocus
          />
        </div>
        <div className="max-h-72 space-y-1 overflow-y-auto">
          {search.trim().length < 2 && (
            <p className="py-4 text-center text-sm text-muted-foreground">
              Type at least 2 characters to search products.
            </p>
          )}
          {isFetching && (
            <p className="py-4 text-center text-sm text-muted-foreground">Searching…</p>
          )}
          {!isFetching && search.trim().length >= 2 && (products ?? []).length === 0 && (
            <p className="py-4 text-center text-sm text-muted-foreground">No products found.</p>
          )}
          {(products ?? []).map((p) => (
            <button
              key={p.id}
              type="button"
              disabled={saving}
              onClick={() => onPick(p.id)}
              className="flex w-full items-center justify-between gap-3 rounded-[4px] border px-3 py-2 text-left hover:bg-muted/50 disabled:opacity-60"
            >
              <span className="min-w-0">
                <span className="block truncate text-sm font-medium">{p.name}</span>
                {p.sku && <span className="block truncate text-xs text-muted-foreground">{p.sku}</span>}
              </span>
              {assigned?.id === p.id && <Badge variant="muted">Current</Badge>}
            </button>
          ))}
        </div>
        <DialogFooter>
          {assigned && (
            <Button
              variant="outline"
              className="mr-auto"
              disabled={saving}
              onClick={() => onPick(null)}
            >
              Clear assignment
            </Button>
          )}
          <Button variant="outline" onClick={onClose} disabled={saving}>Cancel</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** On/off toggle for a campaign / ad set / ad (pause ⇄ resume). */
export function StatusToggle({
  level,
  entityId,
  entityName,
  status,
  isArchived,
  onChanged,
}: {
  level: AssignmentLevel
  entityId: string
  entityName: string
  status: string
  isArchived?: boolean
  onChanged: () => void
}) {
  const running = status === 'ACTIVE' && !isArchived
  const { canManage } = useMarketingAccess()
  const toggleMut = useMutation({
    mutationFn: (next: boolean) => {
      if (level === 'campaign') {
        return next ? marketingApi.campaigns.resume(entityId) : marketingApi.campaigns.pause(entityId)
      }
      if (level === 'adSet') {
        return next ? marketingApi.adSets.resume(entityId) : marketingApi.adSets.pause(entityId)
      }
      return next ? marketingApi.ads.resume(entityId) : marketingApi.ads.pause(entityId)
    },
    onSuccess: (_data, next) => {
      toast.success(next ? `${entityName} turned on` : `${entityName} turned off`)
      onChanged()
    },
    onError: (e: any) =>
      toast.error(apiErrorMessage(e, `Could not ${running ? 'turn off' : 'turn on'} ${entityName}`)),
  })

  return (
    <Switch
      checked={running}
      disabled={!canManage || toggleMut.isPending || isArchived}
      onCheckedChange={(next) => toggleMut.mutate(next)}
      aria-label={`${running ? 'Turn off' : 'Turn on'} ${entityName}`}
    />
  )
}

export interface DateRange {
  fromDate: string
  toDate: string
}

export function presetRange(days: number): DateRange {
  const to = new Date()
  const from = new Date(Date.now() - (days - 1) * 86400_000)
  return { fromDate: from.toISOString().slice(0, 10), toDate: to.toISOString().slice(0, 10) }
}

/** Compact preset + custom date-range filter shared by marketing pages. */
export function DateRangeFilter({
  value,
  onChange,
}: {
  value: DateRange
  onChange: (range: DateRange) => void
}) {
  const presets = [
    { label: 'Today', days: 1 },
    { label: '7 days', days: 7 },
    { label: '14 days', days: 14 },
    { label: '30 days', days: 30 },
    { label: '90 days', days: 90 },
  ]
  const activePreset = presets.find((p) => {
    const r = presetRange(p.days)
    return r.fromDate === value.fromDate && r.toDate === value.toDate
  })

  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="flex overflow-hidden rounded-[4px] border">
        {presets.map((p) => (
          <button
            key={p.days}
            type="button"
            onClick={() => onChange(presetRange(p.days))}
            className={`px-2.5 py-1.5 text-xs ${
              activePreset?.days === p.days
                ? 'bg-primary text-primary-foreground'
                : 'bg-background text-muted-foreground hover:bg-muted/50'
            }`}
          >
            {p.label}
          </button>
        ))}
      </div>
      <Input
        type="date"
        value={value.fromDate}
        max={value.toDate}
        onChange={(e) => e.target.value && onChange({ ...value, fromDate: e.target.value })}
        className="h-8 w-36"
        aria-label="From date"
      />
      <span className="text-xs text-muted-foreground">to</span>
      <Input
        type="date"
        value={value.toDate}
        min={value.fromDate}
        onChange={(e) => e.target.value && onChange({ ...value, toDate: e.target.value })}
        className="h-8 w-36"
        aria-label="To date"
      />
    </div>
  )
}
