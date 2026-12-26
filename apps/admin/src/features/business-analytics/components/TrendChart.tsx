'use client'

import { TrendingUp } from 'lucide-react'
import { Area, ComposedChart, Line, ResponsiveContainer, XAxis, YAxis, Tooltip, CartesianGrid } from 'recharts'
import { WidgetShell } from '../../dashboard/components/WidgetShell'
import type { TrendPoint } from '../types'

const CustomTooltip = ({ active, payload, label }: any) => {
  if (active && payload?.length) {
    return (
      <div className="rounded-lg border bg-card/90 backdrop-blur-md p-2.5 shadow-md border-border">
        <p className="text-[11px] text-muted-foreground font-medium">{label}</p>
        <p className="text-sm font-bold text-foreground mt-0.5">৳{Number(payload[0].value).toLocaleString('en-BD')}</p>
        {payload[0].payload ? (
          <p className="text-[11px] text-muted-foreground">{payload[0].payload.recognisedOrders} recognised orders</p>
        ) : null}
      </div>
    )
  }
  return null
}

/** Net-sales trend at the backend's auto-granularity (Dhaka buckets, §2 + §6 performance). */
export function TrendChart({ points: allPoints, granularity, requestedGranularity }: { points: TrendPoint[]; granularity: string; requestedGranularity: string }) {
  // Backend buckets the whole day — hours that have not happened yet are
  // not data. Drop buckets starting in the future (keep unparseable ones).
  const now = Date.now()
  const points = allPoints.filter((p) => {
    const t = Date.parse(p.bucketStart)
    return Number.isNaN(t) || t <= now
  })
  return (
    <WidgetShell
      title="Net Sales Trend"
      description={`Grouped by ${granularity}${granularity !== requestedGranularity ? ` (asked for ${requestedGranularity}, grouped wider to fit)` : ''} · Delivered orders only`}
      isLoading={false}
      icon={<TrendingUp className="h-4 w-4" />}
      iconTone="success"
    >
      {points.length === 0 ? (
        <div className="flex items-center justify-center h-20 text-muted-foreground text-xs">No data</div>
      ) : (
        <ResponsiveContainer width="100%" height={250}>
          <ComposedChart data={points} margin={{ top: 10, right: 10, left: -10, bottom: 0 }} className="chart-draw">
            <defs>
              <linearGradient id="trendNetSales" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--success)" stopOpacity={0.35} />
                <stop offset="100%" stopColor="var(--success)" stopOpacity={0.02} />
              </linearGradient>
            </defs>
            <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--border)" strokeOpacity={0.6} />
            <XAxis dataKey="label" stroke="var(--ink-muted)" fontSize={11} tickLine={false} axisLine={false} dy={10} minTickGap={24} />
            <YAxis stroke="var(--ink-muted)" fontSize={11} tickLine={false} axisLine={false} tickFormatter={(v) => `৳${v}`} dx={-5} />
            <Tooltip content={<CustomTooltip />} />
            <Area type={points.length <= 3 ? 'linear' : 'monotone'} dataKey="netSales" fill="url(#trendNetSales)" stroke="none" />
            <Line type={points.length <= 3 ? 'linear' : 'monotone'} dataKey="netSales" stroke="var(--success)" strokeWidth={2} dot={false} activeDot={{ r: 4 }} />
          </ComposedChart>
        </ResponsiveContainer>
      )}
    </WidgetShell>
  )
}
