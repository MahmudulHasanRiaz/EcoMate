import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { apiClient } from '@/lib/api-client'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Badge } from '@/components/ui/badge'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Filter, Download, ExternalLink, ChevronLeft, ChevronRight } from 'lucide-react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { Button } from '@/components/ui/button'
import { MOVEMENT_TYPE_LABELS, getMovementTypeBadgeVariant } from '../utils/movement-type-labels'
import { UserBadge } from '@/components/user-badge'

interface LedgerEntry {
  id: string
  productId: string
  variantId: string | null
  comboId: string | null
  quantity: number
  direction: 'IN' | 'OUT'
  type: string
  stockBefore: number
  stockAfter: number
  reservedBefore: number | null
  reservedAfter: number | null
  referenceType: string | null
  referenceId: string | null
  note: string | null
  performedBy: string | null
  performedAt: string
  createdAt: string
  productName?: string
  variantName?: string
  warehouseName?: string | null
  lotNumber?: string | null
}

// Managed Stock Ledger entry types (the /inventory/ledger source).
const LEDGER_TYPE_OPTIONS = [
  'INITIAL',
  'ORDER_DEDUCTION',
  'MANUAL_ADD',
  'MANUAL_REMOVE',
  'ADJUSTMENT',
  'RETURN',
  'CANCEL_RELEASE',
  'RESERVE',
  'RELEASE',
]

function downloadCsv(
  filename: string,
  headers: string[],
  rows: Array<Array<string | number | null | undefined>>,
) {
  const esc = (v: string | number | null | undefined) => {
    const s = v == null ? '' : String(v)
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  const csv = [headers.map(esc).join(','), ...rows.map((r) => r.map(esc).join(','))].join('\n')
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

interface LedgerResponse {
  data: LedgerEntry[]
  meta: {
    total: number
    page: number
    perPage: number
    totalPages: number
  }
}

interface MovementLedgerProps {
  productId?: string
  variantId?: string
}

export function MovementLedger({ productId, variantId }: MovementLedgerProps) {
  const [page, setPage] = useState(1)
  const [typeFilter, setTypeFilter] = useState('all_types')
  const perPage = 20

  const { data, isLoading, isError } = useQuery<LedgerResponse>({
    queryKey: ['inventory-ledger', productId, variantId, page, typeFilter],
    queryFn: () =>
      apiClient
        .get('/inventory/ledger', {
          params: {
            productId,
            variantId,
            page,
            perPage,
            type: typeFilter !== 'all_types' ? typeFilter : undefined,
          },
        })
        .then((r) => r.data),
    enabled: !!productId,
  })

  const entries = data?.data ?? []
  const meta = data?.meta
  // Managed ledger rows carry no warehouse/lot — only render the column
  // when a row actually provides one.
  const showLocation = entries.some((e) => e.warehouseName || e.lotNumber)
  const columnCount = showLocation ? 8 : 7

  const exportCsv = () =>
    downloadCsv(
      'movement-ledger.csv',
      ['Date', 'Reference', 'Type', 'Direction', 'Qty', 'Stock Before', 'Stock After', 'Performed By', 'Note'],
      entries.map((e) => [
        new Date(e.performedAt).toISOString(),
        e.referenceId ?? '',
        MOVEMENT_TYPE_LABELS[e.type] || e.type,
        e.direction,
        e.quantity,
        e.stockBefore,
        e.stockAfter,
        e.performedBy ?? '',
        e.note ?? '',
      ]),
    )

  const formatDate = (dateStr: string) => {
    const d = new Date(dateStr)
    return d.toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-2 text-sm text-muted-foreground mr-2">
            <Filter className="h-4 w-4" /> Filters:
          </div>
          <Select value={typeFilter} onValueChange={(v) => { setTypeFilter(v); setPage(1) }}>
            <SelectTrigger className="h-9 w-[180px] bg-background"><SelectValue placeholder="Movement Type" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all_types">All Types</SelectItem>
              {LEDGER_TYPE_OPTIONS.map((t) => (
                <SelectItem key={t} value={t}>{MOVEMENT_TYPE_LABELS[t] ?? t}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <Button variant="outline" size="sm" onClick={exportCsv} disabled={entries.length === 0}>
          <Download className="mr-2 h-4 w-4" /> Export CSV
        </Button>
      </div>

      <div className="rounded-[4px] border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Date</TableHead>
              <TableHead>Reference</TableHead>
              {showLocation && <TableHead>Location & Lot</TableHead>}
              <TableHead>Type</TableHead>
              <TableHead>User / Audit</TableHead>
              <TableHead className="text-right">Qty Change</TableHead>
              <TableHead className="text-right">Reserved (Before → After)</TableHead>
              <TableHead className="text-right">Available (Before → After)</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <TableRow>
                <TableCell colSpan={columnCount} className="text-center py-8">
                  <EcoMateLoader size="md" className="mx-auto" />
                </TableCell>
              </TableRow>
            ) : isError ? (
              <TableRow>
                <TableCell colSpan={columnCount} className="text-center py-8 text-destructive">
                  Failed to load ledger entries.
                </TableCell>
              </TableRow>
            ) : entries.length === 0 ? (
              <TableRow>
                <TableCell colSpan={columnCount} className="text-center py-8 text-muted-foreground">
                  No ledger entries found.
                </TableCell>
              </TableRow>
            ) : (
              entries.map((entry) => (
                <TableRow key={entry.id}>
                  <TableCell className="text-sm font-medium">{formatDate(entry.performedAt)}</TableCell>
                  <TableCell>
                    <div className="flex items-center gap-1 text-sm text-blue-600 hover:underline cursor-pointer">
                      {entry.referenceId || '-'} <ExternalLink className="h-3 w-3" />
                    </div>
                  </TableCell>
                  {showLocation && (
                    <TableCell>
                      <div className="text-sm">{entry.warehouseName || '—'}</div>
                      {entry.lotNumber && (
                        <div className="text-xs text-muted-foreground">Lot: {entry.lotNumber}</div>
                      )}
                    </TableCell>
                  )}
                  <TableCell>
                    <Badge variant={getMovementTypeBadgeVariant(entry.type)} className="text-xs">
                      {MOVEMENT_TYPE_LABELS[entry.type] || entry.type}
                    </Badge>
                    {entry.note && <div className="text-[10px] text-muted-foreground mt-1">{entry.note}</div>}
                  </TableCell>
                  <TableCell className="text-sm text-muted-foreground">
                    {entry.performedBy && entry.performedBy.toLowerCase() !== 'system' ? (
                      <UserBadge email={entry.performedBy} showEmail={false} size="sm" />
                    ) : (
                      <Badge variant="secondary" className="text-[10px] h-4">System</Badge>
                    )}
                  </TableCell>
                  <TableCell
                    className={`text-right font-bold ${entry.direction === 'IN' ? 'text-green-600' : 'text-red-600'}`}
                  >
                    {entry.direction === 'IN' ? '+' : '-'}
                    {entry.quantity}
                  </TableCell>
                  <TableCell className="text-right text-xs text-muted-foreground">
                    {entry.reservedBefore != null ? `${entry.reservedBefore} → ${entry.reservedAfter}` : '—'}
                  </TableCell>
                  <TableCell className="text-right text-xs font-medium">
                    {entry.reservedBefore != null && entry.reservedAfter != null
                      ? `${entry.stockBefore - entry.reservedBefore} → ${entry.stockAfter - entry.reservedAfter}`
                      : '—'}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      {meta && meta.totalPages > 0 && (
        <div className="flex items-center justify-between text-sm">
          <div className="text-muted-foreground">
            Page {meta.page} of {meta.totalPages} ({meta.total} total)
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={page >= (meta.totalPages || 1)}
              onClick={() => setPage((p) => p + 1)}
            >
              <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
