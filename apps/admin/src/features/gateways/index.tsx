import { useId, useMemo, useState } from 'react'
import { PageInfo } from '@/components/page-info'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { gatewayApi, type GatewayConfig, type PaymentSettingKey } from './api'
import { BankAccountManager } from './bank-account-manager'
import { PaymentLogo } from '@/components/payment-logo'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Card, CardContent, CardDescription, CardTitle } from '@/components/ui/card'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { Save, ChevronDown, ChevronUp, Phone, Settings2, Info, CheckCircle2, Truck, ShieldCheck, Zap, ImagePlus, X, AlertTriangle } from 'lucide-react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { MediaPicker } from '@/components/media-picker'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import { accountingApi } from '@/features/accounting/api'
import { flattenEligibleAssetAccounts } from '@/features/payments/lib/eligible-accounts'
import { useEntitlementsStore } from '@/stores/entitlements-store'
import { ENTITLED_GATEWAY_CATALOGUE, gatewayFeatureFor, optionNeedsGatewayWarning, paymentOptionFeatureFor } from './gateway-feature'

/**
 * D (owner-locked): Global payment defaults. These are the S1/S2 values every
 * gateway follows unless it sets its own override (per-gateway tri-state lives
 * inside each manual gateway card). Persisted as the `payments.staffAutoVerified`
 * / `payments.editAllowed` SystemSetting keys (seeded; code defaults match when
 * absent) — unchanged storage, only the placement was fixed: this section now
 * lives BELOW the gateway list instead of masquerading as per-gateway state.
 */
function GlobalPaymentDefaults() {
  const uid = useId()
  const queryClient = useQueryClient()
  const { data: effective, isLoading } = useQuery({
    queryKey: ['payment-effective-settings'],
    queryFn: () => gatewayApi.getEffectivePaymentSettings(),
  })
  const role = useAuthStore((s) => s.auth.user?.role)

  const setMut = useMutation({
    mutationFn: ({ key, value }: { key: PaymentSettingKey; value: boolean }) =>
      gatewayApi.setPaymentSetting(key, value),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['payment-effective-settings'] })
    },
    onError: () => {
      toast.error('Failed to update payment setting')
    },
  })

  const staffAuto = effective?.global.staffAutoVerified ?? true
  const editAllowed = effective?.global.editAllowed ?? false
  // Refunds are NOT admin-only by default (owner decision, 2026-10-21): staff
  // may process refunds unless an admin switches this off. Only admins may
  // change it — the backend refuses any `payments.*` write from a non-admin.
  const staffRefunds = effective?.global.staffRefundsAllowed ?? true
  const isAdmin = (role ?? '').toLowerCase() === 'admin' || (role ?? '').toLowerCase() === 'superadmin'
  const busy = isLoading || setMut.isPending

  return (
    <Card className='shadow-sm'>
      <CardContent className='p-3.5 space-y-3'>
        <CardDescription className='text-xs'>
          These defaults apply to every gateway. Expand a manual gateway to override them for that gateway only.
        </CardDescription>
        <div className='flex items-center justify-between gap-4'>
          <Label htmlFor={`${uid}-s1`} className='text-xs font-semibold'>Staff manual payments auto-verified</Label>
          <Switch
            id={`${uid}-s1`}
            checked={staffAuto}
            disabled={busy}
            onCheckedChange={(v) => setMut.mutate({ key: 'payments.staffAutoVerified', value: v })}
          />
        </div>
        <div className='flex items-center justify-between gap-4'>
          <Label htmlFor={`${uid}-s3`} className='text-xs font-semibold'>
            Staff can process refunds
            {!isAdmin ? <span className='ml-1 font-normal text-muted-foreground'>(admin only)</span> : null}
          </Label>
          <Switch
            id={`${uid}-s3`}
            checked={staffRefunds}
            disabled={busy || !isAdmin}
            onCheckedChange={(v) => setMut.mutate({ key: 'payments.staffRefundsAllowed', value: v })}
          />
        </div>
        <div className='flex items-center justify-between gap-4'>
          <Label htmlFor={`${uid}-s2`} className='text-xs font-semibold'>Staff may edit recorded payments</Label>
          <Switch
            id={`${uid}-s2`}
            checked={editAllowed}
            disabled={busy}
            onCheckedChange={(v) => setMut.mutate({ key: 'payments.editAllowed', value: v })}
          />
        </div>
      </CardContent>
    </Card>
  )
}

/**
 * D (owner-locked): per-gateway tri-state override row. Value null = "use
 * global default"; true/false = explicit override. The hint shows the value
 * that WILL be enforced — the pending selection when an override is chosen,
 * otherwise the server-resolved effective value — and where it came from, so
 * staff can see exactly what the backend will enforce before saving.
 */
function GatewayOverrideRow({
  label,
  value,
  effective,
  onChange,
}: {
  label: string
  value: boolean | null
  effective: boolean
  onChange: (v: boolean | null) => void
}) {
  const selected = value === null ? 'global' : value ? 'on' : 'off'
  return (
    <div className='flex items-center justify-between gap-4'>
      <div className='space-y-0.5'>
        <Label className='text-xs font-semibold'>{label}</Label>
        <p className='text-[11px] text-muted-foreground'>
          Effective: <b>{effective ? 'On' : 'Off'}</b>
          {value === null ? ' — from global default' : ' — set on this gateway'}
        </p>
      </div>
      <Select
        value={selected}
        onValueChange={(v) => onChange(v === 'global' ? null : v === 'on')}
      >
        <SelectTrigger className='h-8 w-44 text-xs' aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value='global'>Use global default</SelectItem>
          <SelectItem value='on'>On</SelectItem>
          <SelectItem value='off'>Off</SelectItem>
        </SelectContent>
      </Select>
    </div>
  )
}

export function GatewaySettings() {
  const queryClient = useQueryClient()
  const hasFeature = useEntitlementsStore((s) => s.hasFeature)
  const { data: rawOptionsData, isLoading } = useQuery({
    queryKey: ['payment-options'],
    queryFn: () => gatewayApi.listOptions().then(r => r.data),
  })
  // Packaging: hide non-entitled payment options/gateways (Manual
  // Gateway / COD unlocks, per-provider API add-ons). Backend also
  // filters + 403s; this keeps the settings page honest on its own.
  const optionsData = (rawOptionsData || [])
    .filter((o: any) => {
      const feature = paymentOptionFeatureFor(o.type)
      return !feature || hasFeature(feature)
    })
    .map((o: any) => ({
      ...o,
      gateways: (o.gateways || []).filter((g: any) => hasFeature(gatewayFeatureFor(g))),
    }))
  // Entitled providers with no gateway row yet: honest unconfigured
  // cards (same entitlement source Billing lists), never invisible.
  // Saving one creates the row through the existing upsert.
  const presentCodes = new Set(
    optionsData.flatMap((o: any) => (o.gateways || []).map((g: any) => String(g.code).toLowerCase())),
  )
  const unconfigured = ENTITLED_GATEWAY_CATALOGUE.filter(
    (c) => hasFeature(c.feature) && !presentCodes.has(c.code),
  ).map((c, i) => ({
    id: `unconfigured:${c.code}`,
    code: c.code,
    name: c.name,
    type: c.type,
    paymentOptionType: 'FULL_PAYMENT',
    paymentOptionName: 'Full Payment',
    enabled: false,
    mode: c.type === 'api' ? 'sandbox' : 'personal',
    phoneNumber: null,
    credentialKeys: [],
    sortOrder: 100 + i,
    unconfigured: true,
  }))
  if (unconfigured.length > 0) {
    const full = optionsData.find((o: any) => o.type === 'FULL_PAYMENT')
    if (full) full.gateways = [...(full.gateways || []), ...unconfigured]
  }
  const anyEnabledOnlineGateway = optionsData.some(
    (o: any) => o.type !== 'CASH_ON_DELIVERY' && (o.gateways || []).some((g: any) => g.enabled),
  )

  // D: effective settings (global + per-gateway) — used for the tri-state
  // hints inside manual gateway cards. Single source with the backend gate.
  const { data: effectiveSettings } = useQuery({
    queryKey: ['payment-effective-settings'],
    queryFn: () => gatewayApi.getEffectivePaymentSettings(),
  })
  const { data: accountTree } = useQuery({
    queryKey: ['accounts-tree'],
    queryFn: () => accountingApi.getAccountTree().then((r) => r.data),
    staleTime: 60_000,
  })
  const assetAccounts = useMemo(
    () => flattenEligibleAssetAccounts(accountTree),
    [accountTree],
  )
  const effectiveFor = (code: string) =>
    effectiveSettings?.gateways.find((g) => g.code === code)?.effective
  const globalDefaults = effectiveSettings?.global

  const [expandedGateways, setExpandedGateways] = useState<Record<string, boolean>>({})
  const [gatewayEditData, setGatewayEditData] = useState<Record<string, any>>({})
  const [logoPickerCode, setLogoPickerCode] = useState<string | null>(null)

  const updateOptionMut = useMutation({
    mutationFn: ({ type, data }: { type: string; data: { enabled?: boolean } }) =>
      gatewayApi.updateOption(type, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['payment-options'] })
      toast.success('Payment option updated successfully')
    },
  })

  const updateGatewayMut = useMutation({
    mutationFn: ({ code, data }: { code: string; data: any }) =>
      gatewayApi.updateGateway(code, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['payment-options'] })
      queryClient.invalidateQueries({ queryKey: ['admin-gateways'] })
      queryClient.invalidateQueries({ queryKey: ['payment-effective-settings'] })
      toast.success('Gateway settings updated successfully')
    },
  })

  const initGatewayEdit = (g: GatewayConfig) => {
    if (gatewayEditData[g.code]) return
    setGatewayEditData(prev => ({
      ...prev,
      [g.code]: {
        name: g.name,
        type: g.type,
        paymentOptionType: g.paymentOptionType,
        sortOrder: g.sortOrder,
        enabled: g.enabled,
        mode: g.mode || (g.type === 'api' ? 'sandbox' : 'personal'),
        phoneNumber: g.phoneNumber || '',
        credentials: g.credentials || {},
        accountId: g.accountId ?? null,
        staffAutoVerifiedOverride: g.staffAutoVerifiedOverride ?? null,
        editAllowedOverride: g.editAllowedOverride ?? null,
        showOnStorefront: g.showOnStorefront ?? false,
        showOnAdmin: g.showOnAdmin ?? false,
        showOnPos: g.showOnPos ?? false,
        logoUrl: g.logoUrl ?? null,
      },
    }))
  }

  const handleToggleExpand = (g: GatewayConfig) => {
    initGatewayEdit(g)
    setExpandedGateways(prev => ({ ...prev, [g.code]: !prev[g.code] }))
  }

  const isGatewayDirty = (g: GatewayConfig, d: any) => JSON.stringify(d) !== JSON.stringify({
    name: g.name, type: g.type, paymentOptionType: g.paymentOptionType,
    sortOrder: g.sortOrder, enabled: g.enabled,
    mode: g.mode || (g.type === 'api' ? 'sandbox' : 'personal'),
    phoneNumber: g.phoneNumber || '', credentials: g.credentials || {},
    accountId: g.accountId ?? null,
    staffAutoVerifiedOverride: g.staffAutoVerifiedOverride ?? null,
    editAllowedOverride: g.editAllowedOverride ?? null,
    showOnStorefront: g.showOnStorefront ?? false,
    showOnAdmin: g.showOnAdmin ?? false, showOnPos: g.showOnPos ?? false,
    logoUrl: g.logoUrl ?? null,
  })

  const handleGatewaySave = (code: string) => {
    const d = gatewayEditData[code]
    if (!d) return
    updateGatewayMut.mutate({ code, data: d })
  }

  const settlementAccountField = (g: GatewayConfig, d: any, compact = false) => (
    <div className={compact ? 'space-y-1.5' : 'space-y-2'}>
      <Label className='text-xs font-semibold'>Settlement account</Label>
      <Select
        value={d.accountId ?? 'none'}
        onValueChange={(v) =>
          setGatewayEditData((p) => ({
            ...p,
            [g.code]: { ...d, accountId: v === 'none' ? null : v },
          }))
        }
      >
        <SelectTrigger className='h-9 text-xs' aria-label={`${g.name} settlement account`}>
          <SelectValue placeholder='Not set' />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value='none'>Not set</SelectItem>
          {assetAccounts.map((a) => (
            <SelectItem key={a.id} value={a.id}>
              {a.name} ({a.code})
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {assetAccounts.length === 0 ? (
        <p className='text-[11px] text-amber-600 dark:text-amber-500'>
          No eligible accounts. Create an active asset leaf in Accounting → Chart of Accounts.
        </p>
      ) : (
        <p className='text-[11px] text-muted-foreground'>
          Payments on this gateway are stamped with this account. Leave “Not set” to show the warning badge.
        </p>
      )}
    </div>
  )

  // D6: per-surface visibility. The master enable switch stays global;
  // these only narrow where an enabled gateway can be picked for NEW
  // payments. Existing payments and refunds are never affected.
  const surfaceVisibilityField = (g: GatewayConfig, d: any) => {
    const surfaces = [
      { key: 'showOnStorefront', label: 'Website (online checkout)' },
      { key: 'showOnAdmin', label: 'Admin panel' },
      { key: 'showOnPos', label: 'POS' },
    ] as const
    return (
      <div className='space-y-2'>
        <Label className='text-xs font-semibold'>Visible on</Label>
        <div className='flex flex-wrap gap-x-5 gap-y-2'>
          {surfaces.map((s) => (
            <label key={s.key} className='flex items-center gap-2 text-xs'>
              <Switch
                checked={d[s.key] ?? true}
                onCheckedChange={(v) =>
                  setGatewayEditData((p) => ({ ...p, [g.code]: { ...d, [s.key]: v } }))
                }
              />
              {s.label}
            </label>
          ))}
        </div>
        <p className='text-[11px] text-muted-foreground'>
          Turning a surface off hides this gateway for new payments there. Existing payments and refunds keep working.
        </p>
      </div>
    )
  }

  // D6: gateway logo via the shared Media Picker; shown at checkout.
  const logoField = (g: GatewayConfig, d: any) => (
    <div className='space-y-2'>
      <Label className='text-xs font-semibold'>Gateway logo</Label>
      <div className='flex items-center gap-3'>
        {d.logoUrl ? (
          <img loading='lazy' src={d.logoUrl} alt={`${g.name} logo`} className='h-9 w-9 rounded-md border bg-white object-contain p-0.5' />
        ) : (
          <div className='flex h-9 w-9 items-center justify-center rounded-md border bg-muted/40 text-muted-foreground'>
            <ImagePlus className='h-4 w-4' />
          </div>
        )}
        <Button type='button' size='sm' variant='outline' onClick={() => setLogoPickerCode(g.code)}>
          {d.logoUrl ? 'Change logo' : 'Choose logo'}
        </Button>
        {d.logoUrl && (
          <Button
            type='button'
            size='sm'
            variant='ghost'
            onClick={() => setGatewayEditData((p) => ({ ...p, [g.code]: { ...d, logoUrl: null } }))}
          >
            <X className='h-3.5 w-3.5 mr-1' /> Remove
          </Button>
        )}
      </div>
      <MediaPicker
        open={logoPickerCode === g.code}
        onOpenChange={(open) => setLogoPickerCode(open ? g.code : null)}
        selected={d.logoUrl ? [d.logoUrl] : []}
        multiple={false}
        onSelect={(urls) =>
          setGatewayEditData((p) => ({ ...p, [g.code]: { ...d, logoUrl: urls[0] ?? null } }))
        }
      />
    </div>
  )

  const noSettlementBadge = (g: GatewayConfig) =>
    g.accountId ? null : (
      <Badge variant='warning' className='text-[10px] font-medium'>
        No settlement account
      </Badge>
    )

  if (isLoading) return (
    <div className='flex items-center justify-center min-h-[400px]'>
      <EcoMateLoader size='lg' />
    </div>
  )

  const optionIcons: Record<string, any> = {
    FULL_PAYMENT: ShieldCheck,
    PARTIAL_PAYMENT: Zap,
    CASH_ON_DELIVERY: Truck,
  }

  return (
    <div className='space-y-6 w-full pb-10'>
      <div className='space-y-0.5'>
        <h2 className='flex items-center gap-2 text-xl font-bold tracking-tight'>Payment Gateways<PageInfo text="Manage your store's payment options and gateway configurations." /></h2>
      </div>

      {/* SECTION A: Payment Options */}
      <div className='space-y-3'>
        <div className='flex items-center gap-2 px-1'>
          <Settings2 className='h-4 w-4 text-primary' />
          <h3 className='text-xs font-bold uppercase tracking-wider'>Payment Options</h3>
        </div>
        <p className='px-1 text-[11px] text-muted-foreground'>
          These switches control the <b>website checkout only</b> — the admin panel and POS always see every
          payment option. Which gateways appear on each surface is set per gateway below.
        </p>
        <div className='grid gap-3 md:grid-cols-3'>
          {(optionsData || []).sort((a, b) => a.sortOrder - b.sortOrder).map(option => {
            const Icon = optionIcons[option.type] || ShieldCheck
            const isCod = option.type === 'CASH_ON_DELIVERY'
            return (
              <Card key={option.id} className='rounded-[4px] border shadow-sm'>
                <CardContent className='p-3 flex items-center justify-between gap-3'>
                  <div className='flex items-center gap-3'>
                    <div className={cn('p-1.5 rounded-lg border shadow-sm shrink-0', isCod ? 'bg-background' : 'bg-primary/5')}>
                      <Icon className='h-4 w-4 text-primary' />
                    </div>
                    <div className='space-y-0.5'>
                      <CardTitle className='text-sm'>{option.name}</CardTitle>
                      {option.description && (
                        <CardDescription className='text-[11px]'>{option.description}</CardDescription>
                      )}
                      {optionNeedsGatewayWarning(option, anyEnabledOnlineGateway) && (
                        <span className='inline-flex items-center gap-1 rounded-[4px] bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 ring-1 ring-inset ring-amber-600/20 dark:bg-amber-950 dark:text-amber-300'>
                          <AlertTriangle className='h-3 w-3' /> No gateway enabled
                        </span>
                      )}
                    </div>
                  </div>
                  <div className='flex items-center gap-2.5 shrink-0'>
                    <Switch
                      checked={option.enabled}
                      onCheckedChange={(v) => updateOptionMut.mutate({ type: option.type, data: { enabled: v } })}
                    />
                    <span className='text-[10px] font-bold uppercase tracking-wider text-muted-foreground'>
                      {option.enabled ? 'Active' : 'Inactive'}
                    </span>
                  </div>
                </CardContent>
              </Card>
            )
          })}
        </div>
      </div>

      {/* SECTION B: Payment Gateways */}
      {(optionsData || []).filter(o => o.gateways?.length).map(option => {
        const GroupIcon = optionIcons[option.type] || ShieldCheck
        return (
          <div key={option.type} className='space-y-3 pt-1'>
            <div className='flex items-center gap-2 px-1'>
              <GroupIcon className='h-4 w-4 text-primary' />
              <h3 className='text-xs font-bold uppercase tracking-wider'>{option.name} Gateways</h3>
            </div>
            <div className='grid gap-2.5'>
              {[...option.gateways].sort((a, b) => a.sortOrder - b.sortOrder).map(g => {
                const isCashType = g.type === 'cash'
                const isOpen = expandedGateways[g.code]
                const d = gatewayEditData[g.code] || {
                  name: g.name,
                  type: g.type,
                  paymentOptionType: g.paymentOptionType,
                  sortOrder: g.sortOrder,
                  enabled: g.enabled,
                  mode: g.mode || 'personal',
                  phoneNumber: g.phoneNumber || '',
                  credentials: g.credentials || {},
                  accountId: g.accountId ?? null,
                  staffAutoVerifiedOverride: g.staffAutoVerifiedOverride ?? null,
                  editAllowedOverride: g.editAllowedOverride ?? null,
                  showOnStorefront: g.showOnStorefront ?? false,
                  showOnAdmin: g.showOnAdmin ?? false,
                  showOnPos: g.showOnPos ?? false,
                  logoUrl: g.logoUrl ?? null,
                }

                if (isCashType) {
                  return (
                    <Card key={g.id} className='rounded-[4px] border shadow-sm'>
                      <CardContent className='p-3.5 space-y-2.5'>
                        <div className='flex items-center justify-between'>
                          <div className='flex items-center gap-3'>
                            <div className='p-1.5 rounded-lg bg-background border shadow-sm'>
                              <Truck className='h-4 w-4 text-primary' />
                            </div>
                            <div className='space-y-0.5'>
                              <CardTitle className='text-sm flex items-center gap-2'>
                                {g.name}
                                {noSettlementBadge(g)}
                              </CardTitle>
                              <CardDescription className='text-[11px]'>Allow customers to pay when they receive the order.{g.account ? ` Settles to ${g.account.name} (${g.account.code}).` : ''}</CardDescription>
                            </div>
                          </div>
                          <div className='flex items-center gap-2.5'>
                            <Switch
                              checked={g.enabled}
                              onCheckedChange={(v) => updateGatewayMut.mutate({ code: g.code, data: { enabled: v } })}
                            />
                            <span className='text-[10px] font-bold uppercase tracking-wider text-muted-foreground'>
                              {g.enabled ? 'Active' : 'Inactive'}
                            </span>
                          </div>
                        </div>
                        <div className='flex items-end gap-2 border-t pt-3'>
                          <div className='flex-1'>{settlementAccountField(g, d, true)}</div>
                          <Button
                            size='sm'
                            onClick={() => updateGatewayMut.mutate({ code: g.code, data: d })}
                            disabled={updateGatewayMut.isPending || !isGatewayDirty(g, d)}
                          >
                            {updateGatewayMut.isPending ? <EcoMateLoader size='sm' className='mr-2 text-white dark:text-white' /> : <Save className='h-3.5 w-3.5 mr-2' />}
                            Save
                          </Button>
                        </div>
                        <div className='grid gap-3 border-t pt-3 sm:grid-cols-2'>
                          {surfaceVisibilityField(g, d)}
                          {logoField(g, d)}
                        </div>
                      </CardContent>
                    </Card>
                  )
                }

                return (
                  <Card key={g.id} className={cn('transition-all duration-200 border shadow-sm overflow-hidden', isOpen ? 'ring-1 ring-primary' : 'hover:border-muted-foreground/20')}>
                    <div className='px-3.5 py-3 cursor-pointer flex items-center justify-between gap-3' onClick={() => handleToggleExpand(g)}>
                      <div className='flex items-center gap-3'>
                        <PaymentLogo method={g.code} size='sm' showName={false} />
                        <div className='space-y-0.5'>
                          <CardTitle className='text-sm flex items-center gap-2'>
                            {g.name}
                            {(g as any).unconfigured && (
                              <Badge variant='outline' className='rounded-[4px] text-[10px] font-medium'>Not configured</Badge>
                            )}
                            {g.enabled && <CheckCircle2 className='h-3 w-3 text-green-500' />}
                            {noSettlementBadge(g)}
                          </CardTitle>
                          <CardDescription className='text-[11px]'>
                            {g.type === 'api' ? 'Automatic payment via API' : 'Manual payment with number verification'}
                            {g.account ? ` · Settles to ${g.account.name} (${g.account.code})` : ''}
                          </CardDescription>
                          <div className='flex gap-1 pt-0.5' aria-label={`${g.name} surface visibility`}>
                            {([
                              ['Web', d.showOnStorefront ?? true],
                              ['Admin', d.showOnAdmin ?? true],
                              ['POS', d.showOnPos ?? true],
                            ] as const).map(([label, on]) => (
                              <span
                                key={label}
                                className={cn(
                                  'rounded bg-muted/70 px-1.5 py-0.5 text-[10px] font-medium leading-none',
                                  on ? 'text-foreground/80' : 'text-muted-foreground opacity-40',
                                )}
                              >
                                {label}
                              </span>
                            ))}
                          </div>
                        </div>
                      </div>
                      <div className='flex items-center gap-3'>
                        <Switch 
                          checked={d.enabled} 
                          onCheckedChange={(v) => { 
                            initGatewayEdit(g); 
                            const currentMode = d.mode || g.mode || (g.type === 'api' ? 'sandbox' : 'personal');
                            const currentPhone = d.phoneNumber || g.phoneNumber || '';
                            const currentCreds = d.credentials || g.credentials || {};
                            
                            const updated = { 
                              enabled: v, 
                              mode: currentMode,
                              phoneNumber: currentPhone,
                              credentials: currentCreds,
                              accountId: d.accountId ?? g.accountId ?? null,
                              staffAutoVerifiedOverride: d.staffAutoVerifiedOverride ?? null,
                              editAllowedOverride: d.editAllowedOverride ?? null,
                              showOnStorefront: d.showOnStorefront ?? g.showOnStorefront ?? true,
                              showOnAdmin: d.showOnAdmin ?? g.showOnAdmin ?? true,
                              showOnPos: d.showOnPos ?? g.showOnPos ?? true,
                              logoUrl: d.logoUrl ?? g.logoUrl ?? null,
                            };
                            setGatewayEditData(p => ({ ...p, [g.code]: updated }));
                            
                            updateGatewayMut.mutate({ 
                              code: g.code, 
                              data: {
                                name: g.name,
                                type: g.type,
                                paymentOptionType: g.paymentOptionType,
                                enabled: v,
                                mode: currentMode,
                                phoneNumber: currentPhone,
                                credentials: currentCreds,
                                accountId: d.accountId ?? g.accountId ?? null,
                                sortOrder: g.sortOrder,
                                staffAutoVerifiedOverride: d.staffAutoVerifiedOverride ?? null,
                                editAllowedOverride: d.editAllowedOverride ?? null,
                                showOnStorefront: d.showOnStorefront ?? g.showOnStorefront ?? true,
                                showOnAdmin: d.showOnAdmin ?? g.showOnAdmin ?? true,
                                showOnPos: d.showOnPos ?? g.showOnPos ?? true,
                                logoUrl: d.logoUrl ?? g.logoUrl ?? null,
                              } 
                            });
                          }} 
                          onClick={e => e.stopPropagation()} 
                        />
                        {isOpen ? <ChevronUp className='h-4 w-4 text-muted-foreground' /> : <ChevronDown className='h-4 w-4 text-muted-foreground' />}
                      </div>
                    </div>
                    {isOpen && (
                      <CardContent className='p-3.5 pt-0 border-t bg-muted/5 animate-in fade-in slide-in-from-top-1'>
                        {g.type === 'api' ? (
                          <div className='pt-3.5 grid gap-4 md:grid-cols-12'>
                            <div className='md:col-span-7 space-y-4'>
                              <div className='space-y-2'>
                                <Label className='text-xs font-semibold'>API Environment</Label>
                                <Select value={d.mode || 'sandbox'} onValueChange={v => setGatewayEditData(p => ({ ...p, [g.code]: { ...d, mode: v } }))}>
                                  <SelectTrigger className='h-9'><SelectValue placeholder='Select' /></SelectTrigger>
                                  <SelectContent>
                                    <SelectItem value='sandbox'>Sandbox (Testing Mode)</SelectItem>
                                    <SelectItem value='production'>Production (Live Mode)</SelectItem>
                                  </SelectContent>
                                </Select>
                              </div>
                              {g.code === 'piprapay' ? (
                              <div className='grid gap-4 sm:grid-cols-2'>
                                <div className='space-y-2'>
                                  <Label className='text-xs font-semibold'>PipraPay Base URL</Label>
                                  <Input className='h-9' value={d.credentials?.baseUrl || ''} onChange={e => setGatewayEditData(p => ({ ...p, [g.code]: { ...d, credentials: { ...d.credentials, baseUrl: e.target.value } } }))} placeholder={(g.credentialKeys || []).includes('baseUrl') && !d.credentials?.baseUrl ? 'Saved — leave blank to keep' : 'https://your-piprapay-instance.example'} />
                                </div>
                                <div className='space-y-2'>
                                  <Label className='text-xs font-semibold'>PipraPay API Key</Label>
                                  <Input className='h-9' type='password' value={d.credentials?.apiKey || ''} onChange={e => setGatewayEditData(p => ({ ...p, [g.code]: { ...d, credentials: { ...d.credentials, apiKey: e.target.value } } }))} placeholder={(g.credentialKeys || []).includes('apiKey') && !d.credentials?.apiKey ? 'Saved — leave blank to keep' : 'API Key'} />
                                </div>
                              </div>
                              ) : (
                              <div className='grid gap-4 sm:grid-cols-2'>
                                <div className='space-y-2'>
                                  <Label className='text-xs font-semibold'>App Key</Label>
                                  <Input className='h-9' value={d.credentials?.appKey || ''} onChange={e => setGatewayEditData(p => ({ ...p, [g.code]: { ...d, credentials: { ...d.credentials, appKey: e.target.value } } }))} placeholder={(g.credentialKeys || []).includes('appKey') && !d.credentials?.appKey ? 'Saved — leave blank to keep' : 'App Key'} />
                                </div>
                                <div className='space-y-2'>
                                  <Label className='text-xs font-semibold'>App Secret</Label>
                                  <Input className='h-9' type='password' value={d.credentials?.appSecret || ''} onChange={e => setGatewayEditData(p => ({ ...p, [g.code]: { ...d, credentials: { ...d.credentials, appSecret: e.target.value } } }))} placeholder={(g.credentialKeys || []).includes('appSecret') && !d.credentials?.appSecret ? 'Saved — leave blank to keep' : 'App Secret'} />
                                </div>
                                <div className='space-y-2'>
                                  <Label className='text-xs font-semibold'>API Username</Label>
                                  <Input className='h-9' value={d.credentials?.username || ''} onChange={e => setGatewayEditData(p => ({ ...p, [g.code]: { ...d, credentials: { ...d.credentials, username: e.target.value } } }))} placeholder={(g.credentialKeys || []).includes('username') && !d.credentials?.username ? 'Saved — leave blank to keep' : 'Username'} />
                                </div>
                                <div className='space-y-2'>
                                  <Label className='text-xs font-semibold'>API Password</Label>
                                  <Input className='h-9' type='password' value={d.credentials?.password || ''} onChange={e => setGatewayEditData(p => ({ ...p, [g.code]: { ...d, credentials: { ...d.credentials, password: e.target.value } } }))} placeholder={(g.credentialKeys || []).includes('password') && !d.credentials?.password ? 'Saved — leave blank to keep' : 'Password'} />
                                </div>
                              </div>
                              )}
                              {settlementAccountField(g, d)}
                              <div className='grid gap-4 sm:grid-cols-2'>
                                {surfaceVisibilityField(g, d)}
                                {logoField(g, d)}
                              </div>
                            </div>
                            <div className='md:col-span-5 space-y-4'>
                              <div className='rounded-lg bg-background border p-3 space-y-3'>
                                <div className='flex items-center gap-2 font-semibold text-xs text-primary'>
                                  <Settings2 className='h-3.5 w-3.5' />
                                  <span>Integration Guide</span>
                                </div>
                                <ul className='text-[10px] space-y-2 text-muted-foreground'>
                                  <li className='flex gap-2'><Info className='h-3 w-3 shrink-0 mt-0.5' /> Use <b>Sandbox</b> credentials for local testing.</li>
                                  <li className='flex gap-2'><Info className='h-3 w-3 shrink-0 mt-0.5' /> <b>Production</b> credentials require official approval.</li>
                                  {g.code === 'piprapay'
                                    ? <li className='flex gap-2'><Info className='h-3 w-3 shrink-0 mt-0.5' /> Enter your PipraPay instance base URL and API key. PipraPay stays hidden at checkout until both are saved.</li>
                                    : <li className='flex gap-2'><Info className='h-3 w-3 shrink-0 mt-0.5' /> Check official <a href='https://developer.bka.sh/' target='_blank' rel='noreferrer' className='text-primary hover:underline'>bKash Documentation</a> for keys.</li>}
                                </ul>
                                <Separator className='my-2' />
                                <Button size='sm' className='w-full' onClick={() => handleGatewaySave(g.code)} disabled={updateGatewayMut.isPending || !isGatewayDirty(g, d)}>
                                  {updateGatewayMut.isPending ? <EcoMateLoader size='sm' className='mr-2 text-white dark:text-white' /> : <Save className='h-3.5 w-3.5 mr-2' />}
                                  Save API Settings
                                </Button>
                              </div>
                            </div>
                          </div>
                        ) : (
                          <div className='pt-3.5 grid gap-3.5 sm:grid-cols-2'>
                            <div className='space-y-2'>
                              <Label className='text-xs font-semibold'>Account Type</Label>
                              <Select value={d.mode || 'personal'} onValueChange={v => setGatewayEditData(p => ({ ...p, [g.code]: { ...d, mode: v } }))}>
                                <SelectTrigger className='h-9'><SelectValue placeholder='Select' /></SelectTrigger>
                                <SelectContent>
                                  <SelectItem value='personal'>Personal</SelectItem>
                                  <SelectItem value='agent'>Agent</SelectItem>
                                  <SelectItem value='merchant'>Merchant</SelectItem>
                                </SelectContent>
                              </Select>
                            </div>
                            {g.code === 'bank' ? (
                              <div className='sm:col-span-2'>
                                <BankAccountManager />
                              </div>
                            ) : (
                              <div className='space-y-2'>
                                <Label className='text-xs font-semibold flex items-center gap-1.5'><Phone className='h-3 w-3' /> Phone Number</Label>
                                <Input className='h-9' value={d.phoneNumber || ''} onChange={e => setGatewayEditData(p => ({ ...p, [g.code]: { ...d, phoneNumber: e.target.value } }))} placeholder='01XXXXXXXXX' />
                              </div>
                            )}
                            <div className='sm:col-span-2'>
                              {settlementAccountField(g, d)}
                            </div>
                            <div className='sm:col-span-2'>
                              {surfaceVisibilityField(g, d)}
                            </div>
                            <div className='sm:col-span-2'>
                              {logoField(g, d)}
                            </div>
                            {g.type === 'manual' && (
                              <div className='sm:col-span-2 space-y-3 rounded-lg border bg-background p-3'>
                                <p className='text-[11px] text-muted-foreground'>
                                  Per-gateway overrides — leave on “Use global default” to follow the Global Payment Defaults below the gateway list.
                                </p>
                                <GatewayOverrideRow
                                  label='Staff manual payments auto-verified'
                                  value={d.staffAutoVerifiedOverride ?? null}
                                  effective={d.staffAutoVerifiedOverride ?? effectiveFor(g.code)?.staffAutoVerified ?? globalDefaults?.staffAutoVerified ?? true}
                                  onChange={(v) => setGatewayEditData(p => ({ ...p, [g.code]: { ...d, staffAutoVerifiedOverride: v } }))}
                                />
                                <GatewayOverrideRow
                                  label='Staff may edit recorded payments'
                                  value={d.editAllowedOverride ?? null}
                                  effective={d.editAllowedOverride ?? effectiveFor(g.code)?.editAllowed ?? globalDefaults?.editAllowed ?? false}
                                  onChange={(v) => setGatewayEditData(p => ({ ...p, [g.code]: { ...d, editAllowedOverride: v } }))}
                                />
                              </div>
                            )}
                            <div className='sm:col-span-2 flex justify-end'>
                              <Button size='sm' onClick={() => handleGatewaySave(g.code)} disabled={updateGatewayMut.isPending || !isGatewayDirty(g, d)}>
                                {updateGatewayMut.isPending ? <EcoMateLoader size='sm' className='mr-2 text-white dark:text-white' /> : <Save className='h-3.5 w-3.5 mr-2' />}
                                Save Configuration
                              </Button>
                            </div>
                          </div>
                        )}
                      </CardContent>
                    )}
                  </Card>
                )
              })}
            </div>
          </div>
        )
      })}

      {/* SECTION C: Global Payment Defaults — deliberately BELOW the gateway
          list (D, owner-locked): they are store-wide fallbacks, not gateway
          state. Each manual gateway can override them individually. */}
      <div className='space-y-3 pt-1'>
        <div className='flex items-center gap-2 px-1'>
          <ShieldCheck className='h-4 w-4 text-primary' />
          <h3 className='text-xs font-bold uppercase tracking-wider'>Global Payment Defaults</h3>
        </div>
        <GlobalPaymentDefaults />
      </div>
    </div>
  )
}
