'use client'

import { TriangleAlert } from 'lucide-react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { formatBDT, type UncostedData } from '../types'
import { appHref } from '@/lib/app-href'

/**
 * Uncosted-products fix-list (§4.2 coverage badges): every recognised line
 * without a costSnapshot, drilling to the contributing order. Reached from
 * the coverage badge on the product list and detail pages.
 */
export function UncostedFixList({ uncosted }: { uncosted: UncostedData }) {
  return (
    <Card className="chart-card rounded-lg">
      <CardHeader className="pb-2">
        <div className="flex items-center gap-2.5">
          <span className="chart-card-header-icon bg-warning-soft text-warning border border-warning/25">
            <TriangleAlert className="h-4 w-4" />
          </span>
          <div>
            <CardTitle className="text-sm font-medium">
              Lines missing cost — {uncosted.totals.lines} line(s), {uncosted.totals.units} unit(s) need a cost
            </CardTitle>
            <p className="text-[11px] text-muted-foreground">
              Profit uses the cost saved on the order. The current product cost is not used instead. Add the cost on the order to complete this number.
            </p>
          </div>
        </div>
      </CardHeader>
      <CardContent className="overflow-x-auto">
        {uncosted.rows.length === 0 ? (
          <div className="flex items-center justify-center py-6 text-muted-foreground text-sm">No uncosted lines</div>
        ) : (
          <Table className="dash-table">
            <TableHeader>
              <TableRow>
                <TableHead>Product</TableHead>
                <TableHead>Variant</TableHead>
                <TableHead className="text-right">Qty</TableHead>
                <TableHead className="text-right">Line Net</TableHead>
                <TableHead>Order</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {uncosted.rows.map((r) => (
                <TableRow key={r.orderItemId}>
                  <TableCell className="text-sm">{r.productName}</TableCell>
                  <TableCell className="text-sm text-muted-foreground">{r.variantLabel}</TableCell>
                  <TableCell className="text-sm text-right tabular-nums">{r.quantity}</TableCell>
                  <TableCell className="text-sm text-right tabular-nums">{formatBDT(r.lineNet)}</TableCell>
                  <TableCell className="text-sm">
                    <a href={appHref(`/op/orders/${r.orderId}`)} className="hover:underline">
                      Order →
                    </a>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  )
}
