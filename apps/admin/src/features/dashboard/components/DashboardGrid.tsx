'use client'

import { riseStyle } from '@/components/ui/dashboard'
import type { WidgetConfig, WidgetProps } from '../types'

interface DashboardGridProps {
  configs: WidgetConfig[]
  widgetProps: Omit<WidgetProps, 'isLoading' | 'error'>
}

/**
 * One coherent rhythm at every width: 2 cols (md) -> 6 cols (lg) -> 12 cols
 * (xl+). Widget spans are declared per breakpoint in the config, so rows
 * always add up (KPI full row, four equal snapshot cards, two equal lists)
 * instead of big/small cards packing raggedly. Desktop/tablet rows are equal height: grid stretch + h-full chain so
 * every card in a row matches the tallest (Boss 2026-12-27). Mobile
 * single column stays natural content height.
 */
const MD: Record<number, string> = { 1: 'md:col-span-1', 2: 'md:col-span-2' }
const LG: Record<number, string> = { 2: 'lg:col-span-2', 3: 'lg:col-span-3', 6: 'lg:col-span-6' }
const XL: Record<number, string> = { 3: 'xl:col-span-3', 4: 'xl:col-span-4', 6: 'xl:col-span-6', 12: 'xl:col-span-12' }

export function DashboardGrid({ configs, widgetProps }: DashboardGridProps) {
  return (
    <div className="grid grid-cols-1 items-start gap-3 md:items-stretch md:grid-cols-2 lg:grid-cols-6 xl:grid-cols-12">
      {configs.map((cfg, i) => {
        const spanClass = [
          MD[cfg.sizes?.md ?? 1] ?? '',
          LG[cfg.sizes?.lg ?? 3] ?? '',
          XL[cfg.sizes?.xl ?? 3] ?? '',
        ].join(' ')
        return (
          <div key={cfg.id} className={`${spanClass} col-span-1 min-w-0 animate-rise md:h-full [&>*]:md:h-full`} style={riseStyle(i)}>
            <cfg.component
              dateRange={widgetProps.dateRange}
              preset={widgetProps.preset}
              userRole={widgetProps.userRole}
              isLoading={false}
              error={undefined}
            />
          </div>
        )
      })}
    </div>
  )
}
