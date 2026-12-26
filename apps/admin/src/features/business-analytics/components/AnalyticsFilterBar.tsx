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
import { formatDate } from '@/lib/format'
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
const CANONICAL_SOURCES = ACQUISITION_OPTIONS.map((a) => ({ value: a.value, label: a.label, labelBn: a.value === 'PAID' ? 'পেইড' : a.value === 'ORGANIC' ? 'অর্গানিক' : 'জানা নেই' }))
const SEGMENTS = [
  { value: 'new', label: 'New', labelBn: 'নতুন' },
  { value: 'returning', label: 'Returning', labelBn: 'আগের কাস্টমার' },
  { value: 'vip', label: 'VIP', labelBn: 'ভিআইপি' },
]
const OUTCOMES = [
  { value: 'delivered', label: 'Delivered', labelBn: 'ডেলিভারি হয়েছে' },
  { value: 'returned', label: 'Returned', labelBn: 'রিটার্ন হয়েছে' },
  { value: 'in_fulfilment', label: 'In fulfilment', labelBn: 'প্রসেস হচ্ছে' },
  { value: 'cancelled', label: 'Cancelled', labelBn: 'ক্যানসেল হয়েছে' },
]
const COLLECTION = [
  { value: 'online-collected', label: 'Online collected', labelBn: 'অনলাইনে নেওয়া' },
  { value: 'cod-unavailable', label: 'COD unavailable', labelBn: 'ক্যাশ অন ডেলিভারি নেই' },
]
const PRESET_LABELS_BN: Record<string, string> = {
  today: 'আজ', yesterday: 'গতকাল', last_7_days: 'শেষ ৭ দিন', last_30_days: 'শেষ ৩০ দিন',
  this_month: 'এই মাস', this_quarter: 'এই কোয়ার্টার', this_year: 'এই বছর',
}

/** Drop null/blank/duplicate options — API rows with null name/slug must
 * never reach Radix Select (null value crashes / renders "null"). */
/** Literal "null"/"undefined" strings (stringified empty values from
 * URL/state round-trips) are empty filters, never displayable values. */
export function cleanFilterValue(v?: string | null): string | undefined {
  if (typeof v !== 'string') return undefined
  const t = v.trim()
  return !t || t === 'null' || t === 'undefined' ? undefined : v
}

export function sanitizeOptions(
  options: { value?: string | null; label?: string | null }[],
): { value: string; label: string }[] {
  const seen = new Set<string>()
  const out: { value: string; label: string }[] = []
  for (const o of options ?? []) {
    const value = cleanFilterValue(o?.value)?.trim() ?? ''
    if (!value || seen.has(value)) continue
    seen.add(value)
    const label = cleanFilterValue(o?.label)?.trim() ?? value
    out.push({ value, label })
  }
  return out
}

const normPlatform = (v?: string | null) => (v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')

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
  loadingLabel = 'Loading…',
  disabled,
}: {
  label: string
  value?: string
  options: { value: string; label: string }[]
  onPick: (v: string | undefined) => void
  placeholder: string
  /** Async options still loading — trigger shows "Loading…" instead of a silent "All". */
  loading?: boolean
  loadingLabel?: string
  disabled?: boolean
}) {
  return (
    // min-w-0 + justify-end: in the mobile 2-col grid the cell shrinks to
    // fit the viewport (never a fixed 144px that pushes the row out) and
    // triggers stay bottom-aligned even when a label wraps to two lines.
    <label className="flex min-w-0 flex-col justify-end gap-1 text-xs text-muted-foreground">
      <span className="leading-snug">{label}</span>
      <Select value={cleanFilterValue(value) ?? '__all'} disabled={disabled || loading} onValueChange={(v) => onPick(v === '__all' ? undefined : v)}>
        <SelectTrigger className="tap-h h-10 w-full min-w-0 cursor-pointer rounded-[4px] text-xs sm:w-36">
          <SelectValue placeholder={loading ? loadingLabel : placeholder} />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="__all">{loading ? loadingLabel : placeholder}</SelectItem>
          {sanitizeOptions(options).map((o) => (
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
      <span className="leading-snug">{label}</span>
      <input
        value={cleanFilterValue(value) ?? ''}
        onChange={(e) => onPick(cleanFilterValue(e.target.value))}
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
    queryFn: () => categoriesApi.list().then((r) => r.data),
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
  const selectedEntity =
    value.channel === 'MESSAGING' && value.channelEntity
      ? (msgEntities ?? []).find((e) => e?.name === value.channelEntity)
      : undefined
  // Platform narrows by the chosen page/account too (reverse of
  // platform→page): a selected entity only offers its own platform.
  const platformOptions = sanitizeOptions(
    (platforms ?? [])
      .filter((p) => p?.enabled !== false)
      .filter((p) => !selectedEntity?.platform || normPlatform(p?.slug) === normPlatform(selectedEntity.platform))
      .map((p) => ({ value: p?.slug, label: p?.displayName })),
  )
  const entityOptions = sanitizeOptions(
    value.channel === 'WEBSITE'
      ? (websites ?? []).map((w) => ({ value: w?.domainNormalised || w?.name, label: w?.name || w?.domainNormalised }))
      : value.channel === 'POS'
        ? (showrooms ?? []).map((sh) => ({ value: sh?.name, label: sh?.name }))
        : value.channel === 'MESSAGING'
          ? (msgEntities ?? [])
              .filter((e) => !value.sourceSlug || normPlatform(e?.platform) === normPlatform(value.sourceSlug))
              .map((e) => ({ value: e?.name, label: e?.name ? (e.username ? `${e.name} (@${e.username})` : e.name) : null }))
          : [],
  )
  const pickEntity = (v: string | undefined) => {
    if (value.channel !== 'MESSAGING' || !v) return set({ channelEntity: v })
    const entity = (msgEntities ?? []).find((e) => e?.name === v)
    const slug = (platforms ?? []).find((p) => normPlatform(p?.slug) === normPlatform(entity?.platform))?.slug
    set({ channelEntity: v, sourceSlug: slug ?? value.sourceSlug })
  }
  const entityLabel =
    value.channel === 'WEBSITE' ? L('Website', 'ওয়েবসাইট') : value.channel === 'POS' ? L('Showroom', 'শোরুম') : L('Page / Account', 'পেজ / অ্যাকাউন্ট')

  const presets = DATE_PRESETS.filter((p) => (PRESET_KEYS as readonly string[]).includes(p.key) && p.key !== 'custom')
  const activeCount = [value.channel, value.channelEntity, value.sourceSlug, value.acquisitionType, value.source, value.salesChannel, value.marketingSource, value.paymentMethod, value.categoryId, value.location, value.customerSegment, value.deliveryOutcome, value.collectionStatus].map(cleanFilterValue).filter(Boolean).length
  // Secondary dims live behind "More filters" — their active count badges the trigger.
  const hiddenActive = [value.source, value.collectionStatus, value.categoryId, value.marketingSource, value.paymentMethod, value.location].map(cleanFilterValue).filter(Boolean).length

  return (
    <div data-testid="analytics-filter-bar" data-no-translate className="flex min-w-0 flex-col gap-2">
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
              {bn ? (PRESET_LABELS_BN[p.key] ?? p.label) : p.label}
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
                <span className="whitespace-nowrap">{value.preset === 'custom' && value.startDate && value.endDate ? `${formatDate(value.startDate, bn ? 'bn' : 'en')} – ${formatDate(value.endDate, bn ? 'bn' : 'en')}` : L('Custom', 'কাস্টম')}</span>
              </button>
            </PopoverTrigger>
            <PopoverContent className="w-auto max-w-[calc(100vw-2rem)] max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain p-4" align="start" collisionPadding={12}>
              <div className="flex flex-col gap-3">
                <div className="flex flex-col sm:flex-row gap-4">
                  <div className="space-y-1">
                    <p className="text-xs font-bold text-muted-foreground">{L('Start Date', 'শুরুর তারিখ')}</p>
                    <CalendarComponent mode="single" selected={startDate} onSelect={setStartDate} className="rounded-md border border-border/50" />
                  </div>
                  <div className="space-y-1">
                    <p className="text-xs font-bold text-muted-foreground">{L('End Date', 'শেষের তারিখ')}</p>
                    <CalendarComponent mode="single" selected={endDate} onSelect={setEndDate} className="rounded-md border border-border/50" />
                  </div>
                </div>
                <div className="flex justify-end gap-2 border-t pt-3 border-border/50">
                  <Button variant="outline" size="sm" onClick={() => setCustomOpen(false)} className="text-xs tap-h">
                    {L('Cancel', 'বাতিল')}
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
                    {L('Apply Range', 'তারিখ সেট করুন')}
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
            <X className="h-3 w-3 mr-1" /> {L('Clear', 'মুছুন')} ({activeCount})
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
            <DimSelect label={entityLabel} value={value.channelEntity} placeholder={L('All', 'সব')} options={entityOptions} onPick={pickEntity} />
          ) : null}
          {/* 3) Platform (Website + Messaging); POS has no platform. */}
          {value.channel === 'WEBSITE' || value.channel === 'MESSAGING' ? (
            <DimSelect label={L('Platform', 'প্ল্যাটফর্ম')} value={value.sourceSlug} placeholder={L('All platforms', 'সব প্ল্যাটফর্ম')} options={platformOptions} onPick={(v) => set({ sourceSlug: v, channelEntity: value.channel === 'MESSAGING' ? undefined : value.channelEntity })} />
          ) : null}
          {/* 4) Acquisition after source/platform. */}
          <DimSelect label={L('Acquisition', 'অ্যাকুইজিশন')} value={value.acquisitionType} placeholder={L('Any acquisition', 'যেকোনো')} options={CANONICAL_SOURCES.map((o) => ({ value: o.value, label: bn ? o.labelBn : o.label }))} onPick={(v) => set({ acquisitionType: v })} />
          <DimSelect label={L('Segment', 'সেগমেন্ট')} value={value.customerSegment} placeholder={L('All segments', 'সব সেগমেন্ট')} options={SEGMENTS.map((s) => ({ value: s.value, label: bn ? s.labelBn : s.label }))} onPick={(v) => set({ customerSegment: v })} />
          <DimSelect label={L('Delivery Outcome', 'ডেলিভারির অবস্থা')} value={value.deliveryOutcome} placeholder={L('All outcomes', 'সব অবস্থা')} options={OUTCOMES.map((s) => ({ value: s.value, label: bn ? s.labelBn : s.label }))} onPick={(v) => set({ deliveryOutcome: v })} />
          <CollapsibleTrigger asChild>
            <Button variant="outline" size="sm" className="tap-h h-10 w-full cursor-pointer self-end text-xs sm:w-auto">
              {L('More filters', 'আরও ফিল্টার')}{hiddenActive > 0 ? ` (${hiddenActive})` : ''}
              <ChevronDown className="h-3.5 w-3.5" aria-hidden />
            </Button>
          </CollapsibleTrigger>
        </div>
        <CollapsibleContent className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-end">
          <DimSelect label={L('Source System', 'সোর্স সিস্টেম')} value={value.source} placeholder={L('All sources', 'সব সোর্স')} options={SOURCES.map((s) => ({ value: s, label: s }))} onPick={(v) => set({ source: v })} />
          {/* Legacy filter, still honoured by the backend but hidden by default. */}
          <DimSelect label={L('Sales Channel (legacy)', 'সেলস চ্যানেল (পুরনো)')} value={value.salesChannel} placeholder={L('All legacy channels', 'সব পুরনো চ্যানেল')} options={SALES_CHANNELS.map((s) => ({ value: s, label: s }))} onPick={(v) => set({ salesChannel: v })} />
          <DimSelect label={L('Collection', 'কালেকশন')} value={value.collectionStatus} placeholder={L('All', 'সব')} options={COLLECTION.map((s) => ({ value: s.value, label: bn ? s.labelBn : s.label }))} onPick={(v) => set({ collectionStatus: v })} />
          <DimSelect
            label={L('Category', 'ক্যাটাগরি')}
            value={value.categoryId}
            placeholder={L('All categories', 'সব ক্যাটাগরি')}
            loading={categoriesPending && !categories}
            options={(categories ?? []).map((c) => ({ value: c?.id, label: c?.name }))}
            loadingLabel={L('Loading…', 'লোড হচ্ছে…')}
            onPick={(v) => set({ categoryId: v })}
          />
          <FreeInput label={L('Marketing Source', 'মার্কেটিং সোর্স')} value={value.marketingSource} onPick={(v) => set({ marketingSource: v })} placeholder={L('slug / utm_source', 'স্লাগ / utm_source')} />
          <FreeInput label={L('Payment Method', 'পেমেন্ট মেথড')} value={value.paymentMethod} onPick={(v) => set({ paymentMethod: v })} placeholder={L('gateway code', 'গেটওয়ে কোড')} />
          <FreeInput label={L('Location', 'লোকেশন')} value={value.location} onPick={(v) => set({ location: v })} placeholder={L('city / state / zip', 'শহর / এলাকা / জিপ')} />
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}
