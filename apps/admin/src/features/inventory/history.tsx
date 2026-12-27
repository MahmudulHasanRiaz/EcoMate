import { useState, useEffect } from 'react'
import { PageInfo } from '@/components/page-info'
import { useQuery } from '@tanstack/react-query'
import { apiClient } from '@/lib/api-client'
import { useInventoryManagement } from './hooks/use-inventory-management'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ThemeSwitch } from '@/components/theme-switch'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { GlobalSearchBar } from '@/components/global-search-bar'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Card, CardContent } from '@/components/ui/card'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Command, CommandInput, CommandList, CommandEmpty, CommandGroup, CommandItem } from '@/components/ui/command'
import { Calendar, User, Search, RefreshCw, FileText, Check, ChevronsUpDown, X, Package, Download } from 'lucide-react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { UserBadge } from '@/components/user-badge'
import { cleanMovementNote, movementTypeLabel } from './utils/movement-type-labels'

/** Client-side CSV download (same helper shape as the reports page). */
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

interface Product {
  id: string
  name: string
  sku: string
}

interface LogEntry {
  id: string
  productId: string
  variantId?: string | null
  variantName?: string | null
  productName: string
  sku: string
  warehouseName?: string
  quantity: number
  direction: 'IN' | 'OUT'
  type: string
  stockBefore: number
  stockAfter: number
  reservedBefore?: number | null
  reservedAfter?: number | null
  reason?: string
  note?: string
  performedBy: string
  performedAt: string
  unitCost?: number | null
  image?: string | null
}

interface Meta {
  total: number
  page: number
  perPage: number
  totalPages: number
}

interface ApiResponse {
  data: LogEntry[]
  meta: Meta
}

export function MovementHistory() {
  const { data: imEnabled = true } = useInventoryManagement()
  const [ledgerMode, setLedgerMode] = useState<'PHYSICAL' | 'MANAGED'>('PHYSICAL')

  useEffect(() => {
    if (!imEnabled) {
      setLedgerMode('MANAGED')
    }
  }, [imEnabled])
  const [page, setPage] = useState(1)
  const [typeFilter, setTypeFilter] = useState('all')
  const [warehouseFilter, setWarehouseFilter] = useState('all')

  // Product Search State
  const [productSearch, setProductSearch] = useState('')
  const [productSearchOpen, setProductSearchOpen] = useState(false)
  const [selectedProduct, setSelectedProduct] = useState<Product | null>(null)

  // Fetch product search results
  const { data: productResults, isFetching: searchingProducts } = useQuery<Product[]>({
    queryKey: ['product-search-history', productSearch],
    queryFn: () =>
      apiClient
        .get<{ data: Product[] }>('/products', { params: { search: productSearch, perPage: 50 } })
        .then((r) => r.data?.data || r.data || []),
    enabled: productSearch.length > 0,
  })

  // Fetch warehouses
  const { data: warehouses } = useQuery<any[]>({
    queryKey: ['warehouses'],
    queryFn: () => apiClient.get('/warehouses').then((r) => r.data?.data || r.data || []),
  })

  // Fetch logs based on mode
  const { data: logsRes, isLoading, isError, error, refetch } = useQuery<ApiResponse>({
    queryKey: ['inventory-history-logs', ledgerMode, page, typeFilter, warehouseFilter, selectedProduct?.id],
    queryFn: () => {
      const endpoint = ledgerMode === 'PHYSICAL' ? '/inventory/logs' : '/inventory/ledger'
      const params: Record<string, any> = {
        page,
        perPage: 15,
        productId: selectedProduct?.id || undefined,
      }

      if (typeFilter !== 'all') {
        params.type = typeFilter
      }

      if (ledgerMode === 'PHYSICAL' && warehouseFilter !== 'all') {
        params.warehouseId = warehouseFilter
      }

      return apiClient.get<ApiResponse>(endpoint, { params }).then((r) => r.data)
    },
  })

  // Reset page when filters change
  useEffect(() => {
    setPage(1)
  }, [ledgerMode, typeFilter, warehouseFilter, selectedProduct])

  const logs = logsRes?.data ?? []
  const meta = logsRes?.meta

  const [exporting, setExporting] = useState(false)

  /**
   * Export the FULL filtered set, not just the visible page: both ledger
   * endpoints paginate (the physical /inventory/logs caps perPage at 100),
   * so walk the pages with the same filters until every matching row is
   * collected (hard stop at 50 pages = 5,000 rows, reported if hit).
   */
  const exportCsv = async () => {
    setExporting(true)
    try {
      const endpoint = ledgerMode === 'PHYSICAL' ? '/inventory/logs' : '/inventory/ledger'
      const baseParams: Record<string, any> = {
        perPage: 100,
        productId: selectedProduct?.id || undefined,
      }
      if (typeFilter !== 'all') baseParams.type = typeFilter
      // The managed ledger endpoint accepts NO warehouse param — the
      // warehouse filter exists (and is sent) in Physical mode only.
      if (ledgerMode === 'PHYSICAL' && warehouseFilter !== 'all') {
        baseParams.warehouseId = warehouseFilter
      }
      const rows: LogEntry[] = []
      let p = 1
      let totalPages = 1
      do {
        const res = await apiClient
          .get<ApiResponse>(endpoint, { params: { ...baseParams, page: p } })
          .then((r) => r.data)
        rows.push(...(res.data ?? []))
        totalPages = res.meta?.totalPages ?? 1
        p += 1
      } while (p <= totalPages && p <= 50)
      if (rows.length === 0) {
        toast.error('Nothing to export for the current filters')
        return
      }
      downloadCsv(
        ledgerMode === 'PHYSICAL' ? 'movement-history-physical.csv' : 'movement-history-managed.csv',
        ['Date', 'Product', 'SKU', ...(ledgerMode === 'PHYSICAL' ? ['Warehouse'] : []), 'Type', 'Direction', 'Qty', 'On Hand Before', 'On Hand After', 'Performed By', 'Reason / Note'],
        rows.map((log) => [
          new Date(log.performedAt).toISOString(),
          log.productName,
          log.sku,
          ...(ledgerMode === 'PHYSICAL' ? [log.warehouseName ?? ''] : []),
          movementTypeLabel(log.type),
          log.direction,
          log.quantity,
          log.stockBefore,
          log.stockAfter,
          log.performedBy ?? '',
          cleanMovementNote(log.reason || log.note) === '—' ? '' : cleanMovementNote(log.reason || log.note),
        ]),
      )
      if (p > totalPages) {
        toast.success(`Exported ${rows.length} movements`)
      } else {
        toast.warning(`Export capped at ${rows.length} rows (5,000-row limit)`)
      }
    } catch {
      toast.error('Export failed')
    } finally {
      setExporting(false)
    }
  }

  const formatDateTime = (dateStr: string) => {
    return new Date(dateStr).toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit', timeZone: 'Asia/Dhaka' })
  }

  return (
    <>
      <Header fixed>
        <GlobalSearchBar className="me-auto" />
        <ThemeSwitch />
        <ProfileDropdown />
      </Header>

      <Main className="flex flex-col gap-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h1 className="flex items-center gap-2 text-2xl font-bold tracking-tight">Movement History<PageInfo text='Audit trail of physical warehouse stock and product catalog managed changes.' /></h1>
          </div>

          <div className="flex items-center gap-1.5 bg-muted/40 p-1 border rounded-[4px] shrink-0 w-fit">
            {imEnabled && (
              <Button
                variant={ledgerMode === 'PHYSICAL' ? 'secondary' : 'ghost'}
                size="sm"
                className="h-7 text-xs px-3 rounded-[4px] font-medium"
                onClick={() => {
                  setLedgerMode('PHYSICAL')
                  setTypeFilter('all')
                }}
              >
                Physical Stock Ledger
              </Button>
            )}
            <Button
              variant={ledgerMode === 'MANAGED' ? 'secondary' : 'ghost'}
              size="sm"
              className="h-7 text-xs px-3 rounded-[4px] font-medium"
              onClick={() => {
                setLedgerMode('MANAGED')
                setTypeFilter('all')
              }}
            >
              Catalog Managed Ledger
            </Button>
          </div>
        </div>

        {/* Filters Area */}
        <div className="flex flex-wrap items-center gap-4 bg-muted/30 p-4 rounded-[4px] border">
          {/* Product Filter */}
          <div className="flex flex-col gap-1.5 w-full sm:w-[250px]">
            <span className="text-xs font-medium text-muted-foreground">Filter by Product</span>
            <div className="flex items-center gap-2">
              <Popover open={productSearchOpen} onOpenChange={setProductSearchOpen}>
                <PopoverTrigger asChild>
                  <Button
                    variant="outline"
                    role="combobox"
                    aria-expanded={productSearchOpen}
                    className="w-full justify-between h-9 bg-background text-sm font-normal"
                  >
                    <span className="truncate">
                      {selectedProduct ? `${selectedProduct.name} (${selectedProduct.sku})` : 'Select product...'}
                    </span>
                    <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                  </Button>
                </PopoverTrigger>
                <PopoverContent className="w-[300px] p-0">
                  <Command shouldFilter={false}>
                    <CommandInput
                      placeholder="Type name or SKU..."
                      value={productSearch}
                      onValueChange={setProductSearch}
                    />
                    <CommandList>
                      <CommandEmpty>
                        {searchingProducts ? 'Searching...' : 'No products found.'}
                      </CommandEmpty>
                      <CommandGroup>
                        {(productResults || []).map((p) => (
                          <CommandItem
                            key={p.id}
                            value={p.id}
                            onSelect={() => {
                              setSelectedProduct(p)
                              setProductSearchOpen(false)
                            }}
                          >
                            <Check
                              className={cn(
                                'mr-2 h-4 w-4',
                                selectedProduct?.id === p.id ? 'opacity-100' : 'opacity-0'
                              )}
                            />
                            <div>
                              <div className="font-medium">{p.name}</div>
                              <div className="text-xs text-muted-foreground">{p.sku}</div>
                            </div>
                          </CommandItem>
                        ))}
                      </CommandGroup>
                    </CommandList>
                  </Command>
                </PopoverContent>
              </Popover>
              {selectedProduct && (
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-9 w-9 text-muted-foreground hover:text-foreground shrink-0"
                  onClick={() => setSelectedProduct(null)}
                 aria-label='Remove'>
                  <X className="h-4 w-4" />
                </Button>
              )}
            </div>
          </div>

          {/* Warehouse Filter (Physical Only) */}
          {ledgerMode === 'PHYSICAL' && (
            <div className="flex flex-col gap-1.5 w-[180px]">
              <span className="text-xs font-medium text-muted-foreground">Warehouse</span>
              <Select value={warehouseFilter} onValueChange={setWarehouseFilter}>
                <SelectTrigger className="h-9 bg-background">
                  <SelectValue placeholder="All Warehouses" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Warehouses</SelectItem>
                  {(warehouses || []).map((w) => (
                    <SelectItem key={w.id} value={w.id}>
                      {w.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          {/* Type Filter */}
          <div className="flex flex-col gap-1.5 w-[180px]">
            <span className="text-xs font-medium text-muted-foreground">Movement Type</span>
            <Select value={typeFilter} onValueChange={setTypeFilter}>
              <SelectTrigger className="h-9 bg-background">
                <SelectValue placeholder="All Types" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Types</SelectItem>
                {ledgerMode === 'PHYSICAL' ? (
                  <>
                    <SelectItem value="adjustment">Adjustments</SelectItem>
                    <SelectItem value="transfer">Transfers</SelectItem>
                    <SelectItem value="purchase_receive">Purchase Receipts</SelectItem>
                    <SelectItem value="order_fulfilled">Sales Dispatch</SelectItem>
                  </>
                ) : (
                  <>
                    <SelectItem value="INITIAL">Initial Balance</SelectItem>
                    <SelectItem value="MANUAL_ADD">Manual Add</SelectItem>
                    <SelectItem value="MANUAL_REMOVE">Manual Remove</SelectItem>
                    <SelectItem value="ORDER_DEDUCTION">Order Deduction</SelectItem>
                    <SelectItem value="ADJUSTMENT">Adjustment</SelectItem>
                    <SelectItem value="CANCEL_RELEASE">Cancel Release</SelectItem>
                    <SelectItem value="RESERVE">Reserve</SelectItem>
                    <SelectItem value="RELEASE">Release</SelectItem>
                  </>
                )}
              </SelectContent>
            </Select>
          </div>

          <Button
            variant="outline"
            size="icon"
            onClick={() => refetch()}
            className="h-9 w-9 sm:mt-5 bg-background text-muted-foreground hover:text-foreground shrink-0"
            title="Refresh history"
          >
            <RefreshCw className="h-4 w-4" />
          </Button>

          <Button
            variant="outline"
            size="sm"
            onClick={exportCsv}
            disabled={exporting || logs.length === 0}
            className="h-9 sm:mt-5 bg-background shrink-0"
            title="Export the full filtered set as CSV"
          >
            {exporting ? <EcoMateLoader size="sm" className="mr-2" /> : <Download className="h-4 w-4 mr-2" />}
            Export CSV
          </Button>
        </div>

        {isError && logs.length > 0 && (
          <div role='alert' className='flex items-center justify-between gap-2 rounded-[4px] border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive'>
            <span>Could not refresh — showing the last loaded movements.</span>
            <Button variant='outline' size='sm' onClick={() => refetch()}>Retry</Button>
          </div>
        )}

        {/* Ledger Table */}
        <Card>
          <CardContent className="overflow-x-auto p-0">
            <Table className="min-w-[1100px]">
              <TableHeader>
                <TableRow>
                  <TableHead>Date & Time</TableHead>
                  <TableHead>Product</TableHead>
                  {ledgerMode === 'PHYSICAL' && <TableHead>Warehouse</TableHead>}
                  <TableHead>Type</TableHead>
                  <TableHead className="text-right font-semibold">Qty</TableHead>
                  {ledgerMode === 'PHYSICAL' && <TableHead className="text-right">Unit Cost</TableHead>}
                  <TableHead className="text-right">On Hand Before</TableHead>
                  <TableHead className="text-right">On Hand After</TableHead>
                  <TableHead className="text-right">Reserved (Before → After)</TableHead>
                  <TableHead className="text-right">Available (Before → After)</TableHead>
                  <TableHead>Performed By</TableHead>
                  <TableHead>Note / Reason</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading ? (
                  <TableRow>
                    <TableCell colSpan={ledgerMode === 'PHYSICAL' ? 12 : 10} className="text-center py-12">
                      <div className="flex items-center justify-center gap-2 text-muted-foreground">
                        <EcoMateLoader size="md" />
                        <span>Loading movement history...</span>
                      </div>
                    </TableCell>
                  </TableRow>
                ) : isError && logs.length === 0 ? (
                  <TableRow>
                    <TableCell
                      colSpan={ledgerMode === 'PHYSICAL' ? 12 : 10}
                      className="text-center py-12 text-destructive font-medium"
                    >
                      Failed to load logs. Please try again.
                    </TableCell>
                  </TableRow>
                ) : logs.length === 0 ? (
                  <TableRow>
                    <TableCell
                      colSpan={ledgerMode === 'PHYSICAL' ? 12 : 10}
                      className="text-center py-12 text-muted-foreground"
                    >
                      No stock movements found matching filters.
                    </TableCell>
                  </TableRow>
                ) : (
                  logs.map((log) => (
                    <TableRow key={log.id}>
                      <TableCell className="text-xs text-muted-foreground whitespace-nowrap">
                        {formatDateTime(log.performedAt)}
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-3">
                          <div className="h-9 w-9 shrink-0 rounded border bg-muted flex items-center justify-center overflow-hidden">
                            {log.image ? (
                              <img loading='lazy' src={log.image} alt={log.productName} className="h-full w-full object-cover" />
                            ) : (
                              <Package className="h-4 w-4 text-muted-foreground/50" />
                            )}
                          </div>
                          <div>
                            <div className="font-medium text-sm">{log.productName}{log.variantName ? ` — ${log.variantName}` : ''}</div>
                            <div className="text-xs text-muted-foreground">{log.sku}</div>
                          </div>
                        </div>
                      </TableCell>
                      {ledgerMode === 'PHYSICAL' && (
                        <TableCell className="font-medium text-xs">
                          {log.warehouseName || 'Unknown'}
                        </TableCell>
                      )}
                      <TableCell>
                        <Badge variant="outline" className="capitalize text-[10px]">
                          {movementTypeLabel(log.type)}
                        </Badge>
                      </TableCell>
                      <TableCell
                        className={cn(
                          'text-right font-semibold',
                          log.direction === 'IN' ? 'text-green-600' : 'text-red-600'
                        )}
                      >
                        {log.direction === 'IN' ? '+' : '-'}
                        {log.quantity}
                      </TableCell>
                      {ledgerMode === 'PHYSICAL' && (
                        <TableCell className="text-right text-xs">
                          {log.unitCost != null ? `৳${log.unitCost.toFixed(2)}` : '—'}
                        </TableCell>
                      )}
                      <TableCell className="text-right text-xs text-muted-foreground">
                        {log.stockBefore}
                      </TableCell>
                      <TableCell className="text-right text-xs font-medium">
                        {log.stockAfter}
                      </TableCell>
                      <TableCell className="text-right text-xs text-muted-foreground">
                        {log.reservedBefore != null && log.reservedAfter != null
                          ? `${log.reservedBefore} → ${log.reservedAfter}`
                          : '—'}
                      </TableCell>
                      <TableCell className="text-right text-xs font-medium">
                        {log.reservedBefore != null && log.reservedAfter != null
                          ? `${log.stockBefore - log.reservedBefore} → ${log.stockAfter - log.reservedAfter}`
                          : '—'}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {log.performedBy && log.performedBy.toLowerCase() !== 'system' ? (
                          <UserBadge email={log.performedBy} showEmail={false} size="sm" />
                        ) : (
                          <Badge variant="secondary" className="text-[10px] h-4">System</Badge>
                        )}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground max-w-[200px] truncate" title={cleanMovementNote(log.reason || log.note)}>
                        {cleanMovementNote(log.reason || log.note)}
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>

        {/* Pagination */}
        {meta && meta.totalPages > 1 && (
          <div className="flex items-center justify-between">
            <div className="text-sm text-muted-foreground">
              {`${(meta.page - 1) * meta.perPage + 1}-${Math.min(meta.page * meta.perPage, meta.total)} of ${meta.total} movements`}
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setPage((p) => Math.max(p - 1, 1))}
                disabled={page === 1}
              >
                Previous
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setPage((p) => Math.min(p + 1, meta.totalPages))}
                disabled={page === meta.totalPages}
              >
                Next
              </Button>
            </div>
          </div>
        )}
      </Main>
    </>
  )
}
