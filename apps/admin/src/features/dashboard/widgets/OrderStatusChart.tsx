'use client'

import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { PieChart as PieIcon } from 'lucide-react'
import { PieChart, Pie, Cell, ResponsiveContainer, Legend, Tooltip } from 'recharts'
import { WidgetShell } from '../components/WidgetShell'
import { chartFillForName } from '@/components/ui/dashboard'
import { dashboardApi } from '../api'
import type { WidgetProps } from '../types'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'

const CustomTooltip = ({ active, payload }: any) => {
  if (active && payload && payload.length) {
    return (
      <div className="rounded-[4px] border bg-card/90 backdrop-blur-md p-2.5 shadow-md border-border">
        <p className="text-[11px] text-muted-foreground font-medium uppercase tracking-wider">{payload[0].name}</p>
        <p className="text-sm font-bold text-foreground mt-0.5">Orders: {payload[0].value}</p>
      </div>
    )
  }
  return null
}

export function OrderStatusChart({ dateRange, userRole }: WidgetProps) {
  const [isModalOpen, setIsModalOpen] = useState(false)
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['dashboard-order-status', dateRange.start.toISOString(), dateRange.end.toISOString()],
    queryFn: () => dashboardApi.getOrderStatusDistribution(dateRange.start.toISOString(), dateRange.end.toISOString()),
  })

  const chartData = data?.data || []
  const isAdmin = ['superadmin', 'admin'].includes(userRole)

  const formatBDT = (amount: number) => {
    return '৳' + Number(amount).toLocaleString('en-BD', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  }

  return (
    <>
      <WidgetShell
        title="Order Status"
        description="Orders created in the selected period, grouped by current status — funnel analysis lives in Analytics → Sales"
        isLoading={isLoading}
        error={error ?? undefined} hasData={data != null}
        onRetry={() => refetch()}
        icon={<PieIcon className="h-4 w-4" />}
        iconTone="info"
        action={
          chartData.length > 0 ? (
            <Button variant="outline" size="sm" className="tap-h" onClick={() => setIsModalOpen(true)}>
              View All
            </Button>
          ) : null
        }
      >
        {chartData.length === 0 ? (
          <div className="flex flex-col items-center justify-center min-h-[168px] flex-1 text-muted-foreground text-sm">
            No orders in this period
          </div>
        ) : (
          <ResponsiveContainer width="100%" height={168}>
            <PieChart>
              <Pie
                data={chartData}
                dataKey="count"
                nameKey="status"
                cx="50%"
                cy="50%"
                outerRadius={60}
              >
                {chartData.map((row: any, i: number) => (
                  <Cell key={i} fill={chartFillForName(row.status ?? '', i)} />
                ))}
              </Pie>
              <Legend
                wrapperStyle={{ fontSize: 11 }}
                formatter={(value: any, entry: any) => `${value}: ${entry?.payload?.count ?? ''}`}
              />
              <Tooltip content={<CustomTooltip />} />
            </PieChart>
          </ResponsiveContainer>
        )}
      </WidgetShell>

      <Dialog open={isModalOpen} onOpenChange={setIsModalOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Order Status Distribution Report</DialogTitle>
          </DialogHeader>
          <div className="overflow-hidden border rounded-[4px] mt-4">
            <Table className="dash-table">
              <TableHeader>
                <TableRow>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Total Orders</TableHead>
                  {isAdmin && <TableHead className="text-right">Total Amount</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {chartData.map((row, i) => (
                  <TableRow key={i}>
                    <TableCell className="font-semibold">{row.status}</TableCell>
                    <TableCell className="text-right font-medium">{row.count}</TableCell>
                    {isAdmin && (
                      <TableCell className="text-right font-bold text-info">
                        {formatBDT(row.totalAmount || 0)}
                      </TableCell>
                    )}
                  </TableRow>
                ))}
                <TableRow className="bg-muted/30 font-bold">
                  <TableCell>Total</TableCell>
                  <TableCell className="text-right">
                    {chartData.reduce((sum, item) => sum + item.count, 0)}
                  </TableCell>
                  {isAdmin && (
                    <TableCell className="text-right text-info">
                      {formatBDT(chartData.reduce((sum, item) => sum + (item.totalAmount || 0), 0))}
                    </TableCell>
                  )}
                </TableRow>
              </TableBody>
            </Table>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}
