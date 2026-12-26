'use client'

import { forwardRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { PageInfo } from '@/components/page-info'
import { Info, type LucideIcon } from 'lucide-react'
import { CardTitle } from '@/components/ui/card'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { translateText, useAdminLanguage } from '@/lib/language'
import { plainLadderState, plainLine } from './info-copy'

/**
 * Wave-1 shared analytics primitives.
 *
 * Theme tokens only, no new palette. Semantic colour solely for states.
 * NOTE on TooltipProvider: the shadcn `Tooltip` below self-wraps a Provider
 * per instance, so no app-level provider is needed for this feature.
 */

const INFO_BUTTON_CLASS =
  'inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md p-0 text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2'

const INFO_BUTTON_COMPACT_CLASS =
  'inline-flex h-7 w-7 shrink-0 cursor-pointer touch-manipulation items-center justify-center rounded-md p-0 text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2'

type InfoButtonProps = {
  label: string
  /** Compact 24px hit-area for dense 2-col cells (375px) — default is 32px. */
  compact?: boolean
} & ButtonHTMLAttributes<HTMLButtonElement>

/**
 * Direct Radix asChild trigger — forwards ref + trigger props straight to the
 * button. Never wrap in a span: a span>button nesting creates a nested
 * interactive with a focus mismatch (Radix focuses the span, keyboard lands
 * on the button).
 */
const InfoButton = forwardRef<HTMLButtonElement, InfoButtonProps>(function InfoButton(
  { label, compact, className, onClick, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      onClick={onClick}
      className={cn(compact ? INFO_BUTTON_COMPACT_CLASS : INFO_BUTTON_CLASS, className)}
      {...rest}
    >
      <Info className={compact ? 'h-3 w-3' : 'h-3.5 w-3.5'} aria-hidden />
    </button>
  )
})

/**
 * Tap-friendly short hint (≤2 lines): controlled Radix tooltip —
 * hover/focus shows, tap/click opens, pointer-leave/Escape closes.
 * The click MUST be idempotent (setOpen(true)) on hover-capable pointers, NOT
 * a toggle: hover already opens the hint, so a toggle races it (open=true
 * then inverted to false) and a click intermittently leaves the hint closed —
 * flaky in browser tests and broken for mouse users. Touch (hover: none)
 * keeps the tap-to-toggle so mobile users can dismiss via the same button.
 * Never hover-only, never native title=.
 */
function isTouchPointer() {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(hover: none)').matches
}
export function HintTooltip({
  label,
  text,
  contentTestId,
  compact,
}: {
  label: string
  text: string
  contentTestId?: string
  compact?: boolean
}) {
  const [open, setOpen] = useState(false)
  const bn = useAdminLanguage().language === 'bn'
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger asChild>
        <InfoButton
          data-no-translate
          label={bn ? translateText(label) : label}
          compact={compact}
          onClick={() => setOpen((v) => (isTouchPointer() ? !v : true))}
        />
      </TooltipTrigger>
      <TooltipContent data-no-translate data-testid={contentTestId} className="max-w-[240px] rounded-lg text-xs">
        {bn ? translateText(text) : text}
      </TooltipContent>
    </Tooltip>
  )
}

/**
 * Progressive disclosure for metric metadata (reason, date basis, formula,
 * estimated reference). Short content → HintTooltip; longer → Popover.
 * Renders nothing when there is nothing to disclose.
 */
export function InfoDisclosure({
  label,
  lines,
  contentTestId,
  compact,
}: {
  label: string
  lines: (string | null | undefined | false)[]
  contentTestId?: string
  compact?: boolean
}) {
  const bn = useAdminLanguage().language === 'bn'
  const items = lines.filter((l): l is string => Boolean(l))
  if (items.length === 0) return null
  if (items.length <= 2 && items.join(' · ').length <= 140) {
    return <HintTooltip label={label} text={items.join(' · ')} contentTestId={contentTestId} compact={compact} />
  }
  return (
    <Popover>
      <PopoverTrigger asChild>
        <InfoButton data-no-translate label={bn ? translateText(label) : label} compact={compact} />
      </PopoverTrigger>
      <PopoverContent data-no-translate data-testid={contentTestId} collisionPadding={12} className="max-w-[min(280px,calc(100vw-1.5rem))] rounded-lg text-xs" align="end">
        <p className="mb-1 font-medium text-foreground">{bn ? translateText(label) : label}</p>
        <ul className="space-y-1 text-muted-foreground">
          {items.map((t) => (
            <li key={t}>{bn ? translateText(t) : t}</li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  )
}

/** Page header: icon + H1 + optional one-line subtitle. */
export function AnalyticsPageHeader({
  icon: Icon,
  title,
  subtitle,
  tileClassName,
}: {
  icon: LucideIcon
  title: string
  subtitle?: string
  tileClassName?: string
}) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      <span className={cn('chart-card-header-icon shrink-0 border', tileClassName)}>
        <Icon className="h-5 w-5" aria-hidden />
      </span>
      <div className="min-w-0">
        <h1 className="flex items-center gap-2 text-xl font-bold sm:text-2xl">
          {title}
          {subtitle ? <PageInfo text={subtitle} /> : null}
        </h1>
      </div>
    </div>
  )
}

/** Why-heading section wrapper — heading + optional subtext + children, never a Card. */
export function AnalyticsSection({
  title,
  subtext,
  children,
}: {
  title: string
  subtext?: string
  children: ReactNode
}) {
  return (
    <section aria-label={title} className="space-y-3">
      <div>
        <h2 className="flex items-center gap-1.5 text-sm font-semibold">
          {title}
          {subtext ? <PageInfo text={subtext} /> : null}
        </h2>
      </div>
      {children}
    </section>
  )
}

/** Icon + title (+ optional subtext/action) row for chart/table blocks. */
export function SectionHeader({
  icon: Icon,
  title,
  subtext,
  action,
  tileClassName,
}: {
  icon: LucideIcon
  title: string
  subtext?: ReactNode
  action?: ReactNode
  tileClassName?: string
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-2.5">
        <span className={cn('chart-card-header-icon border', tileClassName)}>
          <Icon className="h-4 w-4" aria-hidden />
        </span>
        <div>
          <CardTitle className="flex items-center gap-1.5 text-sm font-medium">
            {title}
            {typeof subtext === 'string' ? (
              <PageInfo text={subtext} />
            ) : subtext ? (
              <span className="text-[11px] font-normal text-muted-foreground">{subtext}</span>
            ) : null}
          </CardTitle>
        </div>
      </div>
      {action ? <div className="flex flex-wrap items-center gap-1.5">{action}</div> : null}
    </div>
  )
}

/** The single footer metadata line — one instance per page. */
export function MetricMetaFooter({
  formulaVersion,
  dataAsOf,
  dateBasis,
  ladderState,
  periodDays,
}: {
  formulaVersion: string
  dataAsOf: string
  dateBasis: string
  ladderState: string
  periodDays: number
}) {
  const parts = [
    formulaVersion ? `Worked out as ${formulaVersion}` : null,
    dataAsOf ? `Data up to ${dataAsOf}` : null,
    plainLine(dateBasis),
    ladderState ? `Costs: ${plainLadderState(ladderState)}` : null,
    Number.isFinite(periodDays) && periodDays > 0 ? `Last ${periodDays} day(s)` : null,
  ].filter(Boolean)
  if (parts.length === 0) return null
  return <p className="text-[11px] leading-snug text-muted-foreground">{parts.join(' · ')}</p>
}

/** Unified empty state — words, never a bare gap. */
export function EmptyState({ message = 'No data', className }: { message?: string; className?: string }) {
  return (
    <div className={cn('flex items-center justify-center py-3 text-xs text-muted-foreground', className)}>
      {message}
    </div>
  )
}
