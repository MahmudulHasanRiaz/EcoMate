'use client'

import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Calendar as CalendarIcon, ChevronDown, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ACQUISITION_OPTIONS, normalizeSourcePlatforms, type SourcePlatformView } from '@/features/orders/sales-channel-options'
import { channelEntitiesApi } from '@/features/channels/entities-api'
import { storesApi } from '@/features/channels/api'
import { apiClient } from '@/lib/api-client'
import { useAdminLanguage } from '@/lib/language'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Calendar as CalendarComponent } from '@/components/ui/calendar'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { DATE_PRESETS } from '../../dashboard/constants'
import { toDhakaDateString } from '@/lib/dhaka-time'
import { categoriesApi } from '../../categories/api'
import type { AnalyticsFilters } from '../types'

/** Backend-admissible presets (ANALYTICS_RANGE_PRESETS — no all_time). */
const PRESET_KEYS = ['today', 'yesterday', 'last_7_days', 'last_30_days', 'this_month', 'this_quarter', 'this_year', 'custom'] as const

const SOURCES = ['POS', 'ECOMMERCE', 'MANUAL']
// LEGACY sales-channel list, retained because the legacy filter still works.
// The canonical Channel list comes from the shared vocabulary instead of a
// second hand-maintained copy of the enum.
const SALES_CHANNELS = ['CALL', 'FACEBOOK', 'INSTAGRAM', 'TIKTOK', 'MESSENGER', 'WHATSAPP', 'THREADS', 'WALK_IN', 'WEBSITE', 'OFFLINE', 'POS', 'OTHER']
// Boss hierarchy (2026-12-17): Channel first — Website / POS / Messaging
// (Phone Call retained last), then the channel-dependent source, then
// platform, then acquisition.
const CANONICAL_CHANNELS = [
  { value: 'WEBSITE', label: 'Website', labelBn: 'ওয়েবসাইট' },
  { value: 'POS', label: 'POS', labelBn: 'পিওএস' },
  { value: 'MESSAGING', label: 'Messaging', labelBn: 'মেসেজিং' },
  { value: 'PHONE_CALL', label: 'Phone Call', labelBn: 'ফোন কল' },
]
const CANONICAL_SOURCES = ACQUISITION_OPTIONS.map((a) => ({ value: a.value, label: a.label }))
const SEGMENTS = ['new', 'returning', 'vip']
const OUTCOMES = ['delivered', 'returned', 'in_fulfilment', 'cancelled']
const COLLECTION = ['online-collected', 'cod-unavailable']

interface Props {
  value: AnalyticsFilters
  onChange: (next: AnalyticsFilters) => void
}

function DimSelect({
  label,
  value,
  options,
  onPick,
  placeholder,
  loading,
  disabled,
}: {
  label: string
  value?: string
  options: { value: string; label: string }[]
  onPick: (v: string | undefined) => void
  placeholder: string
  /** Async options still loading — trigger shows "Loading…" instead of a silent "All". */
  loading?: boolean
  disabled?: boolean
}) {
  return (
    // min-w-0 + justify-end: in the mobile 2-col grid the cell shrinks to
    // fit the viewport (never a fixed 144px that pushes the row out) and
    // triggers stay bottom-aligned even when a label wraps to two lines.
    <label className="flex min-w-0 flex-col justify-end gap-1 text-xs text-muted-foreground">
      <span className="leading-tight">{label}</span>
      <Select value={value ?? '__all'} disabled={disabled || loading} onValueChange={(v) => onPick(v === '__all' ? undefined : v)}>
        <SelectTrigger className="tap-h h-10 w-full min-w-0 cursor-pointer rounded-[4px] text-xs sm:w-36">
          <SelectValue placeholder={loading ? 'Loading…' : placeholder} />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="__all">{loading ? 'Loading…' : placeholder}</SelectItem>
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </label>
  )
}

function FreeInput({
  label,
  value,
  onPick,
  placeholder,
}: {
  label: string
  value?: string
  onPick: (v: string | undefined) => void
  placeholder: string
}) {
  return (
    <label className="flex min-w-0 flex-col justify-end gap-1 text-xs text-muted-foreground">
      <span className="leading-tight">{label}</span>
      <input
        value={value ?? ''}
        onChange={(e) => onPick(e.target.value || undefined)}
        placeholder={placeholder}
        className="tap-h h-10 w-full min-w-0 rounded-md border border-input bg-background px-2 text-xs text-foreground sm:w-36"
      />
    </label>
  )
}

/**
 * Overview filter bar (§4.1). Date preset + custom via DATE_PRESETS; every
 * dimension lands in the backend query — no client-only filtering. No Store:
 * the dimension does not exist (F7). Warehouse is inventory-scoped, so it is
 * not offered here.
 */
export function AnalyticsFilterBar({ value, onChange }: Props) {
  const set = (patch: Partial<AnalyticsFilters>) => onChange({ ...value, ...patch })
  const [customOpen, setCustomOpen] = useState(false)
  const [startDate, setStartDate] = useState<Date | undefined>(undefined)
  const [endDate, setEndDate] = useState<Date | undefined>(undefined)

  const { data: categories, isPending: categoriesPending } = useQuery({
    queryKey: ['filter-bar-categories'],
    // GET /categories returns a bare array (not a paginated envelope).
    queryFn: () => categoriesApi.list({ perPage: 100 }).then((r) => r.data),
    staleTime: 5 * 60_000,
  })

  const bn = useAdminLanguage().language === 'bn'
  const L = (en: string, bnText: string) => (bn ? bnText : en)
  const { data: platforms } = useQuery({
    queryKey: ['filter-bar-source-platforms'],
    queryFn: () => apiClient.get<SourcePlatformView[]>('/sales-channel/sources').then((r) => normalizeSourcePlatforms(r.data)),
    staleTime: 5 * 60_000,
  })
  const { data: msgEntities } = useQuery({
    queryKey: ['filter-bar-msg-entities'],
    queryFn: () => channelEntitiesApi.entities('MESSAGING'),
    enabled: value.channel === 'MESSAGING',
    staleTime: 5 * 60_000,
  })
  const { data: showrooms } = useQuery({
    queryKey: ['filter-bar-showrooms'],
    queryFn: () => channelEntitiesApi.showrooms(),
    enabled: value.channel === 'POS',
    staleTime: 5 * 60_000,
  })
  const { data: websites } = useQuery({
    queryKey: ['filter-bar-websites'],
    queryFn: () => storesApi.list(),
    enabled: value.channel === 'WEBSITE',
    staleTime: 5 * 60_000,
  })
  const platformOptions = (platforms ?? []).filter((p) => p.enabled !== false).map((p) => ({ value: p.slug, label: p.displayName }))
  const entityOptions =
    value.channel === 'WEBSITE'
      ? (websites ?? []).map((w) => ({ value: w.domainNormalised || w.name, label: w.name }))
      : value.channel === 'POS'
        ? (showrooms ?? []).map((sh) => ({ value: sh.name, label: sh.name }))
        : value.channel === 'MESSAGING'
          ? (msgEntities ?? [])
              .filter((e) => !value.sourceSlug || (e.platform ?? '').toLowerCase() === value.sourceSlug.toLowerCase())
              .map((e) => ({ value: e.name, label: e.username ? `${e.name} (@${e.username})` : e.name }))
          : []
  const entityLabel =
    value.channel === 'WEBSITE' ? L('Website', 'ওয়েবসাইট') : value.channel === 'POS' ? L('Showroom', 'শোরুম') : L('Page / Account', 'পেজ / অ্যাকাউন্ট')

  const presets = DATE_PRESETS.filter((p) => (PRESET_KEYS as readonly string[]).includes(p.key) && p.key !== 'custom')
  const activeCount = [value.channel, value.channelEntity, value.sourceSlug, value.acquisitionType, value.source, value.salesChannel, value.marketingSource, value.paymentMethod, value.categoryId, value.location, value.customerSegment, value.deliveryOutcome, value.collectionStatus].filter(Boolean).length
  // Secondary dims live behind "More filters" — their active count badges the trigger.
  const hiddenActive = [value.source, value.collectionStatus, value.categoryId, value.marketingSource, value.paymentMethod, value.location].filter(Boolean).length

  return (
    <div data-testid="analytics-filter-bar" className="flex min-w-0 flex-col gap-2">
      {/* Presets: ONE scrollable row at every width (same pattern as the
          dashboard DateFilter). Never wrap into a tall block, never cut a
          label — the row scrolls sideways inside its own box instead. */}
      <div className="flex min-w-0 items-center gap-1.5">
        <div
          data-testid="analytics-preset-row"
          className="flex min-w-0 flex-1 items-center overflow-x-auto py-0.5 no-scrollbar"
        >
          <div className="inline-flex min-h-9 shrink-0 flex-nowrap items-center gap-1 rounded-[4px] bg-muted p-1 text-muted-foreground border border-border/50 sm:gap-0">
          {presets.map((p) => (
            <button
              key={p.key}
              onClick={() => set({ preset: p.key, startDate: undefined, endDate: undefined })}
              className={`shrink-0 whitespace-nowrap rounded-[4px] px-2.5 py-1.5 min-h-8 cursor-pointer text-xs font-bold transition-all duration-200 sm:px-3 ${
                value.preset === p.key ? 'bg-background text-foreground shadow-sm' : 'hover:bg-background/40 hover:text-foreground/90'
              }`}
            >
              {p.label}
            </button>
          ))}
          <Popover open={customOpen} onOpenChange={setCustomOpen}>
            <PopoverTrigger asChild>
              <button
                className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[4px] px-2.5 py-1.5 min-h-8 cursor-pointer text-xs font-bold transition-all duration-200 sm:px-3 ${
                  value.preset === 'custom' ? 'bg-background text-foreground shadow-sm' : 'hover:bg-background/40 hover:text-foreground/90'
                }`}
              >
                <CalendarIcon className="h-3.5 w-3.5 shrink-0" />
                <span className="whitespace-nowrap">{value.preset === 'custom' && value.startDate && value.endDate ? `${value.startDate} – ${value.endDate}` : 'Custom'}</span>
              </button>
            </PopoverTrigger>
            <PopoverContent className="w-auto max-w-[calc(100vw-2rem)] max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain p-4" align="start" collisionPadding={12}>
              <div className="flex flex-col gap-3">
                <div className="flex flex-col sm:flex-row gap-4">
                  <div className="space-y-1">
                    <p className="text-xs font-bold text-muted-foreground">Start Date</p>
                    <CalendarComponent mode="single" selected={startDate} onSelect={setStartDate} className="rounded-md border border-border/50" />
                  </div>
                  <div className="space-y-1">
                    <p className="text-xs font-bold text-muted-foreground">End Date</p>
                    <CalendarComponent mode="single" selected={endDate} onSelect={setEndDate} className="rounded-md border border-border/50" />
                  </div>
                </div>
                <div className="flex justify-end gap-2 border-t pt-3 border-border/50">
                  <Button variant="outline" size="sm" onClick={() => setCustomOpen(false)} className="text-xs tap-h">
                    Cancel
                  </Button>
                  <Button
                    size="sm"
                    disabled={!startDate || !endDate}
                    onClick={() => {
                      if (startDate && endDate) {
                        set({ preset: 'custom', startDate: toDhakaDateString(startDate), endDate: toDhakaDateString(endDate) })
                        setCustomOpen(false)
                      }
                    }}
                    className="text-xs tap-h"
                  >
                    Apply Range
                  </Button>
                </div>
              </div>
            </PopoverContent>
          </Popover>
          </div>
        </div>
        {activeCount > 0 ? (
          <Button
            variant="ghost"
            size="sm"
            className="tap-h shrink-0 text-xs"
            onClick={() => onChange({ preset: value.preset, startDate: value.startDate, endDate: value.endDate, granularity: value.granularity })}
          >
            <X className="h-3 w-3 mr-1" /> Clear ({activeCount})
          </Button>
        ) : null}
      </div>
      <Collapsible className="flex min-w-0 flex-col gap-2">
        {/* Dropdowns: a 2-column grid that fits the phone width exactly
            (each cell min-w-0, trigger w-full) instead of fixed-width
            boxes wrapping unevenly and overflowing; from sm up the
            original inline row. */}
        <div data-testid="analytics-filter-grid" className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-end">
          {/* 1) Channel first (Boss hierarchy). Changing it clears the
              dependent source + platform so stale combos never filter. */}
          <DimSelect label={L('Channel', 'চ্যানেল')} value={value.channel} placeholder={L('All channels', 'সব চ্যানেল')} options={CANONICAL_CHANNELS.map((c) => ({ value: c.value, label: bn ? c.labelBn : c.label }))} onPick={(v) => set({ channel: v, channelEntity: undefined, sourceSlug: undefined })} />
          {/* 2) Channel-dependent source: Website→websites, POS→showrooms,
              Messaging→page/account (platform narrows it below). */}
          {value.channel && value.channel !== 'PHONE_CALL' ? (
            <DimSelect label={entityLabel} value={value.channelEntity} placeholder={L('All', 'সব')} options={entityOptions} onPick={(v) => set({ channelEntity: v })} />
          ) : null}
          {/* 3) Platform (Website + Messaging); POS has no platform. */}
          {value.channel === 'WEBSITE' || value.channel === 'MESSAGING' ? (
            <DimSelect label={L('Platform', 'প্ল্যাটফর্ম')} value={value.sourceSlug} placeholder={L('All platforms', 'সব প্ল্যাটফর্ম')} options={platformOptions} onPick={(v) => set({ sourceSlug: v, channelEntity: value.channel === 'MESSAGING' ? undefined : value.channelEntity })} />
          ) : null}
          {/* 4) Acquisition after source/platform. */}
          <DimSelect label={L('Acquisition', 'অ্যাকুইজিশন')} value={value.acquisitionType} placeholder={L('Any acquisition', 'যেকোনো')} options={CANONICAL_SOURCES} onPick={(v) => set({ acquisitionType: v })} />
          <DimSelect label="Segment" value={value.customerSegment} placeholder="All segments" options={SEGMENTS.map((s) => ({ value: s, label: s }))} onPick={(v) => set({ customerSegment: v })} />
          <DimSelect label="Delivery Outcome" value={value.deliveryOutcome} placeholder="All outcomes" options={OUTCOMES.map((s) => ({ value: s, label: s }))} onPick={(v) => set({ deliveryOutcome: v })} />
          <CollapsibleTrigger asChild>
            <Button variant="outline" size="sm" className="tap-h h-10 w-full cursor-pointer self-end text-xs sm:w-auto">
              More filters{hiddenActive > 0 ? ` (${hiddenActive})` : ''}
              <ChevronDown className="h-3.5 w-3.5" aria-hidden />
            </Button>
          </CollapsibleTrigger>
        </div>
        <CollapsibleContent className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-end">
          <DimSelect label="Source System" value={value.source} placeholder="All sources" options={SOURCES.map((s) => ({ value: s, label: s }))} onPick={(v) => set({ source: v })} />
          {/* Legacy filter, still honoured by the backend but hidden by default. */}
          <DimSelect label="Sales Channel (legacy)" value={value.salesChannel} placeholder="All legacy channels" options={SALES_CHANNELS.map((s) => ({ value: s, label: s }))} onPick={(v) => set({ salesChannel: v })} />
          <DimSelect label="Collection" value={value.collectionStatus} placeholder="All" options={COLLECTION.map((s) => ({ value: s, label: s }))} onPick={(v) => set({ collectionStatus: v })} />
          <DimSelect
            label="Category"
            value={value.categoryId}
            placeholder="All categories"
            loading={categoriesPending && !categories}
            options={(categories ?? []).map((c) => ({ value: c.id, label: c.name }))}
            onPick={(v) => set({ categoryId: v })}
          />
          <FreeInput label="Marketing Source" value={value.marketingSource} onPick={(v) => set({ marketingSource: v })} placeholder="slug / utm_source" />
          <FreeInput label="Payment Method" value={value.paymentMethod} onPick={(v) => set({ paymentMethod: v })} placeholder="gateway code" />
          <FreeInput label="Location" value={value.location} onPick={(v) => set({ location: v })} placeholder="city / state / zip" />
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}
