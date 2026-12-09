import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Plus, Pencil, Trash2, Star, X, Link2, Search } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Switch } from '@/components/ui/switch'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import {
  COURIER_ACCOUNT_FIELDS,
  accountFieldLabel,
  apiErrorMessage,
  courierAccountsApi,
  groupByKind,
  storeShopIdLabel,
  usesStoreShopId,
  validateAccountForm,
  type AccountFormValues,
  type ChannelOption,
  type CourierAccount,
} from './courier-accounts-api'

const emptyForm = (): AccountFormValues => ({
  name: '',
  enabled: true,
  mode: 'sandbox',
  credentials: {},
  webhookSecret: '',
})

/**
 * Multiple Courier Accounts for one courier (feature-gated by the caller —
 * see MULTIPLE_COURIER_ACCOUNTS_FEATURE). Compact by design: one row per
 * account, its channels grouped underneath, nothing else.
 */
export function CourierAccountsManager({
  courier,
  courierName,
}: {
  courier: string
  courierName: string
}) {
  const queryClient = useQueryClient()
  const accountsKey = ['courier-accounts', courier]
  const { data: accounts = [], isLoading, isError, refetch } = useQuery({
    queryKey: accountsKey,
    queryFn: () => courierAccountsApi.list(courier),
  })

  const [formDialog, setFormDialog] = useState<{ open: boolean; account?: CourierAccount }>({
    open: false,
  })
  const [form, setForm] = useState<AccountFormValues>(emptyForm)
  const [assignAccount, setAssignAccount] = useState<CourierAccount | null>(null)
  const [deleteAccount, setDeleteAccount] = useState<CourierAccount | null>(null)

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: accountsKey })
    queryClient.invalidateQueries({ queryKey: ['courier-channel-options'] })
  }
  const onError = (fallback: string) => (e: unknown) => toast.error(apiErrorMessage(e, fallback))

  const saveMut = useMutation({
    mutationFn: () =>
      formDialog.account
        ? courierAccountsApi.update(formDialog.account.id, courier, form)
        : courierAccountsApi.create(courier, form),
    onSuccess: () => {
      invalidate()
      setFormDialog({ open: false })
      toast.success(formDialog.account ? 'Account saved' : 'Account added')
    },
    onError: onError('Failed to save account'),
  })
  const defaultMut = useMutation({
    mutationFn: (id: string) => courierAccountsApi.makeDefault(id),
    onSuccess: () => { invalidate(); toast.success('Default account updated') },
    onError: onError('Failed to update default'),
  })
  const enabledMut = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      courierAccountsApi.setEnabled(id, enabled),
    onSuccess: (_r, vars) => {
      invalidate()
      toast.success(vars.enabled ? 'Account enabled' : 'Account disabled')
    },
    onError: onError('Failed to update account'),
  })
  const deleteMut = useMutation({
    mutationFn: (id: string) => courierAccountsApi.remove(id),
    onSuccess: () => { invalidate(); setDeleteAccount(null); toast.success('Account deleted') },
    onError: onError('Failed to delete account'),
  })
  const unassignMut = useMutation({
    mutationFn: ({ assignmentId }: { accountId: string; assignmentId: string }) =>
      courierAccountsApi.unassign(assignmentId),
    onSuccess: () => { invalidate(); toast.success('Channel unassigned') },
    onError: onError('Failed to unassign channel'),
  })

  const openAdd = () => {
    setForm(emptyForm())
    setFormDialog({ open: true })
  }
  const openEdit = (account: CourierAccount) => {
    // Secrets are never pre-filled: blank = keep the stored value.
    setForm({ name: account.name, enabled: account.enabled, mode: account.mode, credentials: {}, webhookSecret: '' })
    setFormDialog({ open: true, account })
  }
  const save = () => {
    const problem = validateAccountForm(courier, form, Boolean(formDialog.account))
    if (problem) { toast.error(problem); return }
    saveMut.mutate()
  }

  const blockedDefault = (action: string) =>
    toast.error(`This is the default account — it can't be ${action}. Make another account default first.`)

  const toggleEnabled = (account: CourierAccount, enabled: boolean) => {
    if (!enabled && account.isDefault) { blockedDefault('disabled'); return }
    enabledMut.mutate({ id: account.id, enabled })
  }
  const askDelete = (account: CourierAccount) => {
    if (account.isDefault) { blockedDefault('deleted'); return }
    setDeleteAccount(account)
  }

  return (
    <div className='rounded-md border border-border/70 p-2.5 space-y-2'>
      <div className='flex items-center justify-between'>
        <Label className='text-xs font-medium'>Accounts</Label>
        <Button size='sm' variant='outline' className='h-7 text-xs' onClick={openAdd}>
          <Plus className='h-3 w-3 mr-1' /> Add Account
        </Button>
      </div>

      {isLoading ? (
        <div className='flex justify-center py-2'><EcoMateLoader size='sm' /></div>
      ) : isError ? (
        <div className='flex items-center justify-between gap-2'>
          <p className='text-[11px] text-muted-foreground'>Accounts could not be loaded.</p>
          <Button size='sm' variant='ghost' className='h-6 text-xs' onClick={() => refetch()}>
            Retry
          </Button>
        </div>
      ) : accounts.length === 0 ? (
        <p className='text-[11px] text-muted-foreground'>
          No accounts yet. Add one — orders use the default account unless their channel is
          assigned to another.
        </p>
      ) : (
        <div className='space-y-1.5'>
          {accounts.map((account) => (
            <AccountRow
              key={account.id}
              courier={courier}
              account={account}
              onMakeDefault={() => defaultMut.mutate(account.id)}
              onToggleEnabled={(v) => toggleEnabled(account, v)}
              onEdit={() => openEdit(account)}
              onDelete={() => askDelete(account)}
              onAssign={() => setAssignAccount(account)}
              onUnassign={(assignmentId) =>
                unassignMut.mutate({ accountId: account.id, assignmentId })}
            />
          ))}
        </div>
      )}

      <AccountFormDialog
        courier={courier}
        courierName={courierName}
        open={formDialog.open}
        account={formDialog.account}
        form={form}
        setForm={setForm}
        saving={saveMut.isPending}
        onClose={() => setFormDialog({ open: false })}
        onSave={save}
      />

      {assignAccount && (
        <AssignChannelDialog
          courier={courier}
          account={assignAccount}
          onClose={() => setAssignAccount(null)}
          onAssigned={() => { invalidate(); setAssignAccount(null) }}
        />
      )}

      <Dialog open={Boolean(deleteAccount)} onOpenChange={(open) => { if (!open) setDeleteAccount(null) }}>
        <DialogContent className='sm:max-w-sm'>
          <DialogHeader>
            <DialogTitle>Delete account?</DialogTitle>
            <DialogDescription>
              “{deleteAccount?.name}” and its channel assignments will be removed. Assigned
              channels fall back to the default account.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant='outline' onClick={() => setDeleteAccount(null)}>Cancel</Button>
            <Button
              variant='destructive'
              disabled={deleteMut.isPending}
              onClick={() => deleteAccount && deleteMut.mutate(deleteAccount.id)}
            >
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function AccountRow({
  courier,
  account,
  onMakeDefault,
  onToggleEnabled,
  onEdit,
  onDelete,
  onAssign,
  onUnassign,
}: {
  courier: string
  account: CourierAccount
  onMakeDefault: () => void
  onToggleEnabled: (enabled: boolean) => void
  onEdit: () => void
  onDelete: () => void
  onAssign: () => void
  onUnassign: (assignmentId: string) => void
}) {
  const groups = groupByKind(account.assignments, (a) => a.channelKind)
  const idLabel = storeShopIdLabel(courier)
  return (
    <div className={`rounded-md bg-muted/40 px-2 py-1.5 space-y-1 ${account.enabled ? '' : 'opacity-60'}`}>
      <div className='flex items-center gap-1.5'>
        <button
          type='button'
          title={account.isDefault ? 'Default account' : 'Make default'}
          aria-label={account.isDefault ? 'Default account' : `Make ${account.name} default`}
          onClick={() => { if (!account.isDefault) onMakeDefault() }}
          className='shrink-0'
        >
          <Star className={`h-4 w-4 ${account.isDefault ? 'fill-amber-400 text-amber-400' : 'text-muted-foreground hover:text-amber-400'}`} />
        </button>
        <p className='flex-1 min-w-0 truncate text-xs font-medium'>{account.name}</p>
        {account.isDefault && <Badge variant='outline' className='text-[9px] px-1'>Default</Badge>}
        <Badge variant='outline' className='text-[9px] px-1'>
          {account.mode === 'live' ? 'Live' : 'Sandbox'}
        </Badge>
        <Switch
          checked={account.enabled}
          onCheckedChange={onToggleEnabled}
          aria-label={`${account.name} enabled`}
          className='scale-75'
        />
        <Button size='icon' variant='ghost' className='h-6 w-6' title='Assign channel' aria-label={`Assign channel to ${account.name}`} onClick={onAssign}>
          <Link2 className='h-3 w-3' />
        </Button>
        <Button size='icon' variant='ghost' className='h-6 w-6' title='Edit account' aria-label={`Edit ${account.name}`} onClick={onEdit}>
          <Pencil className='h-3 w-3' />
        </Button>
        <Button size='icon' variant='ghost' className='h-6 w-6 text-destructive' title='Delete account' aria-label={`Delete ${account.name}`} onClick={onDelete}>
          <Trash2 className='h-3 w-3' />
        </Button>
      </div>

      {groups.length === 0 ? (
        <p className='pl-6 text-[10px] text-muted-foreground'>
          {account.isDefault ? 'All unassigned channels' : 'No channels assigned'}
        </p>
      ) : (
        <div className='pl-6 space-y-0.5'>
          {groups.map((group) => (
            <div key={group.kind} className='flex flex-wrap items-center gap-1'>
              <span className='w-24 shrink-0 text-[10px] font-medium text-muted-foreground'>
                {group.label}
              </span>
              {group.items.map((a) => (
                <span
                  key={a.id}
                  className='inline-flex items-center gap-1 rounded bg-background px-1.5 py-0.5 text-[10px]'
                >
                  {a.channelName}
                  {usesStoreShopId(courier) && (
                    <span className='text-muted-foreground'>
                      · {a.storeShopId ? `${idLabel} ${a.storeShopId}` : 'Default'}
                    </span>
                  )}
                  <button
                    type='button'
                    aria-label={`Unassign ${a.channelName}`}
                    title='Unassign'
                    className='text-muted-foreground hover:text-destructive'
                    onClick={() => onUnassign(a.id)}
                  >
                    <X className='h-2.5 w-2.5' />
                  </button>
                </span>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function AccountFormDialog({
  courier,
  courierName,
  open,
  account,
  form,
  setForm,
  saving,
  onClose,
  onSave,
}: {
  courier: string
  courierName: string
  open: boolean
  account?: CourierAccount
  form: AccountFormValues
  setForm: (f: AccountFormValues) => void
  saving: boolean
  onClose: () => void
  onSave: () => void
}) {
  const fields = COURIER_ACCOUNT_FIELDS[courier] ?? []
  const saved = new Set(account?.fieldsPresent ?? [])
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className='sm:max-w-md max-h-[90vh] overflow-y-auto'>
        <DialogHeader>
          <DialogTitle>{account ? 'Edit Account' : `Add ${courierName} Account`}</DialogTitle>
        </DialogHeader>
        <div className='space-y-2.5 py-1'>
          <div>
            <Label className='text-xs'>Account name</Label>
            <Input
              className='h-8 text-sm'
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder='e.g. Dhaka Shop'
            />
          </div>

          <div className='flex items-center justify-between'>
            <div className='flex overflow-hidden rounded-md border text-xs'>
              {(['sandbox', 'live'] as const).map((mode) => (
                <button
                  key={mode}
                  type='button'
                  onClick={() => setForm({ ...form, mode })}
                  className={`px-2.5 py-1 capitalize ${form.mode === mode ? 'bg-primary text-primary-foreground' : 'text-muted-foreground'}`}
                >
                  {mode}
                </button>
              ))}
            </div>
            <label className='flex items-center gap-1.5 text-xs'>
              Enabled
              <Switch
                checked={form.enabled}
                onCheckedChange={(v) => setForm({ ...form, enabled: v })}
                aria-label='Account enabled'
                className='scale-75'
              />
            </label>
          </div>

          {fields.map((field) => {
            const label = accountFieldLabel(courier, field)
            const isSaved = saved.has(field)
            return (
              <div key={field}>
                <Label className='text-xs'>{label}{account && isSaved ? ' (blank = keep)' : ''}</Label>
                <Input
                  className='h-8 text-sm'
                  type={/secret|password/i.test(field) ? 'password' : 'text'}
                  value={form.credentials[field] ?? ''}
                  onChange={(e) =>
                    setForm({ ...form, credentials: { ...form.credentials, [field]: e.target.value } })}
                  placeholder={account && isSaved ? 'Saved — leave blank to keep' : `Enter ${label}...`}
                />
              </div>
            )
          })}

          <div>
            <Label className='text-xs'>
              Webhook Secret (optional{account && saved.has('webhookSecret') ? ', blank = keep' : ''})
            </Label>
            <Input
              className='h-8 text-sm'
              type='password'
              value={form.webhookSecret}
              onChange={(e) => setForm({ ...form, webhookSecret: e.target.value })}
              placeholder={account && saved.has('webhookSecret') ? 'Saved — leave blank to keep' : 'Enter Webhook Secret...'}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant='outline' onClick={onClose}>Cancel</Button>
          <Button onClick={onSave} disabled={saving}>
            {saving && <EcoMateLoader size='sm' className='mr-1 text-white dark:text-white' />}
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function AssignChannelDialog({
  courier,
  account,
  onClose,
  onAssigned,
}: {
  courier: string
  account: CourierAccount
  onClose: () => void
  onAssigned: () => void
}) {
  const { data: options = [], isLoading, isError, refetch } = useQuery({
    // Assignment state is per courier, so the cache key carries it too.
    queryKey: ['courier-channel-options', courier],
    queryFn: () => courierAccountsApi.channelOptions(courier),
  })
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<ChannelOption | null>(null)
  // null = not asked yet (non-Steadfast must answer before confirming).
  const [separateId, setSeparateId] = useState<boolean | null>(null)
  const [storeShopId, setStoreShopId] = useState('')
  const idLabel = storeShopIdLabel(courier)
  const askId = usesStoreShopId(courier)

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return q ? options.filter((o) => o.name.toLowerCase().includes(q)) : options
  }, [options, query])
  const groups = groupByKind(filtered, (o) => o.kind)

  const assignMut = useMutation({
    mutationFn: () =>
      courierAccountsApi.assign(
        courier,
        account.id,
        selected as ChannelOption,
        askId && separateId ? storeShopId.trim() : null,
      ),
    onSuccess: () => { toast.success('Channel assigned'); onAssigned() },
    onError: (e) => toast.error(apiErrorMessage(e, 'Failed to assign channel')),
  })

  const confirm = () => {
    if (!selected) { toast.error('Pick a channel first'); return }
    if (askId && separateId === null) {
      toast.error(`Choose whether to send with a separate ${idLabel}`)
      return
    }
    if (askId && separateId && !storeShopId.trim()) {
      toast.error(`Enter the separate ${idLabel}`)
      return
    }
    assignMut.mutate()
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className='sm:max-w-md max-h-[90vh] overflow-y-auto'>
        <DialogHeader>
          <DialogTitle>Assign channel to {account.name}</DialogTitle>
          <DialogDescription className='text-xs'>
            Orders from this channel will be sent with this account.
          </DialogDescription>
        </DialogHeader>

        <div className='space-y-2.5 py-1'>
          {/* Searchable only when there is something to search through. */}
          {options.length > 5 && (
            <div className='relative'>
              <Search className='absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground' />
              <Input
                className='h-8 pl-7 text-sm'
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder='Search channels...'
                aria-label='Search channels'
              />
            </div>
          )}

          {isLoading ? (
            <div className='flex justify-center py-4'><EcoMateLoader size='sm' /></div>
          ) : isError ? (
            <div className='flex items-center justify-between'>
              <p className='text-xs text-muted-foreground'>Channels could not be loaded.</p>
              <Button size='sm' variant='ghost' className='h-6 text-xs' onClick={() => refetch()}>Retry</Button>
            </div>
          ) : groups.length === 0 ? (
            <p className='text-xs text-muted-foreground'>No channels found.</p>
          ) : (
            <div className='max-h-64 space-y-2 overflow-y-auto pr-1'>
              {groups.map((group) => (
                <div key={group.kind} className='space-y-1'>
                  <p className='text-[10px] font-medium uppercase tracking-wide text-muted-foreground'>
                    {group.label}
                  </p>
                  {group.items.map((option) => {
                    const here = option.assignedAccountId === account.id
                    const elsewhere = option.assignedAccountId && !here
                    const isSelected = selected?.id === option.id && selected?.kind === option.kind
                    return (
                      <button
                        key={`${option.kind}:${option.id}`}
                        type='button'
                        disabled={here}
                        onClick={() => setSelected(option)}
                        className={`flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-xs ${
                          isSelected ? 'bg-primary/10 ring-1 ring-primary' : 'bg-muted/40 hover:bg-muted'
                        } ${here ? 'opacity-50' : ''}`}
                      >
                        <span className='min-w-0 truncate'>{option.name}</span>
                        {here && <span className='shrink-0 text-[10px] text-muted-foreground'>Assigned here</span>}
                        {elsewhere && (
                          <span className='shrink-0 text-[10px] text-muted-foreground'>
                            → {option.assignedAccountName ?? 'another account'} (will move)
                          </span>
                        )}
                      </button>
                    )
                  })}
                </div>
              ))}
            </div>
          )}

          {askId && selected && (
            <div className='space-y-1.5 rounded-md bg-muted/40 p-2'>
              <p className='text-xs font-medium'>Send with a separate {idLabel}?</p>
              <div className='flex gap-1.5'>
                <Button
                  size='sm'
                  variant={separateId === true ? 'default' : 'outline'}
                  className='h-7 text-xs'
                  onClick={() => setSeparateId(true)}
                >
                  Yes, separate {idLabel}
                </Button>
                <Button
                  size='sm'
                  variant={separateId === false ? 'default' : 'outline'}
                  className='h-7 text-xs'
                  onClick={() => setSeparateId(false)}
                >
                  No, use default
                </Button>
              </div>
              {separateId === true && (
                <Input
                  className='h-8 text-sm'
                  value={storeShopId}
                  onChange={(e) => setStoreShopId(e.target.value)}
                  placeholder={`Enter ${idLabel} for ${selected.name}...`}
                  aria-label={`Separate ${idLabel}`}
                />
              )}
              {separateId === false && (
                <p className='text-[10px] text-muted-foreground'>
                  Uses this account's default {idLabel}.
                </p>
              )}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant='outline' onClick={onClose}>Cancel</Button>
          <Button onClick={confirm} disabled={assignMut.isPending || !selected}>
            {assignMut.isPending && <EcoMateLoader size='sm' className='mr-1 text-white dark:text-white' />}
            Assign
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
