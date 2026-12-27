import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiClient } from '@/lib/api-client'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { GlobalSearchBar } from '@/components/global-search-bar'
import { ThemeSwitch } from '@/components/theme-switch'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Button } from '@/components/ui/button'
import { ChevronDown, ChevronRight, Gift } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { toast } from 'sonner'
import { referralsApi as settingsApi, type ReferralSettings } from './api'


import { EcoMateLoader } from '@/assets/ecomate-loader'
import { classifyApiError } from '@/lib/api-error'
const referralsApi = {
  list: (params?: { page?: number; perPage?: number }) =>
    apiClient.get('/referrals', { params }),
  getLeads: (id: string, params?: { page?: number; perPage?: number }) =>
    apiClient.get(`/referrals/${id}/leads`, { params }),
}

export function Referrals() {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [page, setPage] = useState(1)
  const perPage = 20

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['referrals', page],
    queryFn: () => referralsApi.list({ page, perPage }).then(r => r.data),
  })

  const list = Array.isArray(data) ? data : (data as { data?: unknown[] })?.data || []
  const meta = (data as { meta?: { total: number; page: number; perPage: number; totalPages: number } })?.meta

  const toggleExpand = (id: string) => {
    setExpanded(prev => ({ ...prev, [id]: !prev[id] }))
  }

  return (
    <>
      <Header fixed><GlobalSearchBar className='me-auto' /><ThemeSwitch /><ProfileDropdown /></Header>
      <Main className='flex flex-1 flex-col gap-6'>
        <div className='flex items-end justify-between'>
          <h2 className='text-2xl font-bold tracking-tight'>Referrals</h2>
        </div>
        {isError && !!data && (
          <div className='flex items-center justify-between gap-3 rounded-[4px] border border-destructive/40 bg-destructive/5 px-3 py-2'>
            <p className='text-sm text-destructive'>{classifyApiError(error).message} Showing stale data.</p>
            <Button variant='outline' size='sm' onClick={() => refetch()}>Retry</Button>
          </div>
        )}
        <ReferralSettingsCard />
        <Card><CardContent className='p-0'>
          <Table>
            <TableHeader><TableRow><TableHead></TableHead><TableHead>Referrer</TableHead><TableHead>Email</TableHead><TableHead>Code</TableHead><TableHead>Referrals</TableHead><TableHead>Reward</TableHead><TableHead>Status</TableHead></TableRow></TableHeader>
            <TableBody>
              {isLoading ? <TableRow><TableCell colSpan={7} className='text-center py-8'><EcoMateLoader size="md" className="mx-auto" /></TableCell></TableRow> :
               isError && !data ? <TableRow><TableCell colSpan={7} className='text-center py-8'>
                  <p className='text-sm text-destructive mb-2'>{classifyApiError(error).message}</p>
                  <Button variant='outline' size='sm' onClick={() => refetch()}>Retry</Button>
                </TableCell></TableRow> :
               list.length ? list.map((r: Record<string, unknown>) => (
                <ExpandedRow
                  key={r['id'] as string}
                  referral={r}
                  expanded={!!expanded[r['id'] as string]}
                  onToggle={() => toggleExpand(r['id'] as string)}
                />
              )) : <TableRow><TableCell colSpan={7} className='text-center py-8 text-muted-foreground'>No referrals yet</TableCell></TableRow>}
            </TableBody>
          </Table>
        </CardContent></Card>
        {meta && meta.totalPages > 1 && (
          <div className='flex items-center justify-center gap-2'>
            <Button variant='outline' size='sm' disabled={page <= 1} onClick={() => setPage(p => p - 1)}>Previous</Button>
            <span className='text-sm text-muted-foreground'>{`Page ${meta.page} of ${meta.totalPages}`}</span>
            <Button variant='outline' size='sm' disabled={page >= meta.totalPages} onClick={() => setPage(p => p + 1)}>Next</Button>
          </div>
        )}
      </Main>
    </>
  )
}

function ExpandedRow({ referral, expanded, onToggle }: { referral: Record<string, unknown>; expanded: boolean; onToggle: () => void }) {
  const ref = referral as { id: string; code: string; totalReferrals: number; totalReward: string; isActive: boolean; referrer: { id: string; firstName: string; lastName: string; email: string; phoneNumber: string } | null; _count: { leads: number } }

  const queryClient = useQueryClient()
  const toggleActive = useMutation({
    mutationFn: (isActive: boolean) => settingsApi.setActive(ref.id, isActive),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['referrals'] }),
    onError: () => toast.error('Could not update referral code'),
  })
  const convertLead = useMutation({
    mutationFn: (leadId: string) => settingsApi.convertLead(leadId),
    onSuccess: () => {
      toast.success('Reward issued')
      queryClient.invalidateQueries({ queryKey: ['referral-leads', ref.id] })
      queryClient.invalidateQueries({ queryKey: ['referrals'] })
    },
    onError: () => toast.error('Could not issue reward'),
  })
  const { data: leadsData, isLoading: leadsLoading, isError: leadsError, error: leadsErrorObj, refetch: refetchLeads } = useQuery({
    queryKey: ['referral-leads', ref.id],
    queryFn: () => referralsApi.getLeads(ref.id).then(r => r.data),
    enabled: expanded,
  })

  const leadsList = leadsData && (leadsData as { data?: unknown[] })?.data
    ? (leadsData as { data: unknown[] }).data
    : Array.isArray(leadsData) ? leadsData : []

  return (
    <>
      <TableRow className='cursor-pointer' onClick={onToggle}>
        <TableCell>{expanded ? <ChevronDown className='h-4 w-4' /> : <ChevronRight className='h-4 w-4' />}</TableCell>
        <TableCell className='font-medium'>
          {ref.referrer
            ? `${ref.referrer.firstName ?? ''} ${ref.referrer.lastName ?? ''}`.trim() || '—'
            : '—'}
        </TableCell>
        <TableCell>{ref.referrer?.email ?? '—'}</TableCell>
        <TableCell className='font-mono font-medium'>{ref.code}</TableCell>
        <TableCell>{ref.totalReferrals}</TableCell>
        <TableCell>৳{ref.totalReward}</TableCell>
        <TableCell onClick={(e) => e.stopPropagation()}><div className='flex items-center gap-2'><Badge className={ref.isActive ? 'bg-green-500' : ''}>{ref.isActive ? 'Active' : 'Inactive'}</Badge><Switch checked={ref.isActive} onCheckedChange={(v) => toggleActive.mutate(v)} aria-label='Referral code active' /></div></TableCell>
      </TableRow>
      {expanded && (
        <TableRow>
          <TableCell colSpan={7} className='p-0'>
            <div className='bg-muted/30 px-6 py-3'>
              <p className='text-sm font-medium mb-2'>Referral Leads</p>
              {leadsLoading ? (
                <EcoMateLoader size="sm" />
              ) : leadsError && !leadsData ? (
                <div className='flex flex-col items-start gap-2 py-1'>
                  <p className='text-sm text-destructive'>{classifyApiError(leadsErrorObj).message}</p>
                  <Button variant='outline' size='sm' onClick={() => refetchLeads()}>Retry</Button>
                </div>
              ) : leadsList.length ? (
                <div className='space-y-1'>
                  {leadsList.map((l: Record<string, unknown>) => (
                    <div key={l['id'] as string} className='flex items-center gap-3 text-sm'>
                      <span className='w-28 truncate font-medium'>{l['name'] as string || '—'}</span>
                      <span className='w-28 font-mono text-xs'>{l['phone'] as string}</span>
                      <Badge variant='outline' className={l['status'] === 'converted' ? 'bg-green-500/10 text-green-600' : l['status'] === 'expired' ? 'bg-red-500/10 text-red-600' : ''}>
                        {l['status'] as string}
                      </Badge>
                      {!!l['rewardGiven'] && <Gift className='h-3.5 w-3.5 text-green-500' />}
                      {l['status'] === 'pending' && (
                        <Button variant='outline' size='sm' disabled={convertLead.isPending} onClick={() => convertLead.mutate(l['id'] as string)}>Issue reward</Button>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <p className='text-sm text-muted-foreground'>No leads yet.</p>
              )}
            </div>
          </TableCell>
        </TableRow>
      )}
    </>
  )
}


const poishaToTaka = (poisha: number) => String(poisha / 100)
// Caps mirror the backend DTO (100,000 BDT reward / 1,000,000 BDT min order).
const MAX_REWARD_BDT = 100_000
const MAX_MIN_ORDER_BDT = 1_000_000

interface ReferralSettingsForm {
  enabled: boolean
  reward: string
  friendReward: string
  minOrder: string
  rewardTrigger: ReferralSettings['rewardTrigger']
}

const toForm = (s: ReferralSettings): ReferralSettingsForm => ({
  enabled: s.enabled,
  reward: poishaToTaka(s.rewardAmountPoisha),
  friendReward: poishaToTaka(s.friendRewardAmountPoisha),
  minOrder: poishaToTaka(s.minOrderPoisha),
  rewardTrigger: s.rewardTrigger ?? 'delivered',
})

/** BDT string -> integer poisha, or null when empty/invalid/over the cap. */
const takaToPoisha = (taka: string, maxBdt: number): number | null => {
  if (!/^\d+(\.\d{1,2})?$/.test(taka.trim())) return null
  const value = Math.round(Number(taka) * 100)
  return Number.isFinite(value) && value >= 0 && value <= maxBdt * 100 ? value : null
}

function ReferralSettingsCard() {
  const queryClient = useQueryClient()
  const { data } = useQuery({
    queryKey: ['referral-settings'],
    queryFn: () => settingsApi.getSettings().then((r) => r.data),
  })
  // Amounts are edited as strings so typing/clearing/decimals behave;
  // conversion to integer poisha happens once, on save.
  const [form, setForm] = useState<ReferralSettingsForm | null>(null)
  useEffect(() => { if (data && !form) setForm(toForm(data)) }, [data, form])
  const save = useMutation({
    mutationFn: (dto: ReferralSettings) => settingsApi.updateSettings(dto),
    onSuccess: (r) => {
      toast.success('Referral settings saved')
      // Resync from the server's stored values, never stale local state.
      if (r.data) setForm(toForm(r.data))
      queryClient.invalidateQueries({ queryKey: ['referral-settings'] })
    },
    onError: () => toast.error('Could not save referral settings'),
  })
  if (!form) return null
  const savedForm = data ? toForm(data) : null
  const isDirty = !!savedForm && JSON.stringify(form) !== JSON.stringify(savedForm)
  const amountInvalid = (key: 'reward' | 'friendReward' | 'minOrder', maxBdt: number) =>
    takaToPoisha(form[key], maxBdt) === null
  const handleSave = () => {
    const rewardAmountPoisha = takaToPoisha(form.reward, MAX_REWARD_BDT)
    const friendRewardAmountPoisha = takaToPoisha(form.friendReward, MAX_REWARD_BDT)
    const minOrderPoisha = takaToPoisha(form.minOrder, MAX_MIN_ORDER_BDT)
    if (rewardAmountPoisha === null || friendRewardAmountPoisha === null || minOrderPoisha === null) {
      toast.error(`Enter amounts between 0 and ${MAX_REWARD_BDT.toLocaleString()} BDT (minimum order up to ${MAX_MIN_ORDER_BDT.toLocaleString()} BDT). Use 0 for no reward.`)
      return
    }
    save.mutate({
      enabled: form.enabled,
      rewardAmountPoisha,
      friendRewardAmountPoisha,
      minOrderPoisha,
      rewardTrigger: form.rewardTrigger,
    })
  }
  const amountField = (
    label: string,
    key: 'reward' | 'friendReward' | 'minOrder',
    maxBdt: number,
  ) => (
    <div className='space-y-1'>
      <Label htmlFor={`referral-${key}`}>{label}</Label>
      <Input
        id={`referral-${key}`}
        type='number'
        min='0'
        max={maxBdt}
        step='0.01'
        value={form[key]}
        aria-invalid={amountInvalid(key, maxBdt)}
        onChange={(e) => setForm({ ...form, [key]: e.target.value })}
      />
      {amountInvalid(key, maxBdt) && (
        <p className='text-xs text-destructive'>Enter an amount between 0 and {maxBdt.toLocaleString()}.</p>
      )}
    </div>
  )
  return (
    <Card><CardContent className='p-4 space-y-4'>
      <div className='flex items-center justify-between gap-3'>
        <div>
          <p className='text-sm font-medium'>Referral program</p>
        </div>
        <Switch checked={form.enabled} onCheckedChange={(v) => setForm({ ...form, enabled: v })} aria-label='Referral program enabled' />
      </div>
      <div className='grid gap-3 sm:grid-cols-3'>
        {amountField('Referrer reward (BDT)', 'reward', MAX_REWARD_BDT)}
        {amountField('Friend reward (BDT)', 'friendReward', MAX_REWARD_BDT)}
        {amountField('Minimum order (BDT)', 'minOrder', MAX_MIN_ORDER_BDT)}
      </div>
      <div className='space-y-1 sm:max-w-xs'>
        <Label htmlFor='referral-rewardTrigger'>Issue reward when</Label>
        <Select
          value={form.rewardTrigger}
          onValueChange={(v: string) => setForm({ ...form, rewardTrigger: v as ReferralSettings['rewardTrigger'] })}
        >
          <SelectTrigger id='referral-rewardTrigger'><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value='delivered'>Order delivered (recommended)</SelectItem>
            <SelectItem value='placed'>Order placed</SelectItem>
          </SelectContent>
        </Select>
        <p className='text-xs text-muted-foreground'>Delivered is safer for cash on delivery: a placed order can still be refused or returned unpaid.</p>
      </div>
      {form.enabled &&
        takaToPoisha(form.reward, MAX_REWARD_BDT) === 0 &&
        takaToPoisha(form.friendReward, MAX_REWARD_BDT) === 0 && (
          <p className='text-xs text-amber-600 dark:text-amber-400' role='alert'>
            The program is on but both rewards are ৳0 — referrals will earn nothing.
          </p>
        )}
      <Button size='sm' disabled={save.isPending || !isDirty} onClick={handleSave}>Save settings</Button>
    </CardContent></Card>
  )
}
