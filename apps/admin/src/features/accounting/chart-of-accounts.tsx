import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Download, Plus, Pencil, Trash2, ChevronRight, ChevronDown, BookOpen, Lock, Unlock, Circle } from 'lucide-react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { accountingApi, type AccountResponse, type FinancialPeriodResponse } from './api'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { GlobalSearchBar } from '@/components/global-search-bar'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { SearchableSelect } from '@/components/ui/searchable-select'
import { Checkbox } from '@/components/ui/checkbox'
import { PageInfo } from '@/components/page-info'
import { useEntitlementsStore } from '@/stores/entitlements-store'
import { QueryError } from '@/components/query-error'
import { formatDate as formatDateLib } from '@/lib/format'
import { downloadCsv, toCsv } from '@/lib/csv'

function formatDate(dateStr: string) {
  return formatDateLib(dateStr)
}

/** Keep matching accounts and their ancestors; drop the rest of the tree. */
export function filterAccountTree(tree: AccountResponse[], q: string): AccountResponse[] {
  const needle = q.trim().toLowerCase()
  if (!needle) return tree
  const walk = (nodes: AccountResponse[]): AccountResponse[] =>
    nodes.flatMap((n) => {
      const children = n.children ? walk(n.children) : []
      const self = `${n.code} ${n.name} ${n.type}`.toLowerCase().includes(needle)
      return self || children.length ? [{ ...n, children }] : []
    })
  return walk(tree)
}

const typeBadgeClass: Record<string, 'info' | 'warning' | 'violet' | 'success' | 'danger'> = {
  asset: 'info',
  liability: 'warning',
  equity: 'violet',
  income: 'success',
  expense: 'danger',
}

function AccountTreeRow({
  account,
  depth,
  onEdit,
  onDelete,
  expanded,
  onToggle,
}: {
  account: AccountResponse
  depth: number
  onEdit: (a: AccountResponse) => void
  onDelete: (a: AccountResponse) => void
  expanded: Set<string>
  onToggle: (id: string) => void
}) {
  const hasChildren = account.children && account.children.length > 0
  const isExpanded = expanded.has(account.id)

  return (
    <>
      <tr className='border-b last:border-0 hover:bg-muted/50 transition-colors'>
        <td className='py-2 px-4 text-sm' style={{ paddingLeft: `${12 + depth * 24}px` }}>
          <div className='flex items-center gap-1'>
            {hasChildren ? (
              <button type='button' aria-label={isExpanded ? 'Collapse account' : 'Expand account'} aria-expanded={isExpanded} onClick={() => onToggle(account.id)} className='h-4 w-4 flex items-center justify-center'>
                {isExpanded ? <ChevronDown className='h-3.5 w-3.5' /> : <ChevronRight className='h-3.5 w-3.5' />}
              </button>
            ) : (
              <span className='h-4 w-4 flex items-center justify-center'><Circle className='h-2 w-2 text-muted-foreground' /></span>
            )}
            <span className='font-mono text-xs text-muted-foreground mr-1'>{account.code}</span>
            <span>{account.name}</span>
            {account.isGroup && <Badge variant='outline' className='ml-1 text-[10px] h-4 px-1'>Group</Badge>}
            {account.isSystem && <Badge variant='secondary' className='ml-1 text-[10px] h-4 px-1'>System</Badge>}
          </div>
        </td>
        <td className='py-2 px-4'>
          <Badge variant={typeBadgeClass[account.type] ?? 'secondary'}>
            {account.type.charAt(0).toUpperCase() + account.type.slice(1)}
          </Badge>
        </td>
        <td className='py-2 px-4'>
          {account.isActive ? (
            <Badge variant='success'>Active</Badge>
          ) : (
            <Badge variant='outline' className='text-muted-foreground'>Inactive</Badge>
          )}
        </td>
        <td className='py-2 px-4 text-right'>
          <div className='flex gap-1 justify-end'>
            <Button variant='ghost' size='icon' className='h-7 w-7' aria-label='Edit account' onClick={() => onEdit(account)}>
              <Pencil className='h-3.5 w-3.5' />
            </Button>
            {!account.isGroup && !account.isSystem && (
              <Button variant='ghost' size='icon' className='h-7 w-7' aria-label='Delete account' onClick={() => onDelete(account)}>
                <Trash2 className='h-3.5 w-3.5 text-destructive' />
              </Button>
            )}
          </div>
        </td>
      </tr>
      {hasChildren && isExpanded && account.children!.map(child => (
        <AccountTreeRow
          key={child.id}
          account={child}
          depth={depth + 1}
          onEdit={onEdit}
          onDelete={onDelete}
          expanded={expanded}
          onToggle={onToggle}
        />
      ))}
    </>
  )
}

export function ChartOfAccounts() {
  const queryClient = useQueryClient()
  const [accountDialogOpen, setAccountDialogOpen] = useState(false)
  const [periodDialogOpen, setPeriodDialogOpen] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<AccountResponse | null>(null)
  const [editingAccount, setEditingAccount] = useState<AccountResponse | null>(null)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [accountForm, setAccountForm] = useState({
    code: '',
    name: '',
    type: '',
    parentId: '',
    isGroup: false,
  })
  const [search, setSearch] = useState('')
  const [periodForm, setPeriodForm] = useState({
    name: '',
    startDate: '',
    endDate: '',
  })

  // Period edits are the admin_financial_periods add-on (backend
  // handler gate enforces the same); the period list itself stays
  // visible read-only under admin_accounting.
  const canEditPeriods = useEntitlementsStore((s) => s.hasFeature('admin_financial_periods'))

  const { data: accounts, isLoading: accountsLoading, isError, refetch } = useQuery({
    queryKey: ['accounts'],
    queryFn: () => accountingApi.getAccountTree().then(r => r.data),
  })

  const { data: periodsData, isLoading: periodsLoading } = useQuery({
    queryKey: ['periods'],
    queryFn: () => accountingApi.listFinancialPeriods({ perPage: 50 }).then(r => r.data),
  })

  const { data: flatAccounts, isLoading: flatAccountsLoading } = useQuery({
    queryKey: ['accounts-flat'],
    queryFn: () => accountingApi.listAllAccounts(),
  })

  const createAccountMut = useMutation({
    mutationFn: (d: Parameters<typeof accountingApi.createAccount>[0]) => accountingApi.createAccount(d),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['accounts'] })
      queryClient.invalidateQueries({ queryKey: ['accounts-flat'] })
      setAccountDialogOpen(false)
      resetAccountForm()
      toast.success('Account created')
    },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Error creating account'),
  })

  const updateAccountMut = useMutation({
    mutationFn: ({ id, d }: { id: string; d: Parameters<typeof accountingApi.updateAccount>[1] }) => accountingApi.updateAccount(id, d),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['accounts'] })
      queryClient.invalidateQueries({ queryKey: ['accounts-flat'] })
      setAccountDialogOpen(false)
      setEditingAccount(null)
      resetAccountForm()
      toast.success('Account updated')
    },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Error updating account'),
  })

  const deleteAccountMut = useMutation({
    mutationFn: (id: string) => accountingApi.deleteAccount(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['accounts'] })
      queryClient.invalidateQueries({ queryKey: ['accounts-flat'] })
      setDeleteTarget(null)
      toast.success('Account deleted')
    },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Error deleting account'),
  })

  const createPeriodMut = useMutation({
    mutationFn: (d: Parameters<typeof accountingApi.createFinancialPeriod>[0]) => accountingApi.createFinancialPeriod(d),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['periods'] })
      setPeriodDialogOpen(false)
      setPeriodForm({ name: '', startDate: '', endDate: '' })
      toast.success('Period created')
    },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Error creating period'),
  })

  const closePeriodMut = useMutation({
    mutationFn: (id: string) => accountingApi.closePeriod(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['periods'] })
      toast.success('Period closed')
    },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Error closing period'),
  })

  const openPeriodMut = useMutation({
    mutationFn: (id: string) => accountingApi.openPeriod(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['periods'] })
      toast.success('Period opened')
    },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Error opening period'),
  })

  function resetAccountForm() {
    setAccountForm({ code: '', name: '', type: '', parentId: '', isGroup: false })
  }

  function openCreateAccount() {
    resetAccountForm()
    setEditingAccount(null)
    setAccountDialogOpen(true)
  }

  function openEditAccount(account: AccountResponse) {
    setEditingAccount(account)
    setAccountForm({
      code: account.code,
      name: account.name,
      type: account.type,
      parentId: account.parentId || '',
      isGroup: account.isGroup,
    })
    setAccountDialogOpen(true)
  }

  function handleSaveAccount() {
    const payload = {
      code: accountForm.code,
      name: accountForm.name,
      type: accountForm.type,
      parentId: accountForm.parentId || null,
      isGroup: accountForm.isGroup,
    }
    if (editingAccount) {
      updateAccountMut.mutate({ id: editingAccount.id, d: payload })
    } else {
      createAccountMut.mutate(payload)
    }
  }

  function toggleExpanded(id: string) {
    setExpanded(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const accountTree = filterAccountTree(Array.isArray(accounts) ? accounts : [], search)
  const periods = Array.isArray(periodsData?.data) ? periodsData.data : []
  const flatAccountsList = Array.isArray(flatAccounts?.data) ? flatAccounts.data : []

  return (
    <>
      <Header fixed>
        <GlobalSearchBar className='me-auto' />
        <ThemeSwitch />
        <ProfileDropdown />
      </Header>

      <Main className='flex flex-1 flex-col gap-4 sm:gap-6'>
        {isError && <QueryError message='Failed to load accounts.' onRetry={() => refetch()} />}
        <div className='flex flex-wrap items-end justify-between gap-2'>
          <div className='flex items-center gap-1.5'>
            <h2 className='text-2xl font-bold tracking-tight'>Chart of Accounts</h2>
            </div>
          <div className='flex flex-wrap gap-2'>
            <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder='Search accounts…'
              aria-label='Search accounts' className='h-9 w-56 text-xs' />
            <Button size='sm' variant='outline' disabled={flatAccountsList.length === 0}
              onClick={() => downloadCsv('chart-of-accounts.csv', toCsv(
                ['Code', 'Name', 'Type', 'Group', 'Active'],
                flatAccountsList.map((a) => [a.code, a.name, a.type, a.isGroup ? 'yes' : 'no', a.isActive ? 'yes' : 'no']),
              ))}>
              <Download className='h-4 w-4 mr-1' aria-hidden /> Export
            </Button>
            <Button size='sm' onClick={openCreateAccount}>
              <Plus className='h-4 w-4 mr-1' /> Add Account
            </Button>
            {canEditPeriods && (
              <Button size='sm' variant='outline' onClick={() => setPeriodDialogOpen(true)}>
                <Plus className='h-4 w-4 mr-1' /> Create Period
              </Button>
            )}
          </div>
        </div>

        <Card>
          <CardHeader>
            <CardTitle className='text-lg'>Financial Periods</CardTitle>
          </CardHeader>
          <CardContent>
            {periodsLoading ? (
              <div className='flex justify-center py-6'>
                <EcoMateLoader size='md' />
              </div>
            ) : periods.length === 0 ? (
              <div className='flex flex-col items-center justify-center py-6 text-muted-foreground'>
                <BookOpen className='h-8 w-8 mb-2' />
                <p className='text-sm'>No financial periods yet</p>
              </div>
            ) : (
              <div className='grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3'>
                {periods.map(period => (
                  <div key={period.id} className='rounded-lg border p-3 space-y-2'>
                    <div className='flex items-center justify-between'>
                      <span className='font-medium text-sm'>{period.name}</span>
                      {period.isClosed ? (
                        <Badge variant='warning'>Closed</Badge>
                      ) : (
                        <Badge variant='success'>Open</Badge>
                      )}
                    </div>
                    <div className='text-xs text-muted-foreground'>
                      {formatDate(period.startDate)} — {formatDate(period.endDate)}
                    </div>
                    {canEditPeriods && (
                    <div className='flex gap-1 pt-1'>
                      {period.isClosed ? (
                        <Button variant='outline' size='sm' className='h-7 text-xs' onClick={() => openPeriodMut.mutate(period.id)} disabled={openPeriodMut.isPending}>
                          <Unlock className='h-3 w-3 mr-1' /> Open
                        </Button>
                      ) : (
                        <Button variant='outline' size='sm' className='h-7 text-xs' onClick={() => closePeriodMut.mutate(period.id)} disabled={closePeriodMut.isPending}>
                          <Lock className='h-3 w-3 mr-1' /> Close
                        </Button>
                      )}
                    </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className='text-lg'>Accounts</CardTitle>
          </CardHeader>
          <CardContent className='p-0'>
            {accountsLoading ? (
              <div className='flex justify-center py-8'>
                <EcoMateLoader size='md' />
              </div>
            ) : accountTree.length === 0 ? (
              <div className='flex flex-col items-center justify-center py-8 text-muted-foreground'>
                <BookOpen className='h-10 w-10 mb-2' />
                <p>No accounts yet</p>
              </div>
            ) : (
              <table className='w-full'>
                <thead>
                  <tr className='border-b bg-muted/50'>
                    <th className='text-left text-xs font-medium text-muted-foreground uppercase tracking-wider py-2 px-4'>Account</th>
                    <th className='text-left text-xs font-medium text-muted-foreground uppercase tracking-wider py-2 px-4'>Type</th>
                    <th className='text-left text-xs font-medium text-muted-foreground uppercase tracking-wider py-2 px-4'>Status</th>
                    <th className='text-right text-xs font-medium text-muted-foreground uppercase tracking-wider py-2 px-4 w-[100px]'></th>
                  </tr>
                </thead>
                <tbody>
                  {accountTree.map(account => (
                    <AccountTreeRow
                      key={account.id}
                      account={account}
                      depth={0}
                      onEdit={openEditAccount}
                      onDelete={setDeleteTarget}
                      expanded={expanded}
                      onToggle={toggleExpanded}
                    />
                  ))}
                </tbody>
              </table>
            )}
          </CardContent>
        </Card>
      </Main>

      <Dialog open={accountDialogOpen} onOpenChange={o => { if (!o) { setAccountDialogOpen(false); setEditingAccount(null) } }}>
        <DialogContent className='sm:max-w-[500px]'>
          <DialogHeader>
            <DialogTitle>{editingAccount ? 'Edit Account' : 'Add Account'}</DialogTitle>
          </DialogHeader>
          <div className='grid gap-4 py-4'>
            <div className='grid gap-2'>
              <Label>Code <span aria-hidden className='text-destructive'>*</span></Label>
              <Input
                value={accountForm.code}
                onChange={e => setAccountForm(f => ({ ...f, code: e.target.value }))}
                placeholder='1000'
              />
            </div>
            <div className='grid gap-2'>
              <Label>Name <span aria-hidden className='text-destructive'>*</span></Label>
              <Input
                value={accountForm.name}
                onChange={e => setAccountForm(f => ({ ...f, name: e.target.value }))}
                placeholder='Cash'
              />
            </div>
            <div className='grid gap-2'>
              <Label>Type <span aria-hidden className='text-destructive'>*</span></Label>
              <Select
                value={accountForm.type}
                onValueChange={v => setAccountForm(f => ({ ...f, type: v }))}
              >
                <SelectTrigger>
                  <SelectValue placeholder='Select type' />
                </SelectTrigger>
                <SelectContent>
                  {['asset', 'liability', 'equity', 'income', 'expense'].map(t => (
                    <SelectItem key={t} value={t}>{t.charAt(0).toUpperCase() + t.slice(1)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className='grid gap-2'>
              <Label>Parent Account (optional)</Label>
              <SearchableSelect
                value={accountForm.parentId || ''}
                onChange={v => setAccountForm(f => ({ ...f, parentId: v || '' }))}
                options={[
                  { id: '', label: 'No parent' },
                  ...flatAccountsList.map(a => ({ id: a.id, label: `${a.code} - ${a.name}` })),
                ]}
                placeholder='No parent'
                searchPlaceholder='Search accounts…'
                emptyMessage='No accounts found'
                loading={flatAccountsLoading}
              />
            </div>
            <div className='flex items-center gap-2'>
              <Checkbox
                id='isGroup'
                checked={accountForm.isGroup}
                onCheckedChange={v => setAccountForm(f => ({ ...f, isGroup: v === true }))}
              />
              <Label htmlFor='isGroup'>Is Group</Label>
            </div>
          </div>
          <DialogFooter>
            <Button variant='outline' onClick={() => { setAccountDialogOpen(false); setEditingAccount(null) }}>Cancel</Button>
            <Button
              onClick={handleSaveAccount}
              disabled={!accountForm.code || !accountForm.name || !accountForm.type || createAccountMut.isPending || updateAccountMut.isPending
                || (!!editingAccount
                  && accountForm.code === editingAccount.code
                  && accountForm.name === editingAccount.name
                  && accountForm.type === editingAccount.type
                  && accountForm.parentId === (editingAccount.parentId || '')
                  && accountForm.isGroup === editingAccount.isGroup)}
            >
              {editingAccount ? 'Save Changes' : 'Create Account'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!deleteTarget} onOpenChange={o => { if (!o) setDeleteTarget(null) }}>
        <DialogContent className='sm:max-w-[400px]'>
          <DialogHeader>
            <DialogTitle>Delete Account</DialogTitle>
          </DialogHeader>
          <p className='text-sm text-muted-foreground'>
            Are you sure you want to delete this account? This action cannot be undone.
          </p>
          <DialogFooter>
            <Button variant='outline' onClick={() => setDeleteTarget(null)}>Cancel</Button>
            <Button
              variant='destructive'
              onClick={() => deleteTarget && deleteAccountMut.mutate(deleteTarget.id)}
              disabled={deleteAccountMut.isPending}
            >
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={periodDialogOpen} onOpenChange={o => { if (!o) { setPeriodDialogOpen(false); setPeriodForm({ name: '', startDate: '', endDate: '' }) } }}>
        <DialogContent className='sm:max-w-[500px]'>
          <DialogHeader>
            <DialogTitle>Create Financial Period</DialogTitle>
          </DialogHeader>
          <div className='grid gap-4 py-4'>
            <div className='grid gap-2'>
              <Label>Name <span aria-hidden className='text-destructive'>*</span></Label>
              <Input
                value={periodForm.name}
                onChange={e => setPeriodForm(f => ({ ...f, name: e.target.value }))}
                placeholder='FY 2025 Q1'
              />
            </div>
            <div className='grid grid-cols-2 gap-3'>
              <div className='grid gap-2'>
                <Label>Start Date <span aria-hidden className='text-destructive'>*</span></Label>
                <Input
                  type='date'
                  value={periodForm.startDate}
                  onChange={e => setPeriodForm(f => ({ ...f, startDate: e.target.value }))}
                />
              </div>
              <div className='grid gap-2'>
                <Label>End Date <span aria-hidden className='text-destructive'>*</span></Label>
                <Input
                  type='date'
                  value={periodForm.endDate}
                  onChange={e => setPeriodForm(f => ({ ...f, endDate: e.target.value }))}
                />
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant='outline' onClick={() => { setPeriodDialogOpen(false); setPeriodForm({ name: '', startDate: '', endDate: '' }) }}>Cancel</Button>
            <Button
              onClick={() => createPeriodMut.mutate(periodForm as { name: string; startDate: string; endDate: string })}
              disabled={!periodForm.name || !periodForm.startDate || !periodForm.endDate || createPeriodMut.isPending}
            >
              Create Period
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
