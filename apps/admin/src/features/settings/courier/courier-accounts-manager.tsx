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
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { useAdminLanguage } from '@/lib/language'
import {
  COURIER_ACCOUNT_FIELDS,
  accountFieldLabel,
  apiErrorMessage,
  courierAccountsApi,
  courierAccountsLimit,
  groupByKind,
  storeShopIdLabel,
  usesStoreShopId,
  validateAccountForm,
  type AccountFormValues,
  type ChannelOption,
  type CourierAccount,
  type CourierAssignment,
} from './courier-accounts-api'

const emptyForm = (): AccountFormValues => ({
  name: '',
  enabled: true,
  mode: 'sandbox',
  credentials: {},
  webhookSecret: '',
})

/**
 * Multiple Courier Accounts for one courier (feature-gated by the
 * caller). Text-less: labels/buttons/chips only, one language at a
 * time (BN/EN switchable). Console per-courier limit disables Add
 * at cap; backend enforces the same cap on create.
 */
export function CourierAccountsManager({
  courier,
  courierName,
}: {
  courier: string
  courierName: string
}) {
  const bn = useAdminLanguage().language === 'bn'
  const t = (en: string, bnText: string) => (bn ? bnText : en)
  const queryClient = useQueryClient()
  const accountsKey = ['courier-accounts', courier]
  const { data: accounts = [], isLoading, isError, refetch } = useQuery({
    queryKey: accountsKey,
    queryFn: () => courierAccountsApi.list(courier),
  })
  const { data: limit = null } = useQuery({
    queryKey: ['courier-accounts-limit', courier],
    queryFn: () => courierAccountsLimit(courier),
    staleTime: 60_000,
  })
  const atLimit = limit !== null && accounts.length >= limit

  const [formDialog, setFormDialog] = useState<{ open: boolean; account?: CourierAccount }>({
    open: false,
  })
  const [form, setForm] = useState<AccountFormValues>(emptyForm)
  const [assignAccount, setAssignAccount] = useState<CourierAccount | null>(null)
  const [deleteAccount, setDeleteAccount] = useState<CourierAccount | null>(null)
  const [editAssignment, setEditAssignment] = useState<CourierAssignment | null>(null)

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
      toast.success(
        formDialog.account
          ? t('Account saved', 'অ্যাকাউন্ট সেভ হয়েছে')
          : t('Account added', 'অ্যাকাউন্ট যোগ হয়েছে'),
      )
    },
    onError: onError(t('Failed to save account', 'অ্যাকাউন্ট সেভ হয়নি')),
  })
  const defaultMut = useMutation({
    mutationFn: (id: string) => courierAccountsApi.makeDefault(id),
    onSuccess: () => {
      invalidate()
      toast.success(t('Default account updated', 'ডিফল্ট অ্যাকাউন্ট বদলেছে'))
    },
    onError: onError(t('Failed to update default', 'ডিফল্ট বদলানো যায়নি')),
  })
  const enabledMut = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      courierAccountsApi.setEnabled(id, enabled),
    onSuccess: (_r, vars) => {
      invalidate()
      toast.success(
        vars.enabled
          ? t('Account enabled', 'অ্যাকাউন্ট চালু হয়েছে')
          : t('Account disabled', 'অ্যাকাউন্ট বন্ধ হয়েছে'),
      )
    },
    onError: onError(t('Failed to update account', 'অ্যাকাউন্ট আপডেট হয়নি')),
  })
  const deleteMut = useMutation({
    mutationFn: (id: string) => courierAccountsApi.remove(id),
    onSuccess: () => {
      invalidate()
      setDeleteAccount(null)
      toast.success(t('Account deleted', 'অ্যাকাউন্ট মুছে গেছে'))
    },
    onError: onError(t('Failed to delete account', 'অ্যাকাউন্ট মোছা যায়নি')),
  })
  const unassignMut = useMutation({
    mutationFn: ({ assignmentId }: { accountId: string; assignmentId: string }) =>
      courierAccountsApi.unassign(assignmentId),
    onSuccess: () => {
      invalidate()
      toast.success(t('Channel unassigned', 'চ্যানেলের অ্যাসাইন সরেছে'))
    },
    onError: onError(t('Failed to unassign channel', 'অ্যাসাইন সরানো যায়নি')),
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
    const problem = validateAccountForm(courier, form, Boolean(formDialog.account), bn)
    if (problem) { toast.error(problem); return }
    saveMut.mutate()
  }

  const blockedDefault = (action: string) =>
    toast.error(
      bn
        ? `এটা ডিফল্ট অ্যাকাউন্ট — ${action} যাবে না। আগে অন্য একটা ডিফল্ট করুন।`
        : `This is the default account — it can't be ${action}. Make another account default first.`,
    )

  const toggleEnabled = (account: CourierAccount, enabled: boolean) => {
    if (!enabled && account.isDefault) { blockedDefault(bn ? 'বন্ধ করা' : 'disabled'); return }
    enabledMut.mutate({ id: account.id, enabled })
  }
  const askDelete = (account: CourierAccount) => {
    if (account.isDefault) { blockedDefault(bn ? 'মোছা' : 'deleted'); return }
    setDeleteAccount(account)
  }

  return (
    <div className='rounded-md border border-border/70 p-2.5 space-y-2'>
      <div className='flex items-center justify-between'>
        <Label className='text-xs font-medium'>
          {t('Accounts', 'অ্যাকাউন্ট')}
          {limit !== null && (
            <span className='ml-1.5 text-muted-foreground'>
              {accounts.length}/{limit}
            </span>
          )}
        </Label>
        <Button
          size='sm'
          variant='outline'
          className='h-7 text-xs'
          onClick={openAdd}
          disabled={atLimit}
          title={
            atLimit
              ? t(
                  `Plan limit reached (${accounts.length}/${limit})`,
                  `প্ল্যানের লিমিট শেষ (${accounts.length}/${limit})`,
                )
              : undefined
          }
        >
          <Plus className='h-3 w-3 mr-1' /> {t('Add Account', 'অ্যাকাউন্ট যোগ করুন')}
        </Button>
      </div>

      {isLoading ? (
        <div className='flex justify-center py-2'><EcoMateLoader size='sm' /></div>
      ) : isError ? (
        <div className='flex items-center justify-between gap-2'>
          <p className='text-[11px] text-muted-foreground'>
            {t('Accounts could not be loaded.', 'অ্যাকাউন্ট লোড হয়নি।')}
          </p>
          <Button size='sm' variant='ghost' className='h-6 text-xs' onClick={() => refetch()}>
            {t('Retry', 'আবার চেষ্টা')}
          </Button>
        </div>
      ) : accounts.length === 0 ? null : (
        <div className='space-y-1.5'>
          {accounts.map((account) => (
            <AccountRow
              key={account.id}
              courier={courier}
              account={account}
              bn={bn}
              onMakeDefault={() => defaultMut.mutate(account.id)}
              onToggleEnabled={(v) => toggleEnabled(account, v)}
              onEdit={() => openEdit(account)}
              onDelete={() => askDelete(account)}
              onAssign={() => setAssignAccount(account)}
              onUnassign={(assignmentId) =>
                unassignMut.mutate({ accountId: account.id, assignmentId })}
              onEditAssignment={setEditAssignment}
            />
          ))}
        </div>
      )}

      <AccountFormDialog
        courier={courier}
        courierName={courierName}
        bn={bn}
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
          bn={bn}
          onClose={() => setAssignAccount(null)}
          onAssigned={() => { invalidate(); setAssignAccount(null) }}
        />
      )}

      {editAssignment && (
        <EditAssignmentDialog
          courier={courier}
          assignment={editAssignment}
          bn={bn}
          onClose={() => setEditAssignment(null)}
          onSaved={() => { invalidate(); setEditAssignment(null) }}
        />
      )}

      <Dialog open={Boolean(deleteAccount)} onOpenChange={(open) => { if (!open) setDeleteAccount(null) }}>
        <DialogContent className='sm:max-w-sm'>
          <DialogHeader>
            <DialogTitle>
              {t('Delete account?', 'অ্যাকাউন্ট মুছবেন?')} “{deleteAccount?.name}”
            </DialogTitle>
          </DialogHeader>
          <DialogFooter>
            <Button variant='outline' onClick={() => setDeleteAccount(null)}>
              {t('Cancel', 'বাতিল')}
            </Button>
            <Button
              variant='destructive'
              disabled={deleteMut.isPending}
              onClick={() => deleteAccount && deleteMut.mutate(deleteAccount.id)}
            >
              {t('Delete', 'মুছে ফেলুন')}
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
  bn,
  onMakeDefault,
  onToggleEnabled,
  onEdit,
  onDelete,
  onAssign,
  onUnassign,
  onEditAssignment,
}: {
  courier: string
  account: CourierAccount
  bn: boolean
  onMakeDefault: () => void
  onToggleEnabled: (enabled: boolean) => void
  onEdit: () => void
  onDelete: () => void
  onAssign: () => void
  onUnassign: (assignmentId: string) => void
  onEditAssignment: (assignment: CourierAssignment) => void
}) {
  const t = (en: string, bnText: string) => (bn ? bnText : en)
  const groups = groupByKind(account.assignments, (a) => a.channelKind, bn)
  const idLabel = storeShopIdLabel(courier)
  return (
    <div className={`rounded-md bg-muted/40 px-2 py-1.5 space-y-1 ${account.enabled ? '' : 'opacity-60'}`}>
      <div className='flex items-center gap-1.5'>
        <button
          type='button'
          title={account.isDefault ? t('Default account', 'ডিফল্ট অ্যাকাউন্ট') : t('Make default', 'ডিফল্ট করুন')}
          aria-label={account.isDefault ? t('Default account', 'ডিফল্ট অ্যাকাউন্ট') : `Make ${account.name} default`}
          onClick={() => { if (!account.isDefault) onMakeDefault() }}
          className='shrink-0'
        >
          <Star className={`h-4 w-4 ${account.isDefault ? 'fill-amber-400 text-amber-400' : 'text-muted-foreground hover:text-amber-400'}`} />
        </button>
        <p className='flex-1 min-w-0 truncate text-xs font-medium'>{account.name}</p>
        {account.isDefault && (
          <Badge variant='outline' className='text-[9px] px-1'>{t('Default', 'ডিফল্ট')}</Badge>
        )}
        <Badge variant='outline' className='text-[9px] px-1'>
          {account.mode === 'live' ? t('Live', 'লাইভ') : t('Sandbox', 'স্যান্ডবক্স')}
        </Badge>
        <Switch
          checked={account.enabled}
          onCheckedChange={onToggleEnabled}
          aria-label={`${account.name} enabled`}
          className='scale-75'
        />
        <Button size='icon' variant='ghost' className='h-6 w-6' title={t('Assign channel', 'চ্যানেল অ্যাসাইন')} aria-label={`Assign channel to ${account.name}`} onClick={onAssign}>
          <Link2 className='h-3 w-3' />
        </Button>
        <Button size='icon' variant='ghost' className='h-6 w-6' title={t('Edit account', 'অ্যাকাউন্ট এডিট')} aria-label={`Edit ${account.name}`} onClick={onEdit}>
          <Pencil className='h-3 w-3' />
        </Button>
        <Button size='icon' variant='ghost' className='h-6 w-6 text-destructive' title={t('Delete account', 'অ্যাকাউন্ট মুছুন')} aria-label={`Delete ${account.name}`} onClick={onDelete}>
          <Trash2 className='h-3 w-3' />
        </Button>
      </div>

      {groups.length === 0 ? (
        <p className='pl-6 text-[10px] text-muted-foreground'>
          {account.isDefault
            ? t('All unassigned channels', 'অ্যাসাইন ছাড়া সব চ্যানেল')
            : t('No channels assigned', 'কোনো চ্যানেল অ্যাসাইন নেই')}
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
                    <button
                      type='button'
                      className='text-muted-foreground hover:text-foreground'
                      title={`${idLabel} — ${t('edit', 'এডিট')}`}
                      aria-label={`Edit ${idLabel} for ${a.channelName}`}
                      onClick={() => onEditAssignment(a)}
                    >
                      · {a.storeShopId ? `${idLabel} ${a.storeShopId}` : t('Default', 'ডিফল্ট')}
                    </button>
                  )}
                  <button
                    type='button'
                    aria-label={`Unassign ${a.channelName}`}
                    title={t('Unassign', 'অ্যাসাইন সরান')}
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
  bn,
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
  bn: boolean
  open: boolean
  account?: CourierAccount
  form: AccountFormValues
  setForm: (f: AccountFormValues) => void
  saving: boolean
  onClose: () => void
  onSave: () => void
}) {
  const t = (en: string, bnText: string) => (bn ? bnText : en)
  const fields = COURIER_ACCOUNT_FIELDS[courier] ?? []
  const saved = new Set(account?.fieldsPresent ?? [])
  const keepHint = t('blank = keep', 'খালি = আগেরটা থাকবে')
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className='sm:max-w-md max-h-[90vh] overflow-y-auto'>
        <DialogHeader>
          <DialogTitle>
            {account
              ? t('Edit Account', 'অ্যাকাউন্ট এডিট')
              : t(`Add ${courierName} Account`, `${courierName} অ্যাকাউন্ট যোগ করুন`)}
          </DialogTitle>
        </DialogHeader>
        <div className='space-y-2.5 py-1'>
          <div>
            <Label className='text-xs'>{t('Account name', 'অ্যাকাউন্টের নাম')}</Label>
            <Input
              className='h-8 text-sm'
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder={t('e.g. Dhaka Shop', 'যেমন: ঢাকা শপ')}
            />
          </div>

          <div className='flex items-center justify-between'>
            <div className='flex overflow-hidden rounded-md border text-xs'>
              {(['sandbox', 'live'] as const).map((mode) => (
                <button
                  key={mode}
                  type='button'
                  onClick={() => setForm({ ...form, mode })}
                  className={`px-2.5 py-1 ${form.mode === mode ? 'bg-primary text-primary-foreground' : 'text-muted-foreground'}`}
                >
                  {mode === 'live' ? t('Live', 'লাইভ') : t('Sandbox', 'স্যান্ডবক্স')}
                </button>
              ))}
            </div>
            <label className='flex items-center gap-1.5 text-xs'>
              {t('Enabled', 'চালু')}
              <Switch
                checked={form.enabled}
                onCheckedChange={(v) => setForm({ ...form, enabled: v })}
                aria-label='Account enabled'
                className='scale-75'
              />
            </label>
          </div>

          {fields.map((field) => {
            const label = accountFieldLabel(courier, field, bn)
            const isSaved = saved.has(field)
            return (
              <div key={field}>
                <Label className='text-xs'>{label}{account && isSaved ? ` (${keepHint})` : ''}</Label>
                <Input
                  className='h-8 text-sm'
                  type={/secret|password/i.test(field) ? 'password' : 'text'}
                  value={form.credentials[field] ?? ''}
                  onChange={(e) =>
                    setForm({ ...form, credentials: { ...form.credentials, [field]: e.target.value } })}
                  placeholder={account && isSaved ? t('Saved — leave blank to keep', 'সেভ করা আছে — খালি রাখলে আগেরটা থাকবে') : `${label}...`}
                />
              </div>
            )
          })}

          <div>
            <Label className='text-xs'>
              Webhook Secret ({t('optional', 'অপশনাল')}{account && saved.has('webhookSecret') ? `, ${keepHint}` : ''})
            </Label>
            <Input
              className='h-8 text-sm'
              type='password'
              value={form.webhookSecret}
              onChange={(e) => setForm({ ...form, webhookSecret: e.target.value })}
              placeholder={account && saved.has('webhookSecret') ? t('Saved — leave blank to keep', 'সেভ করা আছে — খালি রাখলে আগেরটা থাকবে') : 'Webhook Secret...'}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant='outline' onClick={onClose}>{t('Cancel', 'বাতিল')}</Button>
          <Button onClick={onSave} disabled={saving}>
            {saving && <EcoMateLoader size='sm' className='mr-1 text-white dark:text-white' />}
            {t('Save', 'সেভ')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Separate Store/Shop ID edit for one assignment; clearing the
 *  field sends explicit null = back to the account default. */
function EditAssignmentDialog({
  courier,
  assignment,
  bn,
  onClose,
  onSaved,
}: {
  courier: string
  assignment: CourierAssignment
  bn: boolean
  onClose: () => void
  onSaved: () => void
}) {
  const t = (en: string, bnText: string) => (bn ? bnText : en)
  const idLabel = storeShopIdLabel(courier)
  const [value, setValue] = useState(assignment.storeShopId ?? '')
  const saveMut = useMutation({
    mutationFn: () =>
      courierAccountsApi.updateAssignmentStoreShopId(
        assignment.id,
        value.trim() ? value.trim() : null,
      ),
    onSuccess: () => {
      toast.success(t('Saved', 'সেভ হয়েছে'))
      onSaved()
    },
    onError: (e) => toast.error(apiErrorMessage(e, t('Failed to save', 'সেভ হয়নি'))),
  })
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className='sm:max-w-sm'>
        <DialogHeader>
          <DialogTitle>{assignment.channelName} — {idLabel}</DialogTitle>
        </DialogHeader>
        <div className='space-y-1.5 py-1'>
          <Label className='text-xs'>
            {t(`Separate ${idLabel}`, `আলাদা ${idLabel}`)} ({t('empty = account default', 'খালি = অ্যাকাউন্টের ডিফল্ট')})
          </Label>
          <Input
            className='h-8 text-sm'
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={idLabel}
            aria-label={`Separate ${idLabel}`}
          />
        </div>
        <DialogFooter>
          <Button variant='outline' onClick={onClose}>{t('Cancel', 'বাতিল')}</Button>
          <Button onClick={() => saveMut.mutate()} disabled={saveMut.isPending}>
            {saveMut.isPending && <EcoMateLoader size='sm' className='mr-1 text-white dark:text-white' />}
            {t('Save', 'সেভ')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function AssignChannelDialog({
  courier,
  account,
  bn,
  onClose,
  onAssigned,
}: {
  courier: string
  account: CourierAccount
  bn: boolean
  onClose: () => void
  onAssigned: () => void
}) {
  const t = (en: string, bnText: string) => (bn ? bnText : en)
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
  const groups = groupByKind(filtered, (o) => o.kind, bn)

  const assignMut = useMutation({
    mutationFn: () =>
      courierAccountsApi.assign(
        courier,
        account.id,
        selected as ChannelOption,
        askId && separateId ? storeShopId.trim() : null,
      ),
    onSuccess: () => {
      toast.success(t('Channel assigned', 'চ্যানেল অ্যাসাইন হয়েছে'))
      onAssigned()
    },
    onError: (e) => toast.error(apiErrorMessage(e, t('Failed to assign channel', 'অ্যাসাইন হয়নি'))),
  })

  const confirm = () => {
    if (!selected) { toast.error(t('Pick a channel first', 'আগে চ্যানেল বেছে নিন')); return }
    if (askId && separateId === null) {
      toast.error(
        bn
          ? `আলাদা ${idLabel} দিয়ে পাঠাবেন কিনা বেছে নিন`
          : `Choose whether to send with a separate ${idLabel}`,
      )
      return
    }
    if (askId && separateId && !storeShopId.trim()) {
      toast.error(bn ? `আলাদা ${idLabel} দিন` : `Enter the separate ${idLabel}`)
      return
    }
    assignMut.mutate()
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className='sm:max-w-md max-h-[90vh] overflow-y-auto'>
        <DialogHeader>
          <DialogTitle>
            {bn ? `${account.name}-এ চ্যানেল অ্যাসাইন` : `Assign channel to ${account.name}`}
          </DialogTitle>
        </DialogHeader>

        <div className='space-y-2.5 py-1'>
          {options.length > 5 && (
            <div className='relative'>
              <Search className='absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground' />
              <Input
                className='h-8 pl-7 text-sm'
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('Search channels...', 'চ্যানেল খুঁজুন...')}
                aria-label='Search channels'
              />
            </div>
          )}

          {isLoading ? (
            <div className='flex justify-center py-4'><EcoMateLoader size='sm' /></div>
          ) : isError ? (
            <div className='flex items-center justify-between'>
              <p className='text-xs text-muted-foreground'>
                {t('Channels could not be loaded.', 'চ্যানেল লোড হয়নি।')}
              </p>
              <Button size='sm' variant='ghost' className='h-6 text-xs' onClick={() => refetch()}>
                {t('Retry', 'আবার চেষ্টা')}
              </Button>
            </div>
          ) : groups.length === 0 ? (
            <p className='text-xs text-muted-foreground'>{t('No channels found.', 'কোনো চ্যানেল নেই।')}</p>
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
                        {here && (
                          <span className='shrink-0 text-[10px] text-muted-foreground'>
                            {t('Assigned here', 'এখানে অ্যাসাইন')}
                          </span>
                        )}
                        {elsewhere && (
                          <span className='shrink-0 text-[10px] text-muted-foreground'>
                            → {option.assignedAccountName ?? t('another account', 'অন্য অ্যাকাউন্ট')} ({t('will move', 'সরে আসবে')})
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
              <p className='text-xs font-medium'>
                {bn ? `আলাদা ${idLabel} দিয়ে পাঠাবেন?` : `Send with a separate ${idLabel}?`}
              </p>
              <div className='flex gap-1.5'>
                <Button
                  size='sm'
                  variant={separateId === true ? 'default' : 'outline'}
                  className='h-7 text-xs'
                  onClick={() => setSeparateId(true)}
                >
                  {bn ? `হ্যাঁ, আলাদা ${idLabel}` : `Yes, separate ${idLabel}`}
                </Button>
                <Button
                  size='sm'
                  variant={separateId === false ? 'default' : 'outline'}
                  className='h-7 text-xs'
                  onClick={() => setSeparateId(false)}
                >
                  {t('No, use default', 'না, ডিফল্ট')}
                </Button>
              </div>
              {separateId === true && (
                <Input
                  className='h-8 text-sm'
                  value={storeShopId}
                  onChange={(e) => setStoreShopId(e.target.value)}
                  placeholder={`${idLabel} — ${selected.name}`}
                  aria-label={`Separate ${idLabel}`}
                />
              )}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant='outline' onClick={onClose}>{t('Cancel', 'বাতিল')}</Button>
          <Button onClick={confirm} disabled={assignMut.isPending || !selected}>
            {assignMut.isPending && <EcoMateLoader size='sm' className='mr-1 text-white dark:text-white' />}
            {t('Assign', 'অ্যাসাইন')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
