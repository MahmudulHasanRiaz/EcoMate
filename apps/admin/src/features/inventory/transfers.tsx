import { useEffect, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { apiClient } from '@/lib/api-client'
import { SAFETY_POLL_MS } from '@/lib/use-tenant-realtime'
import { invalidateInventoryStockQueries } from './utils/invalidate-inventory'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ThemeSwitch } from '@/components/theme-switch'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { GlobalSearchBar } from '@/components/global-search-bar'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Badge } from '@/components/ui/badge'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { Plus, ArrowRight, Truck, Search, Eye, AlertCircle, Check, X, Send, ChevronLeft, ChevronRight } from 'lucide-react'

import { EcoMateLoader } from '@/assets/ecomate-loader'
import { UserBadge } from '@/components/user-badge'
import { ProductSkuCombobox, type LookupRow } from './components/product-sku-combobox'
import { PageInfo } from '@/components/page-info'

interface Warehouse {
  id: string
  name: string
  location?: string
  isActive: boolean
}

// ── Grouped transfer history (GET /inventory/transfers) ──────────────────
// One row per logical transfer: POS requests roll up their APPROVE_* child
// headers and both stock legs; manual transfers carry their own legs.
interface HistoryItem {
  productId: string
  productName: string
  productSku: string | null
  variantId: string | null
  variantSku: string | null
  variantLabel: string | null
  quantity: number
}

interface HistoryMovement {
  ledgerId: string
  direction: 'IN' | 'OUT'
  quantity: number
  stockBefore: number
  stockAfter: number
  productId: string
  productName: string
  variantId: string | null
  variantLabel: string | null
  warehouse: { id: string; name: string } | null
  performedBy: string
  performedAt: string
}

interface HistoryTransfer {
  id: string
  kind: 'REQUEST' | 'MANUAL'
  status: 'COMPLETED' | 'IN_PROGRESS' | 'PARTIAL'
  source: { id: string; name: string }
  destination: { id: string; name: string }
  items: HistoryItem[]
  movements: HistoryMovement[]
  notes: string | null
  initiatedBy: string
  createdAt: string
  completedAt: string | null
}

interface HistoryTransfersResponse {
  data: HistoryTransfer[]
  meta: { total: number; page: number; perPage: number; totalPages: number }
}

const HISTORY_STATUS_META: Record<string, { label: string; className: string }> = {
  COMPLETED: { label: 'Completed', className: 'bg-success-soft text-success-ink border-success-border' },
  IN_PROGRESS: { label: 'In transit', className: 'bg-warning-soft text-warning-ink border-warning-border' },
  PARTIAL: { label: 'Partial failure', className: 'bg-danger-soft text-danger-ink border-danger-border' },
}

interface TransferRequestItem {
  id: string
  productId: string
  variantId: string | null
  quantity: number
  product: { id: string; name: string; sku: string } | null
  variant: { id: string; sku: string } | null
}

interface TransferRequest {
  id: string
  status: string
  notes: string | null
  createdAt: string
  sourceWarehouse: { id: string; name: string; type: string }
  destWarehouse: { id: string; name: string; type: string }
  requestedByUser: { id: string; firstName: string; lastName: string; email: string } | null
  items: TransferRequestItem[]
}

const REQUEST_STATUS_META: Record<string, { label: string; variant: 'warning' | 'info' | 'success' | 'secondary' | 'danger' }> = {
  REQUESTED: { label: 'Pending approval', variant: 'warning' },
  APPROVING: { label: 'Approving', variant: 'info' },
  FULFILLED: { label: 'Fulfilled', variant: 'success' },
  REJECTED: { label: 'Rejected', variant: 'secondary' },
  APPROVAL_FAILED: { label: 'Approval failed', variant: 'danger' },
}

export function Transfers() {
  const queryClient = useQueryClient()
  const [newTransferOpen, setNewTransferOpen] = useState(false)

  // History: one row per logical transfer. Search + status are server-side.
  const [historySearchInput, setHistorySearchInput] = useState('')
  const [historySearch, setHistorySearch] = useState('')
  const [historyStatus, setHistoryStatus] = useState('all')
  const [historyPage, setHistoryPage] = useState(1)
  const [viewTransfer, setViewTransfer] = useState<HistoryTransfer | null>(null)

  const { data: historyRes, isLoading: historyLoading, isError: historyError, error: historyErrorObj } =
    useQuery<HistoryTransfersResponse>({
      queryKey: ['inventory-transfers', historySearch, historyStatus, historyPage],
      queryFn: () =>
        apiClient
          .get('/inventory/transfers', {
            params: {
              page: historyPage,
              perPage: 50,
              ...(historySearch ? { search: historySearch } : {}),
              ...(historyStatus !== 'all' ? { status: historyStatus } : {}),
            },
          })
          .then(r => r.data),
      // WS 'inventory' topic invalidates this key; safety poll only.
      refetchInterval: SAFETY_POLL_MS,
    })

  // Debounce so typing doesn't fire a query per keystroke.
  useEffect(() => {
    const t = setTimeout(() => {
      setHistorySearch(historySearchInput.trim())
      setHistoryPage(1)
    }, 300)
    return () => clearTimeout(t)
  }, [historySearchInput])

  const { data: warehouses } = useQuery<Warehouse[]>({
    queryKey: ['warehouses'],
    queryFn: () => apiClient.get('/warehouses').then(r => r.data?.data || r.data || []),
  })

  const transfers = historyRes?.data ?? []
  const warehouseList = Array.isArray(warehouses) ? warehouses.filter(w => w.isActive) : []
  const warehouseNameById = (id: string) => warehouseList.find((w: any) => w.id === id)?.name || id

  const [formSource, setFormSource] = useState('')
  const [formDest, setFormDest] = useState('')
  const [formSourceBin, setFormSourceBin] = useState('')
  const [formDestBin, setFormDestBin] = useState('')

  const { data: sourceBins } = useQuery<any[]>({
    queryKey: ['warehouse-bins', formSource],
    queryFn: () => apiClient.get(`/warehouses/${formSource}/bin-locations`).then(r => r.data || []),
    enabled: !!formSource,
  })

  const { data: destBins } = useQuery<any[]>({
    queryKey: ['warehouse-bins', formDest],
    queryFn: () => apiClient.get(`/warehouses/${formDest}/bin-locations`).then(r => r.data || []),
    enabled: !!formDest,
  })

  /**
   * Stock unit chosen in the picker. A SIMPLE product carries `variantId: null`;
   * a VARIABLE product is only ever chosen as one of its variants (the lookup
   * never returns a bare parent row), so `variantId` is set for those.
   */
  const [selectedProduct, setSelectedProduct] = useState<LookupRow | null>(null)
  const [selectedVariantId, setSelectedVariantId] = useState<string>('')

  const [quantity, setQuantity] = useState('')
  const [notes, setNotes] = useState('')

  const createTransferMut = useMutation({
    mutationFn: (data: { productId: string; variantId?: string; sourceLocation: string; destinationLocation: string; quantity: number; notes?: string; sourceBinId?: string; destinationBinId?: string; idempotencyKey: string }) =>
      apiClient.post('/inventory/transfer', data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['inventory-logs'] })
      // Finding 3: a transfer moves physical stock, so the same per-product
      // drawer/detail keys go stale as after an adjust.
      invalidateInventoryStockQueries(queryClient)
      queryClient.invalidateQueries({ queryKey: ['inventory-transfers'] })
      setNewTransferOpen(false)
      resetForm()
      toast.success('Transfer created successfully')
    },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Error creating transfer'),
  })

  // ── POS transfer requests ────────────────────────────────────────────────
  const [tab, setTab] = useState<'requests' | 'history'>('requests')
  const [decision, setDecision] = useState<{ mode: 'approve' | 'reject'; request: TransferRequest } | null>(null)
  const [rejectReason, setRejectReason] = useState('')

  const [requestsPage, setRequestsPage] = useState(1)

  const {
    data: requestsRes,
    isLoading: requestsLoading,
    isError: requestsError,
    error: requestsLoadError,
  } = useQuery<
    | { data: TransferRequest[]; meta?: { total: number; page: number; perPage: number; totalPages: number } }
    | TransferRequest[]
  >({
    queryKey: ['inventory-transfer-requests', requestsPage],
    queryFn: () =>
      apiClient
        .get('/inventory/transfer-requests', { params: { page: requestsPage, perPage: 50 } })
        .then(r => r.data),
    // WS 'inventory' topic invalidates this key; safety poll only.
      refetchInterval: SAFETY_POLL_MS,
  })

  // Backend returns a paginated envelope `{ data, meta }`; older builds returned
  // a bare array. Unwrap defensively — treating the envelope as an array crashed
  // `requests.filter` and took the whole menu down with a 500.
  const requests: TransferRequest[] = Array.isArray(requestsRes)
    ? requestsRes
    : Array.isArray((requestsRes as any)?.data)
      ? (requestsRes as any).data
      : []
  const requestsMeta = !Array.isArray(requestsRes)
    ? (requestsRes as any)?.meta
    : undefined

  const pendingRequests = requests.filter(r => r.status === 'REQUESTED').length

  const invalidateRequestData = () => {
    queryClient.invalidateQueries({ queryKey: ['inventory-transfer-requests'] })
    queryClient.invalidateQueries({ queryKey: ['inventory-logs'] })
    // Finding 3: approving a request moves physical stock — invalidate the
    // per-product drawer/detail keys, not just the lists.
    invalidateInventoryStockQueries(queryClient)
    queryClient.invalidateQueries({ queryKey: ['inventory-transfers'] })
  }

  const decideMut = useMutation({
    mutationFn: ({ id, mode, reason }: { id: string; mode: 'approve' | 'reject'; reason?: string }) =>
      mode === 'approve'
        ? apiClient.post(`/inventory/transfer-requests/${id}/approve`)
        : apiClient.post(`/inventory/transfer-requests/${id}/reject`, { reason: reason || undefined }),
    onSuccess: (_res, vars) => {
      invalidateRequestData()
      setDecision(null)
      setRejectReason('')
      toast.success(
        vars.mode === 'approve'
          ? 'Transfer approved — stock moved to the showroom'
          : 'Transfer request rejected',
      )
    },
    onError: (e: any, vars) => {
      const raw = e?.response?.data?.message ?? e?.message ?? 'Unknown error'
      const message = Array.isArray(raw) ? raw.join('\n') : raw
      toast.error(`${vars.mode === 'approve' ? 'Approve' : 'Reject'} failed: ${message}`)
    },
  })

  const resetForm = () => {
    setFormSource('')
    setFormDest('')
    setFormSourceBin('')
    setFormDestBin('')
    setSelectedProduct(null)
    setSelectedVariantId('')
    setQuantity('')
    setNotes('')
  }

  const handleCreateTransfer = () => {
    if (!selectedProduct) { toast.error('Select a product'); return }
    if (!formSource) { toast.error('Select source warehouse'); return }
    if (!formDest) { toast.error('Select destination warehouse'); return }
    if (formSource === formDest) { toast.error('Source and destination must differ'); return }
    if (!quantity || parseInt(quantity) < 1) { toast.error('Enter a valid quantity'); return }
    const idempotencyKey = `TRF-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    createTransferMut.mutate({
      productId: selectedProduct.productId,
      variantId: selectedVariantId || undefined,
      sourceLocation: formSource,
      destinationLocation: formDest,
      quantity: parseInt(quantity),
      notes: notes || undefined,
      sourceBinId: formSourceBin || undefined,
      destinationBinId: formDestBin || undefined,
      idempotencyKey,
    })
  }

  return (
    <>
      <Header fixed>
        <GlobalSearchBar className='me-auto' />
        <ThemeSwitch />
        <ProfileDropdown />
      </Header>
      <Main className='flex flex-col gap-6'>
        <div className='flex items-center justify-between'>
          <div>
            <div className='flex items-center gap-1.5'>
              <h1 className='text-2xl font-bold tracking-tight'>Stock Transfers</h1>
            </div>
          </div>
          <Button onClick={() => setNewTransferOpen(true)}>
            <Plus className='mr-2 h-4 w-4' /> New Transfer
          </Button>
        </div>

        <Tabs value={tab} onValueChange={(v) => setTab(v as 'requests' | 'history')}>
          <TabsList>
            <TabsTrigger value='requests' className='gap-1.5'>
              Requests
              {pendingRequests > 0 && (
                <Badge variant='warning' className='ml-1 px-1.5 text-[10px]'>{pendingRequests}</Badge>
              )}
            </TabsTrigger>
            <TabsTrigger value='history'>History</TabsTrigger>
          </TabsList>

          <TabsContent value='requests' className='flex flex-col gap-4'>
            <p className='text-sm text-muted-foreground'>
              Stock requests raised from the POS app when a showroom is out of stock.
              Nothing moves until you approve.
            </p>

            <div className='rounded-[4px] border bg-card'>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Requested</TableHead>
                    <TableHead>Route</TableHead>
                    <TableHead>Items</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className='text-right'>Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {requestsLoading ? (
                    <TableRow>
                      <TableCell colSpan={5} className='text-center py-8'>
                        <EcoMateLoader size="md" className="mx-auto" />
                      </TableCell>
                    </TableRow>
                  ) : requestsError ? (
                    <TableRow>
                      <TableCell colSpan={5} className='text-center py-8 text-destructive'>
                        Failed to load requests.{' '}
                        {(requestsLoadError as any)?.response?.data?.message ||
                          (requestsLoadError as Error)?.message ||
                          'Unknown error'}
                      </TableCell>
                    </TableRow>
                  ) : requests.length ? (
                    requests.map((req) => {
                      const meta = REQUEST_STATUS_META[req.status] ?? { label: req.status, variant: 'secondary' as const }
                      const isPending = req.status === 'REQUESTED'
                      return (
                        <TableRow key={req.id}>
                          <TableCell>
                            <div className='text-sm font-medium'>{new Date(req.createdAt).toLocaleString('en-US', { timeZone: 'Asia/Dhaka' })}</div>
                            <div className='text-xs text-muted-foreground'>
                              {req.requestedByUser
                                ? `${req.requestedByUser.firstName} ${req.requestedByUser.lastName}`.trim()
                                : 'Unknown cashier'}
                            </div>
                          </TableCell>
                          <TableCell>
                            <div className='flex items-center gap-2 text-sm'>
                              <span className='font-medium'>{req.sourceWarehouse?.name}</span>
                              <ArrowRight className='h-3 w-3 text-muted-foreground' />
                              <span>{req.destWarehouse?.name}</span>
                            </div>
                          </TableCell>
                          <TableCell>
                            <div className='space-y-1'>
                              {req.items.map((item) => (
                                <div key={item.id} className='text-sm'>
                                  <span className='font-medium'>{item.product?.name ?? item.productId}</span>
                                  {item.variant && (
                                    <span className='text-xs text-muted-foreground'> · {item.variant.sku}</span>
                                  )}
                                  <Badge variant='outline' className='ml-2 text-xs'>×{item.quantity}</Badge>
                                </div>
                              ))}
                            </div>
                          </TableCell>
                          <TableCell>
                            <Badge variant={meta.variant}>{meta.label}</Badge>
                          </TableCell>
                          <TableCell className='text-right'>
                            {isPending ? (
                              <div className='flex justify-end gap-2'>
                                <Button
                                  size='sm'
                                  onClick={() => setDecision({ mode: 'approve', request: req })}
                                  disabled={decideMut.isPending}
                                >
                                  <Check className='h-4 w-4 mr-1' /> Approve
                                </Button>
                                <Button
                                  size='sm'
                                  variant='outline'
                                  onClick={() => setDecision({ mode: 'reject', request: req })}
                                  disabled={decideMut.isPending}
                                >
                                  <X className='h-4 w-4 mr-1' /> Reject
                                </Button>
                              </div>
                            ) : (
                              <span className='text-xs text-muted-foreground'>—</span>
                            )}
                          </TableCell>
                        </TableRow>
                      )
                    })
                  ) : (
                    <TableRow>
                      <TableCell colSpan={5} className='text-center py-12 text-muted-foreground'>
                        No transfer requests from POS.
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>

            {requestsMeta && requestsMeta.totalPages > 1 && (
              <div className='flex items-center justify-between'>
                <p className='text-sm text-muted-foreground'>
                  Page {requestsMeta.page} of {requestsMeta.totalPages} ({requestsMeta.total} total)
                </p>
                <div className='flex gap-2'>
                  <Button
                    variant='outline'
                    size='sm'
                    disabled={requestsPage <= 1}
                    onClick={() => setRequestsPage(p => Math.max(1, p - 1))}
                  >
                    <ChevronLeft className='h-4 w-4 mr-1' /> Previous
                  </Button>
                  <Button
                    variant='outline'
                    size='sm'
                    disabled={requestsPage >= requestsMeta.totalPages}
                    onClick={() => setRequestsPage(p => p + 1)}
                  >
                    Next <ChevronRight className='h-4 w-4 ml-1' />
                  </Button>
                </div>
              </div>
            )}
          </TabsContent>

          <TabsContent value='history' className='flex flex-col gap-4'>
            <div className="flex items-center gap-4 bg-muted/30 p-2 rounded-[4px] border">
              <div className="relative flex-1">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                <Input
                  placeholder="Search by transfer ID, product, location or note..."
                  className="pl-9 bg-background"
                  value={historySearchInput}
                  onChange={(e) => setHistorySearchInput(e.target.value)}
                />
              </div>
              <Select value={historyStatus} onValueChange={(v) => { setHistoryStatus(v); setHistoryPage(1) }}>
                <SelectTrigger className="w-[180px] bg-background">
                  <SelectValue placeholder="Status" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Statuses</SelectItem>
                  <SelectItem value="completed">Completed</SelectItem>
                  <SelectItem value="transit">In Transit</SelectItem>
                  <SelectItem value="partial">Partial failure</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="rounded-[4px] border bg-card">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Transfer ID</TableHead>
                    <TableHead>Route</TableHead>
                    <TableHead>Items</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Date</TableHead>
                    <TableHead>Initiated By</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {historyLoading ? (
                    <TableRow>
                      <TableCell colSpan={7} className="text-center py-8">
                        <EcoMateLoader size="md" className="mx-auto" />
                      </TableCell>
                    </TableRow>
                  ) : historyError ? (
                    <TableRow>
                      <TableCell colSpan={7} className="text-center py-8 text-destructive">
                        Failed to load transfers. {(historyErrorObj as any)?.response?.data?.message || (historyErrorObj as Error)?.message || 'Unknown error'}
                      </TableCell>
                    </TableRow>
                  ) : transfers.length ? (
                    transfers.map((t) => {
                      const meta = HISTORY_STATUS_META[t.status] ?? { label: t.status, className: '' }
                      return (
                        <TableRow key={t.id}>
                          <TableCell className="font-medium font-mono text-xs">#{t.id.slice(0, 8)}</TableCell>
                          <TableCell>
                            <div className="flex items-center gap-1.5 text-sm whitespace-nowrap">
                              <span className="font-medium">{t.source.name}</span>
                              <ArrowRight className="h-3.5 w-3.5 text-muted-foreground" />
                              <span className="font-medium">{t.destination.name}</span>
                            </div>
                          </TableCell>
                          <TableCell>
                            <div className="space-y-0.5 max-w-[280px]">
                              {t.items.slice(0, 3).map((it, idx) => (
                                <div key={idx} className="text-xs leading-tight">
                                  <span className="font-medium">{it.productName}</span>
                                  {it.variantLabel && <span className="text-muted-foreground"> · {it.variantLabel}</span>}
                                  <span className="font-bold ml-1">×{it.quantity}</span>
                                </div>
                              ))}
                              {t.items.length > 3 && (
                                <div className="text-[11px] text-muted-foreground">+{t.items.length - 3} more</div>
                              )}
                            </div>
                          </TableCell>
                          <TableCell>
                            <Badge variant="outline" className={`text-xs ${meta.className}`}>{meta.label}</Badge>
                          </TableCell>
                          <TableCell className="text-sm text-muted-foreground">{new Date(t.createdAt).toLocaleString('en-US', { timeZone: 'Asia/Dhaka' })}</TableCell>
                          <TableCell>
                            {t.initiatedBy && t.initiatedBy.toLowerCase() !== 'system' ? (
                              <UserBadge email={t.initiatedBy} showEmail={false} size="sm" />
                            ) : (
                              <Badge variant="secondary" className="text-[10px] h-4">System</Badge>
                            )}
                          </TableCell>
                          <TableCell className="text-right">
                            <Button variant="ghost" size="sm" onClick={() => setViewTransfer(t)}>
                              <Eye className="h-4 w-4 mr-2" /> View
                            </Button>
                          </TableCell>
                        </TableRow>
                      )
                    })
                  ) : (
                    <TableRow>
                      <TableCell colSpan={7} className="text-center py-12 text-muted-foreground">
                        {historySearchInput || historyStatus !== 'all'
                          ? 'No transfers match your filters.'
                          : 'No transfers yet. Create your first transfer.'}
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>

            {historyRes?.meta && historyRes.meta.totalPages > 1 && (
              <div className="flex items-center justify-between">
                <p className="text-sm text-muted-foreground">
                  Page {historyRes.meta.page} of {historyRes.meta.totalPages} ({historyRes.meta.total} total)
                </p>
                <div className="flex gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={historyPage <= 1}
                    onClick={() => setHistoryPage(p => Math.max(1, p - 1))}
                  >
                    <ChevronLeft className="h-4 w-4 mr-1" /> Previous
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={historyPage >= historyRes.meta.totalPages}
                    onClick={() => setHistoryPage(p => p + 1)}
                  >
                    Next <ChevronRight className="h-4 w-4 ml-1" />
                  </Button>
                </div>
              </div>
            )}
          </TabsContent>
        </Tabs>

      <Dialog open={!!viewTransfer} onOpenChange={(v) => { if (!v) setViewTransfer(null) }}>
        <DialogContent className="sm:max-w-[760px] max-h-[88vh] overflow-y-auto">
          {viewTransfer && (() => {
            const meta = HISTORY_STATUS_META[viewTransfer.status] ?? { label: viewTransfer.status, className: '' }
            return (
              <>
                <DialogHeader>
                  <DialogTitle className="flex items-center gap-2">
                    <span className="font-mono">#{viewTransfer.id.slice(0, 8)}</span>
                    <Badge variant="outline" className={`text-xs ${meta.className}`}>{meta.label}</Badge>
                    {viewTransfer.kind === 'REQUEST' && (
                      <Badge variant="secondary" className="text-[10px]">POS request</Badge>
                    )}
                  </DialogTitle>
                  <DialogDescription className="flex items-center gap-1.5 text-sm">
                    <span className="font-medium text-foreground">{viewTransfer.source.name}</span>
                    <ArrowRight className="h-3.5 w-3.5" />
                    <span className="font-medium text-foreground">{viewTransfer.destination.name}</span>
                    <span className="text-muted-foreground">· {new Date(viewTransfer.createdAt).toLocaleString('en-US', { timeZone: 'Asia/Dhaka' })}</span>
                  </DialogDescription>
                </DialogHeader>

                <div className="grid grid-cols-2 gap-4 text-sm">
                  <div>
                    <span className="text-muted-foreground text-xs">Initiated by</span>
                    <div className="font-medium">{viewTransfer.initiatedBy}</div>
                  </div>
                  <div>
                    <span className="text-muted-foreground text-xs">Completed</span>
                    <div className="font-medium">
                      {viewTransfer.completedAt ? new Date(viewTransfer.completedAt).toLocaleString('en-US', { timeZone: 'Asia/Dhaka' }) : '—'}
                    </div>
                  </div>
                </div>

                {viewTransfer.notes && (
                  <div className="rounded-[4px] bg-muted/40 p-2.5 text-xs text-muted-foreground">
                    {viewTransfer.notes}
                  </div>
                )}

                <div>
                  <h4 className="text-xs font-bold uppercase tracking-wide text-muted-foreground mb-1.5">
                    Items moved
                  </h4>
                  <div className="rounded-[4px] border">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Product</TableHead>
                          <TableHead>Variant</TableHead>
                          <TableHead className="text-right">Qty</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {viewTransfer.items.map((it, i) => (
                          <TableRow key={`${it.productId}-${it.variantId ?? 'base'}-${i}`}>
                            <TableCell className="text-sm font-medium">
                              {it.productName}
                              {it.productSku && (
                                <span className="ml-1.5 text-[10px] font-mono text-muted-foreground">{it.productSku}</span>
                              )}
                            </TableCell>
                            <TableCell className="text-sm text-muted-foreground">
                              {it.variantLabel || '—'}
                            </TableCell>
                            <TableCell className="text-sm text-right font-bold">×{it.quantity}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                </div>

                <div>
                  <h4 className="text-xs font-bold uppercase tracking-wide text-muted-foreground mb-1.5">
                    Stock movements ({viewTransfer.movements.length})
                  </h4>
                  <div className="rounded-[4px] border">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Location</TableHead>
                          <TableHead>Movement</TableHead>
                          <TableHead>Qty</TableHead>
                          <TableHead>Before → After</TableHead>
                          <TableHead>By</TableHead>
                          <TableHead>When</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {viewTransfer.movements.map((m) => (
                          <TableRow key={m.ledgerId}>
                            <TableCell className="text-sm font-medium">{m.warehouse?.name ?? '—'}</TableCell>
                            <TableCell>
                              <Badge
                                variant="outline"
                                className={m.direction === 'IN'
                                  ? 'text-success border-success-border'
                                  : 'text-muted-foreground'}
                              >
                                {m.direction === 'IN' ? 'Received (in)' : 'Shipped (out)'}
                              </Badge>
                            </TableCell>
                            <TableCell className={`text-sm font-bold ${m.direction === 'IN' ? 'text-success' : 'text-danger'}`}>
                              {m.direction === 'IN' ? '+' : '-'}{m.quantity}
                            </TableCell>
                            <TableCell className="text-xs text-muted-foreground">
                              {m.stockBefore} → {m.stockAfter}
                            </TableCell>
                            <TableCell className="text-xs">{m.performedBy}</TableCell>
                            <TableCell className="text-xs text-muted-foreground">
                              {new Date(m.performedAt).toLocaleString('en-US', { timeZone: 'Asia/Dhaka' })}
                            </TableCell>
                          </TableRow>
                        ))}
                        {viewTransfer.movements.length === 0 && (
                          <TableRow>
                            <TableCell colSpan={6} className="text-center text-sm text-muted-foreground py-4">
                              No stock movement recorded yet.
                            </TableCell>
                          </TableRow>
                        )}
                      </TableBody>
                    </Table>
                  </div>
                </div>
              </>
            )
          })()}
        </DialogContent>
      </Dialog>
      </Main>

      <Dialog open={newTransferOpen} onOpenChange={(v) => { if (!v) { setNewTransferOpen(false); resetForm() } }}>
        <DialogContent className="w-[calc(100vw-2rem)] sm:max-w-[600px] max-h-[calc(100vh-2rem)] overflow-y-auto p-4 sm:p-6">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base sm:text-lg">
              <Truck className="h-5 w-5 shrink-0" /> Initiate Stock Transfer
            </DialogTitle>
            <DialogDescription className="text-xs sm:text-sm">
              Select source and destination locations to begin transferring physical stock.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 sm:gap-6 py-2 sm:py-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>Source Warehouse</Label>
                <Select value={formSource} onValueChange={(v) => { setFormSource(v); setFormSourceBin('') }}>
                  <SelectTrigger>
                    <SelectValue placeholder="Select source" />
                  </SelectTrigger>
                  <SelectContent>
                    {warehouseList.map(w => (
                      <SelectItem key={w.id} value={w.id}>{w.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {formSource && sourceBins && sourceBins.length > 0 && (
                  <Select value={formSourceBin || 'auto'} onValueChange={(v) => setFormSourceBin(v === 'auto' ? '' : v)}>
                    <SelectTrigger className="h-8 text-xs"><SelectValue placeholder="Source bin (auto if empty)" /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="auto">Auto (LRU oldest bin)</SelectItem>
                      {sourceBins.map((b: any) => (
                        <SelectItem key={b.id} value={b.id}>{b.code}{b.zone?.name ? ` (${b.zone.name})` : ''}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </div>
              <div className="space-y-2">
                <Label>Destination Warehouse</Label>
                <Select value={formDest} onValueChange={(v) => { setFormDest(v); setFormDestBin('') }}>
                  <SelectTrigger>
                    <SelectValue placeholder="Select destination" />
                  </SelectTrigger>
                  <SelectContent>
                    {warehouseList.map(w => (
                      <SelectItem key={w.id} value={w.id}>{w.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {formDest && destBins && destBins.length > 0 && (
                  <Select value={formDestBin || 'none'} onValueChange={(v) => setFormDestBin(v === 'none' ? '' : v)}>
                    <SelectTrigger className="h-8 text-xs"><SelectValue placeholder="Dest bin (unassigned if empty)" /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">Unassigned</SelectItem>
                      {destBins.map((b: any) => (
                        <SelectItem key={b.id} value={b.id}>{b.code}{b.zone?.name ? ` (${b.zone.name})` : ''}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </div>
            </div>

            <ProductSkuCombobox
              selected={selectedProduct}
              warehouseId={formSource}
              onSelect={(row) => {
                setSelectedProduct(row)
                // The lookup is variant-level, so the variant is decided HERE,
                // in one step, instead of by a second dropdown that could be
                // left unset (which would have transferred product-level stock).
                setSelectedVariantId(row?.variantId ?? '')
              }}
            />

            <div className="space-y-2">
              <Label>Quantity</Label>
              <Input
                type="number"
                min="1"
                value={quantity}
                onChange={e => setQuantity(e.target.value)}
                placeholder="e.g. 50"
              />
            </div>

            <div className="space-y-2">
              <Label>Reference Note</Label>
              <Input
                value={notes}
                onChange={e => setNotes(e.target.value)}
                placeholder="e.g. Weekly restock for retail"
              />
            </div>

            <div className="space-y-2">
              <Label>Stock Impact Preview</Label>
              <div className="rounded-[4px] border bg-muted/20 p-3 sm:p-4 space-y-3">
                {selectedProduct ? (
                  <>
                    <div className="flex items-center justify-between text-sm">
                      <div className="font-medium">
                        {selectedProduct.productName}
                        {selectedProduct.variantName && (
                          <span className="font-normal text-muted-foreground"> — {selectedProduct.variantName}</span>
                        )}
                        {selectedProduct.sku && (
                          <span className="ml-1.5 text-[10px] font-mono text-muted-foreground">{selectedProduct.sku}</span>
                        )}
                      </div>
                      <Badge variant="outline">Qty: {quantity || '0'}</Badge>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
                      <div className="space-y-1">
                        <div className="text-xs text-muted-foreground">{formSource ? warehouseNameById(formSource) : 'Source'} (Source)</div>
                        <div className="flex items-center gap-2 text-sm font-medium">
                          <ArrowRight className="h-3 w-3 text-danger" /> <span className="text-danger">-{quantity || '0'} Units</span>
                        </div>
                      </div>
                      <div className="space-y-1">
                        <div className="text-xs text-muted-foreground">{formDest ? warehouseNameById(formDest) : 'Destination'} (Destination)</div>
                        <div className="flex items-center gap-2 text-sm font-medium">
                          <ArrowRight className="h-3 w-3 text-green-500" /> <span className="text-success">+{quantity || '0'} Units</span>
                        </div>
                      </div>
                    </div>
                  </>
                ) : (
                  <p className="text-sm text-muted-foreground text-center py-4">Select a product to see stock impact preview.</p>
                )}
                <div className="flex items-start gap-2 mt-2 text-xs text-warning bg-warning-soft dark:bg-amber-950/20 p-2 rounded">
                  <AlertCircle className="h-4 w-4 shrink-0" />
                  <p>Stock moves <strong>immediately</strong>: the quantity is deducted from the source and added at the destination in a single transaction — there is no separate receive step.</p>
                </div>
              </div>
            </div>
          </div>
          <DialogFooter className="flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="outline" className="w-full sm:w-auto cursor-pointer" onClick={() => { setNewTransferOpen(false); resetForm() }}>Cancel</Button>
            <Button className="w-full sm:w-auto cursor-pointer" onClick={handleCreateTransfer} disabled={createTransferMut.isPending}>
              {createTransferMut.isPending && <EcoMateLoader size="sm" className="text-white dark:text-white mr-2" />}
              Confirm & Dispatch Transfer
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!decision}
        onOpenChange={(v) => { if (!v) { setDecision(null); setRejectReason('') } }}
      >
        <DialogContent className='sm:max-w-[480px]'>
          <DialogHeader>
            <DialogTitle className='flex items-center gap-2'>
              {decision?.mode === 'approve' ? <Send className='h-5 w-5' /> : <AlertCircle className='h-5 w-5' />}
              {decision?.mode === 'approve' ? 'Approve transfer request' : 'Reject transfer request'}
            </DialogTitle>
            <DialogDescription>
              {decision?.mode === 'approve'
                ? 'Stock moves immediately from the source location to the showroom.'
                : 'The request is closed. No stock moves.'}
            </DialogDescription>
          </DialogHeader>

          {decision && (
            <div className='space-y-4 py-2'>
              <div className='rounded-[4px] border bg-muted/20 p-3 space-y-2 text-sm'>
                <div className='flex items-center gap-2'>
                  <span className='font-medium'>{decision.request.sourceWarehouse?.name}</span>
                  <ArrowRight className='h-3 w-3 text-muted-foreground' />
                  <span>{decision.request.destWarehouse?.name}</span>
                </div>
                {decision.request.items.map((item) => (
                  <div key={item.id} className='flex items-center justify-between'>
                    <span>{item.product?.name ?? item.productId}</span>
                    <Badge variant='outline'>×{item.quantity}</Badge>
                  </div>
                ))}
              </div>

              {decision.mode === 'reject' && (
                <div className='space-y-2'>
                  <Label>Reason (optional)</Label>
                  <Textarea
                    value={rejectReason}
                    onChange={(e) => setRejectReason(e.target.value)}
                    placeholder='Why is this request being rejected?'
                    rows={3}
                  />
                </div>
              )}
            </div>
          )}

          <DialogFooter>
            <Button
              variant='outline'
              onClick={() => { setDecision(null); setRejectReason('') }}
              disabled={decideMut.isPending}
            >
              Cancel
            </Button>
            <Button
              variant={decision?.mode === 'approve' ? 'default' : 'destructive'}
              disabled={!decision || decideMut.isPending}
              onClick={() => {
                if (decision) {
                  decideMut.mutate({
                    id: decision.request.id,
                    mode: decision.mode,
                    reason: rejectReason,
                  })
                }
              }}
            >
              {decideMut.isPending && <EcoMateLoader size="sm" className="text-white dark:text-white mr-2" />}
              {decision?.mode === 'approve' ? 'Approve & move stock' : 'Reject request'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
