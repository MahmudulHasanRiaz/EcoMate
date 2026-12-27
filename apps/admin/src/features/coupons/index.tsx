import { useState } from 'react'
import { PageInfo } from '@/components/page-info'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { apiClient } from '@/lib/api-client'
import { SearchableSelect } from '@/components/ui/searchable-select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Discounts } from './discounts'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { GlobalSearchBar } from '@/components/global-search-bar'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Download, Plus, Pencil, Trash2, Percent, Eye } from 'lucide-react'
import { bulkToggleTargets, couponTogglePayload, validateCouponForm } from './coupon-logic'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { classifyApiError } from '@/lib/api-error'
import { useEntitlementsStore } from '@/stores/entitlements-store'
import { downloadCsv, toCsv } from '@/lib/csv'
import { useNewParam } from '@/lib/use-new-param'
import { formatDateTime, formatMoney } from '@/lib/format'
import { Checkbox } from '@/components/ui/checkbox'
import { Switch } from '@/components/ui/switch'

export const DISCOUNT_CAMPAIGNS_FEATURE = 'admin_discount_campaigns'

const couponsApi = {
  list: () => apiClient.get('/coupons'),
  create: (d: Record<string, unknown>) => apiClient.post('/coupons', d),
  update: (id: string, d: Record<string, unknown>) => apiClient.put(`/coupons/${id}`, d),
  delete: (id: string) => apiClient.delete(`/coupons/${id}`),
  usage: (id: string, page = 1) => apiClient.get(`/coupons/${id}/usage`, { params: { page, perPage: 10 } }),
}

export function Coupons() {
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState<Record<string, unknown> | null>(null)
  const [usageOpen, setUsageOpen] = useState(false)
  const [usageCoupon, setUsageCoupon] = useState<Record<string, unknown> | null>(null)
  const [usagePage, setUsagePage] = useState(1)
  const [form, setForm] = useState({ code: '', type: 'flat', value: '', minOrderValue: '', maxUses: '', maxUsesPerCustomer: '', percentageCap: '', startsAt: '', expiresAt: '', isActive: true })
  const [tab, setTab] = useState('coupons')
  const hasFeature = useEntitlementsStore((s) => s.hasFeature)
  // Discount Campaigns is a paid micro add-on; Coupons are base unlock.
  const canUseDiscountCampaigns = hasFeature(DISCOUNT_CAMPAIGNS_FEATURE)
  const [deleteTarget, setDeleteTarget] = useState<Record<string, unknown> | null>(null)
  const [selected, setSelected] = useState<string[]>([])
  const [formError, setFormError] = useState('')
  const [initialForm, setInitialForm] = useState<typeof form | null>(null)
  const [discardOpen, setDiscardOpen] = useState(false)

  const { data: coupons, isLoading, isError, error, refetch } = useQuery({ queryKey: ['coupons'], queryFn: () => couponsApi.list().then(r => r.data) })
  // Command-palette "New coupon" deep link (?new=1).
  useNewParam(() => { resetForm(); setEditing(null); setOpen(true) })

  const { data: usageData, isError: usageIsError, error: usageError, refetch: refetchUsage } = useQuery({
    queryKey: ['coupon-usage', usageCoupon?.id, usagePage],
    queryFn: () => couponsApi.usage(usageCoupon?.id as string, usagePage).then(r => r.data),
    enabled: !!usageCoupon,
  })

  const saveMut = useMutation({
    mutationFn: (d: Record<string, unknown>) => editing ? couponsApi.update(editing['id'] as string, d) : couponsApi.create(d),
    onSuccess: async () => { await queryClient.invalidateQueries({ queryKey: ['coupons'] }); setOpen(false); setEditing(null); resetForm(); toast.success(editing ? 'Updated' : 'Created') },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Failed to save coupon'),
  })

  const deleteMut = useMutation({
    mutationFn: (id: string) => couponsApi.delete(id),
    onSuccess: async () => { await queryClient.invalidateQueries({ queryKey: ['coupons'] }); setDeleteTarget(null); toast.success('Deleted') },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Failed to delete coupon'),
  })

  // One-click row/bulk activate-deactivate (was: edit dialog only, and
  // the coupons list form had no isActive field at all — AUDITTESTB
  // could not be deactivated). Pending-disable = double-submit guard.
  const toggleMut = useMutation({
    mutationFn: (targets: Array<Record<string, unknown>>) =>
      Promise.all(targets.map((c) => couponsApi.update(c['id'] as string, couponTogglePayload(c, !c['isActive'])))),
    onSuccess: async (_d, targets) => {
      await queryClient.invalidateQueries({ queryKey: ['coupons'] })
      setSelected([])
      toast.success(targets.length === 1 ? (targets[0]['isActive'] ? 'Deactivated' : 'Activated') : `Updated ${targets.length} coupons`)
    },
    onError: (e: any) => { queryClient.invalidateQueries({ queryKey: ['coupons'] }); toast.error(e.response?.data?.message || 'Failed to update coupon') },
  })
  const bulkToggle = (isActive: boolean) => {
    if (toggleMut.isPending) return
    const targets = bulkToggleTargets(list, selected, isActive)
    if (!targets.length) { toast.info(isActive ? 'Selected coupons are already active' : 'Selected coupons are already inactive'); return }
    toggleMut.mutate(targets.map((c) => ({ ...c, isActive: !isActive })))
  }
  const isDirty = initialForm !== null && JSON.stringify(form) !== JSON.stringify(initialForm)
  const requestClose = () => {
    if (saveMut.isPending) return
    if (isDirty) { setDiscardOpen(true); return }
    setOpen(false); setEditing(null)
  }

  const resetForm = () => {
    const blank = { code: '', type: 'flat', value: '', minOrderValue: '', maxUses: '', maxUsesPerCustomer: '', percentageCap: '', startsAt: '', expiresAt: '', isActive: true }
    setForm(blank)
    setInitialForm(blank)
    setFormError('')
  }

  const openEdit = (c: Record<string, unknown>) => {
    setEditing(c)
    setForm({
      code: c['code'] as string,
      type: c['type'] as string,
      value: String(c['value']),
      minOrderValue: c['minOrderValue'] ? String(c['minOrderValue']) : '',
      maxUses: c['maxUses'] ? String(c['maxUses']) : '',
      maxUsesPerCustomer: c['maxUsesPerCustomer'] ? String(c['maxUsesPerCustomer']) : '',
      percentageCap: c['percentageCap'] ? String(c['percentageCap']) : '',
      startsAt: c['startsAt'] ? (c['startsAt'] as string).slice(0, 16) : '',
      expiresAt: c['expiresAt'] ? (c['expiresAt'] as string).slice(0, 16) : '',
      isActive: c['isActive'] !== false,
    })
    setInitialForm({
      code: c['code'] as string, type: c['type'] as string, value: String(c['value']),
      minOrderValue: c['minOrderValue'] ? String(c['minOrderValue']) : '',
      maxUses: c['maxUses'] ? String(c['maxUses']) : '',
      maxUsesPerCustomer: c['maxUsesPerCustomer'] ? String(c['maxUsesPerCustomer']) : '',
      percentageCap: c['percentageCap'] ? String(c['percentageCap']) : '',
      startsAt: c['startsAt'] ? (c['startsAt'] as string).slice(0, 16) : '',
      expiresAt: c['expiresAt'] ? (c['expiresAt'] as string).slice(0, 16) : '',
      isActive: c['isActive'] !== false,
    })
    setFormError('')
    setOpen(true)
  }

  const openUsage = (c: Record<string, unknown>) => {
    setUsageCoupon(c)
    setUsagePage(1)
    setUsageOpen(true)
  }

  const list = Array.isArray(coupons) ? coupons : (coupons as { data?: unknown[] })?.data || []

  return (
    <>
      <Header fixed><GlobalSearchBar className='me-auto' /><ThemeSwitch /><ProfileDropdown /></Header>
      <Main className='flex flex-1 flex-col gap-6'>
        <div className='flex items-end justify-between'>
          <h2 className='flex items-center gap-2 text-2xl font-bold tracking-tight'>Coupons & Discounts<PageInfo text='Coupon codes and automatic campaign discounts.' /></h2>
          {tab === 'coupons' && (
            <div className='flex gap-2'>
              <Button variant='outline' size='sm' disabled={list.length === 0}
                onClick={() => {
                  const rows = selected.length ? list.filter((c: Record<string, unknown>) => selected.includes(c['id'] as string)) : list
                  downloadCsv('coupons.csv', toCsv(
                    ['Code', 'Type', 'Value', 'Min Order', 'Max Uses', 'Per Customer', 'Active'],
                    rows.map((c: Record<string, unknown>) => [c['code'] as string, c['type'] as string, c['value'] as number,
                      (c['minOrderValue'] as number) ?? '', (c['maxUses'] as number) ?? '',
                      (c['maxUsesPerCustomer'] as number) ?? '', c['isActive'] ? 'yes' : 'no']),
                  ))
                }}>
                <Download className='h-4 w-4 mr-1' aria-hidden /> Export
              </Button>
              <Button size='sm' onClick={() => { resetForm(); setEditing(null); setOpen(true) }}><Plus className='h-4 w-4 mr-1' /> Add Coupon</Button>
            </div>
          )}
        </div>
        <Tabs value={tab} onValueChange={setTab}>
          {canUseDiscountCampaigns && (
            <TabsList>
              <TabsTrigger value='coupons'>Coupons</TabsTrigger>
              <TabsTrigger value='discounts'>Automatic Discounts</TabsTrigger>
            </TabsList>
          )}
          <TabsContent value='coupons'>
        {isError && !!coupons && (
          <div className='mb-2 flex items-center justify-between gap-3 rounded-[4px] border border-destructive/40 bg-destructive/5 px-3 py-2'>
            <p className='text-sm text-destructive'>{classifyApiError(error).message} Showing stale data.</p>
            <Button variant='outline' size='sm' onClick={() => refetch()}>Retry</Button>
          </div>
        )}
        {selected.length > 0 && (
          <div className='mb-2 flex items-center gap-2 rounded-[4px] border border-border/60 bg-muted/30 px-3 py-2'>
            <span className='text-xs text-muted-foreground'>{selected.length} selected</span>
            <Button variant='outline' size='sm' className='h-7 text-xs' disabled={toggleMut.isPending} onClick={() => bulkToggle(true)}>Activate</Button>
            <Button variant='outline' size='sm' className='h-7 text-xs' disabled={toggleMut.isPending} onClick={() => bulkToggle(false)}>Deactivate</Button>
            <Button variant='ghost' size='sm' className='h-7 text-xs' aria-label='Clear selection' onClick={() => setSelected([])}>Clear</Button>
          </div>
        )}
        <Card><CardContent className='p-0'>
          <Table>
            <TableHeader><TableRow><TableHead className='w-10'>
              <Checkbox aria-label='Select all coupons' checked={list.length > 0 && selected.length === list.length}
                onCheckedChange={() => setSelected(selected.length === list.length ? [] : list.map((c: Record<string, unknown>) => c['id'] as string))} />
            </TableHead><TableHead>Code</TableHead><TableHead>Type</TableHead><TableHead>Value</TableHead><TableHead>Min Order</TableHead><TableHead>Usage</TableHead><TableHead>Per Customer</TableHead><TableHead>Active</TableHead><TableHead></TableHead></TableRow></TableHeader>
            <TableBody>
              {isLoading ? <TableRow><TableCell colSpan={9} className='text-center py-8'><EcoMateLoader size='md' className='mx-auto' /></TableCell></TableRow> :
               isError && !coupons ? <TableRow><TableCell colSpan={9} className='text-center py-8'>
                  <p className='text-sm text-destructive mb-2'>{classifyApiError(error).message}</p>
                  <Button variant='outline' size='sm' onClick={() => refetch()}>Retry</Button>
                </TableCell></TableRow> :
               list.length ? list.map((c: Record<string, unknown>) => (
                <TableRow key={c['id'] as string}>
                  <TableCell>
                    <Checkbox aria-label={`Select coupon ${c['code'] as string}`} checked={selected.includes(c['id'] as string)}
                      onCheckedChange={() => setSelected((prev) => prev.includes(c['id'] as string) ? prev.filter((i) => i !== c['id']) : [...prev, c['id'] as string])} />
                  </TableCell>
                  <TableCell className='font-mono font-medium'>{c['code'] as string}</TableCell>
                  <TableCell><Badge variant='outline'>{c['type'] === 'percentage' ? <><Percent className='h-3 w-3' /> Percentage</> : 'Flat ৳'}</Badge></TableCell>
                  <TableCell>{c['type'] === 'percentage' ? `${c['value']}%` : formatMoney(Number(c['value']))}</TableCell>
                  <TableCell>{c['minOrderValue'] ? formatMoney(Number(c['minOrderValue'])) : '—'}</TableCell>
                  <TableCell>{(c as any)._count?.usages ?? c['usedCount']}{c['maxUses'] ? ` / ${c['maxUses']}` : ''}</TableCell>
                  <TableCell>{(c['maxUsesPerCustomer'] as number | null) ?? '—'}</TableCell>
                  <TableCell>
                    <span className='inline-flex items-center gap-2'>
                      <Switch checked={!!c['isActive']} disabled={toggleMut.isPending}
                        aria-label={`${c['isActive'] ? 'Deactivate' : 'Activate'} coupon ${c['code'] as string}`}
                        onCheckedChange={() => toggleMut.mutate([c as Record<string, unknown>])} />
                      <span className='text-xs'>{c['isActive'] ? 'Active' : 'Inactive'}</span>
                    </span>
                  </TableCell>
                  <TableCell className='flex gap-1'>
                    <Button variant='ghost' size='icon' className='h-7 w-7' onClick={() => openUsage(c as Record<string, unknown>)} title='View usage' aria-label='View usage'><Eye className='h-3.5 w-3.5' /></Button>
                    <Button variant='ghost' size='icon' className='h-7 w-7' onClick={() => openEdit(c as Record<string, unknown>)} title='Edit' aria-label='Edit coupon'><Pencil className='h-3.5 w-3.5' /></Button>
                    <Button variant='ghost' size='icon' className='h-7 w-7' onClick={() => setDeleteTarget(c as Record<string, unknown>)} title='Delete' aria-label='Delete coupon'><Trash2 className='h-3.5 w-3.5 text-destructive' /></Button>
                  </TableCell>
                </TableRow>
              )) : <TableRow><TableCell colSpan={9} className='text-center py-6 text-muted-foreground'>
                  <p className='text-sm'>No coupons yet.</p>
                  <Button variant='outline' size='sm' className='mt-2 h-8 text-xs' onClick={() => { resetForm(); setEditing(null); setOpen(true) }}>Add coupon</Button>
                </TableCell></TableRow>}
            </TableBody>
          </Table>
        </CardContent></Card>
          </TabsContent>
          {canUseDiscountCampaigns && (
            <TabsContent value='discounts'>
              <Discounts />
            </TabsContent>
          )}
        </Tabs>
      </Main>

      <Dialog open={open} onOpenChange={v => { if (!v) requestClose() }}>
        <DialogContent className='max-w-lg rounded-[6px]'>
          <DialogHeader><DialogTitle>{editing ? 'Edit Coupon' : 'New Coupon'}</DialogTitle></DialogHeader>
          <div className='space-y-3 py-2' data-coupon-form>
            <div><Label>Code <span aria-hidden className='text-destructive'>*</span></Label><Input aria-invalid={!form.code} value={form.code} onChange={e => setForm({ ...form, code: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '') })} placeholder='SUMMER2026' /></div>
            <div className='grid grid-cols-2 gap-3'>
              <div>
                <Label>Type</Label>
                <SearchableSelect
                  options={[
                    { id: 'flat', label: 'Flat (৳)' },
                    { id: 'percentage', label: 'Percentage (%)' },
                  ]}
                  value={form.type}
                  onChange={val => setForm({ ...form, type: val })}
                  placeholder='Select type...'
                />
              </div>
              <div><Label>Value <span aria-hidden className='text-destructive'>*</span></Label><Input type='number' value={form.value} onChange={e => setForm({ ...form, value: e.target.value })} placeholder={form.type === 'percentage' ? '15' : '200'} /></div>
            </div>
            <div className='grid grid-cols-2 gap-3'>
              <div><Label>Min Order Value</Label><Input type='number' value={form.minOrderValue} onChange={e => setForm({ ...form, minOrderValue: e.target.value })} placeholder='500' /></div>
              <div><Label>Max Uses</Label><Input type='number' value={form.maxUses} onChange={e => setForm({ ...form, maxUses: e.target.value })} placeholder='100' /></div>
            </div>
            <div className='grid grid-cols-2 gap-3'>
              <div><Label>Per-Customer Limit</Label><Input type='number' value={form.maxUsesPerCustomer} onChange={e => setForm({ ...form, maxUsesPerCustomer: e.target.value })} placeholder='1' /></div>
              <div><Label>Percentage Cap (৳)</Label><Input type='number' value={form.percentageCap} onChange={e => setForm({ ...form, percentageCap: e.target.value })} placeholder='500' disabled={form.type !== 'percentage'} /></div>
            </div>
            <div className='flex items-center justify-between'>
              <Label htmlFor='coupon-active'>Active</Label>
              <Switch id='coupon-active' aria-label='Active' checked={form.isActive} onCheckedChange={(v) => setForm({ ...form, isActive: v })} />
            </div>
            <div className='grid grid-cols-2 gap-3'>
              <div><Label>Starts At</Label><Input type='datetime-local' value={form.startsAt} onChange={e => setForm({ ...form, startsAt: e.target.value })} /></div>
              <div><Label>Expires At</Label><Input type='datetime-local' value={form.expiresAt} onChange={e => setForm({ ...form, expiresAt: e.target.value })} /></div>
            </div>
          </div>
          {formError && <p role='alert' className='text-xs text-destructive'>{formError}</p>}
          <DialogFooter>
            <Button variant='outline' disabled={saveMut.isPending} onClick={requestClose}>Cancel</Button>
            <Button onClick={() => {
              if (saveMut.isPending) return
              const missing = validateCouponForm(form)
              if (missing) {
                setFormError(missing)
                document.querySelector<HTMLElement>('[data-coupon-form] input')?.focus()
                return
              }
              setFormError('')
              saveMut.mutate({
                ...form,
                value: parseFloat(form.value) || 0,
                minOrderValue: form.minOrderValue ? parseFloat(form.minOrderValue) : undefined,
                maxUses: form.maxUses ? parseInt(form.maxUses) : undefined,
                maxUsesPerCustomer: form.maxUsesPerCustomer ? parseInt(form.maxUsesPerCustomer) : undefined,
                percentageCap: form.percentageCap ? parseFloat(form.percentageCap) : undefined,
              })
            }} disabled={saveMut.isPending || (initialForm !== null && JSON.stringify(form) === JSON.stringify(initialForm))}>{saveMut.isPending ? 'Saving…' : 'Save'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={usageOpen} onOpenChange={setUsageOpen}>
        <DialogContent className='max-w-2xl rounded-[6px]'>
          <DialogHeader><DialogTitle>Usage History — {usageCoupon?.code as string}</DialogTitle></DialogHeader>
          {usageData ? (
            <div className='space-y-3'>
              <Table>
                <TableHeader><TableRow><TableHead>Order</TableHead><TableHead>Date</TableHead><TableHead>Discount</TableHead></TableRow></TableHeader>
                <TableBody>
                  {usageData.data?.length ? usageData.data.map((u: Record<string, unknown>) => (
                    <TableRow key={u['id'] as string}>
                      <TableCell className='font-mono'>{(u['order'] as Record<string, unknown>)?.displayId as string}</TableCell>
                      <TableCell>{formatDateTime(u['usedAt'] as string)}</TableCell>
                      <TableCell>৳{u['discount'] as string}</TableCell>
                    </TableRow>
                  )) : <TableRow><TableCell colSpan={3} className='text-center py-4 text-muted-foreground'>No usage recorded</TableCell></TableRow>}
                </TableBody>
              </Table>
              {usageData.meta && (
                <div className='flex items-center justify-between text-sm text-muted-foreground'>
                  <span>Page {usageData.meta.page} of {usageData.meta.totalPages}</span>
                  <div className='flex gap-2'>
                    <Button variant='outline' size='sm' aria-label='Previous page' disabled={usagePage <= 1} onClick={() => setUsagePage(p => p - 1)}>Previous</Button>
                    <Button variant='outline' size='sm' aria-label='Next page' disabled={usagePage >= usageData.meta.totalPages} onClick={() => setUsagePage(p => p + 1)}>Next</Button>
                  </div>
                </div>
              )}
            </div>
          ) : usageIsError ? (
            <div className='py-8 text-center'>
              <p className='text-sm text-destructive mb-2'>{classifyApiError(usageError).message}</p>
              <Button variant='outline' size='sm' onClick={() => refetchUsage()}>Retry</Button>
            </div>
          ) : <div className='py-8 text-center'><EcoMateLoader size='md' className='mx-auto' /></div>}
          <DialogFooter>
            <Button variant='outline' onClick={() => setUsageOpen(false)}>Close</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={discardOpen}
        onOpenChange={() => setDiscardOpen(false)}
        title='Discard changes?'
        desc='This coupon has unsaved changes.'
        confirmText='Discard'
        destructive
        handleConfirm={() => { setDiscardOpen(false); setOpen(false); setEditing(null); resetForm() }}
      />
      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={() => setDeleteTarget(null)}
        title='Delete Coupon'
        desc={`Are you sure you want to delete coupon "${(deleteTarget?.['code'] as string) || ''}"? This action cannot be undone.`}
        confirmText='Delete'
        destructive
        isLoading={deleteMut.isPending}
        handleConfirm={() => deleteTarget && deleteMut.mutate(deleteTarget['id'] as string)}
      />
    </>
  )
}
