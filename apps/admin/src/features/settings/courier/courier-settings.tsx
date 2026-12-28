import { useState, useEffect, useMemo } from 'react'
import { Link } from '@tanstack/react-router'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { apiClient } from '@/lib/api-client'
import { useEntitlementsStore } from '@/stores/entitlements-store'
import { courierLogos } from './courier-logos'
import { CourierAccountsManager } from './courier-accounts-manager'
import { MULTIPLE_COURIER_ACCOUNTS_FEATURE } from './courier-accounts-api'
import { unconfiguredCouriers, webhookBannerCopy, type WebhookStatusPayload } from './webhook-status'
import {
  COURIER_CREDENTIAL_FIELD_LABELS,
  missingCourierCredentials,
  resolveCourierConnectionState,
} from './courier-connection-state'
import { useSteadfastSets } from '@/features/dispatch/steadfast-set-picker'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Save, Plus, CheckCircle2, XCircle, ExternalLink, Webhook, Copy, RefreshCw, Eye, EyeOff, AlertCircle, AlertTriangle, FileText, ChevronDown, ChevronUp } from 'lucide-react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { PageInfo } from '@/components/page-info'
import { useAdminLanguage } from '@/lib/language'

const webhookBase = (() => {
  const apiUrl = import.meta.env.VITE_API_URL
  if (apiUrl) {
    const base = apiUrl.replace(/\/+$/, '')
    if (base.startsWith('/')) {
      return `${window.location.origin}${base}/webhooks/courier`
    }
    return `${base}/webhooks/courier`
  }
  if (typeof window !== 'undefined') {
    return `${window.location.origin}/api/webhooks/courier`
  }
  return '/api/webhooks/courier'
})()

const courierApi = {
  listCreds: () => apiClient.get('/couriers/credentials'),
  revealCreds: (courier: string) => apiClient.get(`/couriers/credentials/${courier}/reveal`),
  updateCreds: (courier: string, d: Record<string, unknown>) => apiClient.put(`/couriers/credentials/${courier}`, d),
  // D1: the enable switch persists on its own — writes ONLY `enabled`, so it
  // never commits half-typed credentials or resets the legacy credentials JSON.
  setEnabled: (courier: string, enabled: boolean) => apiClient.patch(`/couriers/credentials/${courier}/enabled`, { enabled }),
  generateWebhookSecret: (courier: string) => apiClient.post(`/couriers/credentials/${courier}/generate-webhook-secret`, {}),
  defaultNote: () => apiClient.get('/couriers/default-note'),
  saveDefaultNote: (note: string) => apiClient.put('/couriers/default-note', { note }),
  webhookSummary: (courier: string) => apiClient.get(`/couriers/webhook-attempts/summary/${courier}`),
  webhookAttempts: (courier: string, limit?: number) => apiClient.get(`/couriers/webhook-attempts?courier=${courier}&limit=${limit ?? 20}`),
  webhookStatus: () => apiClient.get('/couriers/webhook-status'),
}

interface CourierFormState {
  enabled: boolean; apiKey: string; secretKey: string; username: string
  password: string; clientId: string; clientSecret: string; clientContext: string
  storeId: string; shopId: string; mode: string
  webhookSecret?: string; pathaoIntegrationSecret?: string
}

interface CourierInfo {
  name: string; color: string; fields: (keyof CourierFormState)[]; guide: string; docUrl?: string
  integrationField?: keyof CourierFormState
}

const courierInfo: Record<string, CourierInfo> = {
  steadfast: {
    name: 'Steadfast', color: '#0EA5E9',
    fields: ['apiKey', 'secretKey'],
    guide: 'Get your API Key and Secret Key from Steadfast Merchant Panel → Settings → API.',
    docUrl: 'https://portal.packzy.com',
  },
  pathao: {
    name: 'Pathao', color: '#F97316',
    fields: ['clientId', 'clientSecret', 'username', 'password', 'storeId'],
    guide: 'Get credentials from Pathao Merchant Portal. Store ID found in Store Settings. Pathao sends your registered webhook Secret in the X-PATHAO-Signature header — put that exact Secret in the Webhook Secret box below (NOT the integration token).',
    docUrl: 'https://merchant.pathao.com',
    integrationField: 'pathaoIntegrationSecret',
  },
  redx: {
    name: 'RedX', color: '#EF4444',
    fields: ['apiKey', 'username', 'password', 'shopId'],
    guide: 'API Access Token from RedX Merchant Dashboard → Developer API. Username/Password for merchant login. Shop ID found in dashboard settings.',
    docUrl: 'https://redx.com.bd/developer-api/',
  },
  carrybee: {
    name: 'Carrybee', color: '#8B5CF6',
    fields: ['clientId', 'clientSecret', 'clientContext', 'username', 'password', 'storeId'],
    guide: 'Client ID/Secret/Context from Carrybee Developer Portal → Applications. Username/Password for merchant portal login (customer history). Store ID for dispatch.',
    docUrl: 'https://developers.carrybee.com',
  },
}

const defaultForm: CourierFormState = {
  enabled: false, apiKey: '', secretKey: '', username: '',
  password: '', clientId: '', clientSecret: '', clientContext: '',
  storeId: '', shopId: '', mode: 'sandbox',
  webhookSecret: '', pathaoIntegrationSecret: '',
}

function formatDate(d: string | null): string {
  if (!d) return '—'
  return new Date(d).toLocaleString('en-US', { timeZone: 'Asia/Dhaka' })
}

function outcomeBadge(outcome: string): { variant: 'default' | 'destructive' | 'outline'; label: string } {
  switch (outcome) {
    case 'SUCCESS': return { variant: 'default', label: 'Success' }
    case 'AUTH_FAILED':
    case 'AUTH_HEADER_MISSING':
    case 'AUTH_FORMAT_INVALID': return { variant: 'destructive', label: outcome.replace(/_/g, ' ') }
    case 'RATE_LIMITED': return { variant: 'destructive', label: 'Rate Limited' }
    case 'ORDER_NOT_FOUND': return { variant: 'destructive', label: 'Order Not Found' }
    case 'PROCESSING_ERROR': return { variant: 'destructive', label: 'Processing Error' }
    case 'PAYLOAD_INVALID': return { variant: 'destructive', label: 'Invalid Payload' }
    default: return { variant: 'outline', label: outcome.replace(/_/g, ' ') }
  }
}

export function CourierSettings() {
  // One surface, one language; text-less (labels/buttons only,
  // guidance behind hover titles, teaching in Help & Tutorial).
  const bn = useAdminLanguage().language === 'bn'
  const t = (en: string, bnText: string) => (bn ? bnText : en)
  const queryClient = useQueryClient()
  const { data: creds, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['courier-creds'],
    queryFn: () => courierApi.listCreds().then(r => r.data),
  })

  const [forms, setForms] = useState<Record<string, CourierFormState>>({})
  const hasFeature = useEntitlementsStore((s) => s.hasFeature)
  // Subscribe to the list itself too: locked providers must disappear
  // the moment entitlements land, not on the next unrelated render.
  const entitledFeatures = useEntitlementsStore((s) => s.features)
  // Steadfast may authenticate through a default credential set even when the
  // legacy single row below has no keys — the label must not warn in that case.
  const { data: steadfastSets } = useSteadfastSets()
  const hasDefaultSteadfastSet = (steadfastSets ?? []).some(
    (s) => s.isDefault && s.hasApiKey && s.hasSecret,
  )

  const rawList = Array.isArray(creds) ? creds : (creds as Record<string, unknown>)?.data as unknown[] || []
  const list = useMemo(
    () => rawList.filter((c) => hasFeature(`courier_${(c as Record<string, unknown>)['courier'] as string}`)),
    // entitledFeatures is the reactive trigger; hasFeature reads it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rawList, hasFeature, entitledFeatures],
  )

  // X1: a tenant with no CourierCredentials rows (or a missing row
  // for an entitled courier) had no way in — the empty state only
  // offered Refresh. Entitled-but-absent couriers get an Add CTA;
  // clicking opens the normal card locally and Save Credentials
  // upserts the row (backend INSERT ... ON CONFLICT). Unentitled
  // couriers are never named (hidden, config truth).
  const [addedCouriers, setAddedCouriers] = useState<string[]>([])
  const entitledCouriers = Object.keys(courierInfo).filter((c) =>
    hasFeature(`courier_${c}`),
  )
  const presentCouriers = new Set(
    list.map((c) => (c as Record<string, unknown>)['courier'] as string),
  )
  const missingEntitled = entitledCouriers.filter(
    (c) => !presentCouriers.has(c) && !addedCouriers.includes(c),
  )
  const displayList = [
    ...list,
    ...addedCouriers
      .filter((c) => entitledCouriers.includes(c) && !presentCouriers.has(c))
      .map((courier) => ({ courier })),
  ]

  // SECURITY (2026-10-25): GET /couriers/credentials no longer returns
  // values — only fieldsPresent. Saved secrets stay blank in the form
  // ("Saved — leave blank to keep"); the backend treats blank as keep.
  const [savedFields, setSavedFields] = useState<Record<string, string[]>>({})

  // Owner-requested reveal (2026-10-31): a saved field's eye toggle fetches
  // that courier's stored values ONCE (per-courier reveal endpoint) and
  // shows them as selectable text so staff can read or mark-and-copy
  // manually. Deliberately NO copy buttons. Form state is untouched by
  // revealing — saving still sends only what staff typed (blank = keep).
  const [revealedValues, setRevealedValues] = useState<Record<string, Record<string, string>>>({})
  const [shownFields, setShownFields] = useState<Record<string, boolean>>({})
  const revealCourier = async (courier: string) => {
    if (revealedValues[courier]) return
    try {
      const r = await courierApi.revealCreds(courier)
      setRevealedValues(prev => ({ ...prev, [courier]: (r.data as any)?.values || {} }))
    } catch {
      toast.error(t('Could not load the saved value', 'সেভ করা মান লোড হয়নি'))
    }
  }
  const toggleFieldShown = (courier: string, field: string) => {
    const key = `${courier}:${field}`
    const next = !shownFields[key]
    setShownFields(prev => ({ ...prev, [key]: next }))
    if (next) void revealCourier(courier)
  }
  const effectiveValues = (courier: string, form: CourierFormState) => {
    const saved = savedFields[courier] || []
    const out: Record<string, unknown> = { ...(form as unknown as Record<string, unknown>) }
    for (const field of saved) {
      if (!out[field]) out[field] = 'saved'
    }
    return out
  }

  useEffect(() => {
    if (list.length > 0) {
      const f: Record<string, CourierFormState> = {}
      const s: Record<string, string[]> = {}
      for (const c of list as Record<string, unknown>[]) {
        const courier = c['courier'] as string
        s[courier] = Array.isArray(c['fieldsPresent']) ? (c['fieldsPresent'] as string[]) : []
        f[courier] = {
          enabled: c['enabled'] as boolean || false,
          apiKey: (c['apiKey'] as string) || (c['credentials'] as Record<string, string>)?.['apiKey'] || '',
          secretKey: (c['secretKey'] as string) || (c['credentials'] as Record<string, string>)?.['secretKey'] || '',
          username: (c['username'] as string) || (c['credentials'] as Record<string, string>)?.['username'] || '',
          password: (c['password'] as string) || (c['credentials'] as Record<string, string>)?.['password'] || '',
          clientId: (c['clientId'] as string) || (c['credentials'] as Record<string, string>)?.['clientId'] || '',
          clientSecret: (c['clientSecret'] as string) || (c['credentials'] as Record<string, string>)?.['clientSecret'] || '',
          clientContext: (c['clientContext'] as string) || (c['credentials'] as Record<string, string>)?.['clientContext'] || '',
          storeId: (c['storeId'] as string) || (c['credentials'] as Record<string, string>)?.['storeId'] || '',
          shopId: (c['shopId'] as string) || (c['credentials'] as Record<string, string>)?.['shopId'] || '',
          mode: (c['mode'] as string) || 'sandbox',
          webhookSecret: (c['webhookSecret'] as string) || '',
          pathaoIntegrationSecret: (c['pathaoIntegrationSecret'] as string) || '',
        }
      }
      setForms(f)
      setSavedFields(s)
    }
  }, [list.length])

  const updateMut = useMutation({
    mutationFn: ({ courier, data }: { courier: string; data: Record<string, unknown> }) => courierApi.updateCreds(courier, data),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['courier-creds'] }); toast.success(t('Credentials saved', 'ক্রেডেনশিয়াল সেভ হয়েছে')) },
    onError: (e: unknown) => { toast.error((e as Error).message || t('Failed to save', 'সেভ হয়নি')) },
  })

  // D1: enabling/disabling is its own persisted action. The switch updates
  // optimistically, is disabled while the request is in flight, and rolls back
  // + reports the real error if the write fails (a reload can never silently
  // revert a toggle the user just made, and a failed toggle never claims success).
  const toggleEnabledMut = useMutation({
    mutationFn: ({ courier, enabled }: { courier: string; enabled: boolean; missingFieldLabels: string[] }) =>
      courierApi.setEnabled(courier, enabled),
    onSuccess: (_res, vars) => {
      const name = courierInfo[vars.courier]?.name ?? vars.courier
      if (vars.enabled && vars.missingFieldLabels.length > 0) {
        toast.warning(
          `${name} enabled — credentials missing (${vars.missingFieldLabels.join(', ')}). Dispatch will fail until they are added.`,
        )
      } else {
        toast.success(`${name} ${vars.enabled ? 'enabled' : 'disabled'}`)
      }
      queryClient.invalidateQueries({ queryKey: ['courier-creds'] })
    },
    onError: (e: unknown, vars) => {
      setForms((prev) => (
        prev[vars.courier]
          ? { ...prev, [vars.courier]: { ...prev[vars.courier], enabled: !vars.enabled } }
          : prev
      ))
      queryClient.invalidateQueries({ queryKey: ['courier-creds'] })
      toast.error((e as Error).message || 'Failed to update courier. The switch was reverted.')
    },
  })

  const handleToggleEnabled = (courier: string, enabled: boolean) => {
    const next = { ...(forms[courier] ?? defaultForm), enabled }
    // Optimistic: the switch reflects the intent immediately; onError reverts.
    setForms((prev) => ({ ...prev, [courier]: next }))
    const missing = missingCourierCredentials(courier, effectiveValues(courier, next))
    toggleEnabledMut.mutate({
      courier,
      enabled,
      // A managed Steadfast set covers the legacy row's empty keys.
      missingFieldLabels: courier === 'steadfast' && hasDefaultSteadfastSet
        ? []
        : missing.map((f) => COURIER_CREDENTIAL_FIELD_LABELS[f] ?? f),
    })
  }

  const [showSecret, setShowSecret] = useState<Record<string, boolean>>({})
  const [regenDialog, setRegenDialog] = useState<{ open: boolean; courier: string }>({ open: false, courier: '' })

  const { data: defaultNoteData, isLoading: noteLoading } = useQuery({
    queryKey: ['courier-default-note'],
    queryFn: () => courierApi.defaultNote().then(r => r.data?.note || ''),
  })
  const [defaultNote, setDefaultNote] = useState('')
  useEffect(() => { if (defaultNoteData !== undefined) setDefaultNote(defaultNoteData) }, [defaultNoteData])

  // Task 4: banner flag — couriers accepting webhooks without verification.
  const { data: webhookStatusData } = useQuery({
    queryKey: ['courier-webhook-status'],
    queryFn: () => courierApi.webhookStatus().then(r => (r.data ?? r) as WebhookStatusPayload),
  })
  // Locked/unentitled providers are hidden entirely (absent = hidden),
  // including from the webhook banner — never name a courier the plan
  // does not include.
  const webhookBanner = webhookBannerCopy(
    unconfiguredCouriers(webhookStatusData).filter((c) =>
      hasFeature(`courier_${c}`),
    ),
  )

  const saveDefaultNoteMut = useMutation({
    mutationFn: (note: string) => courierApi.saveDefaultNote(note),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['courier-default-note'] }); toast.success(t('Default note saved', 'ডিফল্ট নোট সেভ হয়েছে')) },
    onError: (e: unknown) => { toast.error((e as Error).message || t('Failed to save', 'সেভ হয়নি')) },
  })

  const generateWebhookMut = useMutation({
    mutationFn: (courier: string) => courierApi.generateWebhookSecret(courier),
    onSuccess: (res: unknown, courier) => {
      const response = res as { data?: { webhookSecret?: string }; webhookSecret?: string }
      const secret = response?.data?.webhookSecret || response?.webhookSecret
      if (secret) {
        setForms(prev => ({ ...prev, [courier]: { ...prev[courier], webhookSecret: secret } }))
        toast.success(t('Webhook secret generated', 'ওয়েবহুক সিক্রেট তৈরি হয়েছে'))
      }
      queryClient.invalidateQueries({ queryKey: ['courier-creds'] })
      setRegenDialog({ open: false, courier: '' })
    },
    onError: (e: unknown) => { toast.error((e as Error).message || t('Failed to generate secret', 'সিক্রেট তৈরি হয়নি')) },
  })

  if (isLoading) return <div className='flex justify-center py-12'><EcoMateLoader size='lg' /></div>

  if (isError) {
    const rawMessage =
      (error as any)?.response?.data?.message || (error as any)?.message || ''
    const planGated = /not included in (your|the current) plan/i.test(rawMessage)
    return (
      <div>
        <div className='flex items-center justify-between mb-6'>
          <div className='flex items-center gap-1.5'>
            <h2 className='text-2xl font-bold tracking-tight'>{t('Courier Integrations', 'কুরিয়ার ইন্টিগ্রেশন')}</h2>
          </div>
        </div>
        <div className='flex flex-col items-center justify-center p-8 border border-dashed rounded-lg bg-red-50/50 border-red-200 text-center max-w-lg mx-auto mt-8'>
          <XCircle className='h-10 w-10 text-red-500 mb-3' />
          <h3 className='text-base font-semibold text-red-900'>
            {planGated ? t('Courier is not in your plan', 'কুরিয়ার আপনার প্ল্যানে নেই') : t('Failed to load courier credentials', 'কুরিয়ার ক্রেডেনশিয়াল লোড হয়নি')}
          </h3>
          {!planGated && (
            <p className='text-sm text-red-700 mt-1 mb-4 font-mono text-xs'>
              {rawMessage || 'An unknown error occurred while communicating with the backend API.'}
            </p>
          )}
          {planGated ? (
            <Button size='sm' className='mt-3' asChild>
              <Link to='/mon/settings/plan'>{t('Upgrade plan', 'প্ল্যান আপগ্রেড করুন')}</Link>
            </Button>
          ) : (
            <Button size='sm' onClick={() => refetch()} className='gap-2'>
              <RefreshCw className='h-3.5 w-3.5' /> {t('Retry', 'আবার চেষ্টা')}
            </Button>
          )}
        </div>
      </div>
    )
  }

  if (displayList.length === 0) {
    return (
      <div>
        <div className='flex items-center justify-between mb-6'>
          <div className='flex items-center gap-1.5'>
            <h2 className='text-2xl font-bold tracking-tight'>{t('Courier Integrations', 'কুরিয়ার ইন্টিগ্রেশন')}</h2>
          </div>
        </div>
        <div className='flex flex-col items-center justify-center p-8 border border-dashed rounded-lg bg-muted/30 text-center max-w-lg mx-auto mt-8'>
          <AlertCircle className='h-10 w-10 text-muted-foreground mb-3' />
          {missingEntitled.length > 0 ? (
            <>
              <h3 className='text-base font-semibold text-foreground'>{t('No courier found', 'কোনো কুরিয়ার পাওয়া যায়নি')}</h3>
              <div className='mt-3 flex flex-wrap justify-center gap-2'>
                {missingEntitled.map((courier) => (
                  <Button
                    key={courier}
                    size='sm'
                    onClick={() => setAddedCouriers((prev) => [...prev, courier])}
                  >
                    <Plus className='h-3.5 w-3.5 mr-1' />
                    {t(
                      `Add ${courierInfo[courier].name}`,
                      `${courierInfo[courier].name} যোগ করুন`,
                    )}
                  </Button>
                ))}
              </div>
            </>
          ) : (
            <>
              {/* No entitled courier: locked providers stay hidden,
                  with no Retry/Refresh bait. */}
              <h3 className='text-base font-semibold text-foreground'>{t('No courier in your plan', 'আপনার প্ল্যানে কোনো কুরিয়ার নেই')}</h3>
              <Button size='sm' className='mt-3' asChild>
                <Link to='/mon/settings/plan'>{t('Upgrade plan', 'প্ল্যান আপগ্রেড করুন')}</Link>
              </Button>
            </>
          )}
        </div>
      </div>
    )
  }

  const handleSave = (courier: string) => {
    const f = forms[courier] ?? defaultForm
    updateMut.mutate({ courier, data: { ...f, credentials: {} } })
  }

  const fieldLabel: Record<string, string> = {
    apiKey: 'API Key', secretKey: 'Secret Key', username: 'Username (Merchant Login)',
    password: 'Password (Merchant Login)', clientId: 'Client ID', clientSecret: 'Client Secret',
    clientContext: 'Client Context', storeId: 'Store ID',
    shopId: 'Shop ID',
    pathaoIntegrationSecret: 'Pathao Integration Token (echo in response header)',
  }

  return (
    <div>
      <div className='flex items-center justify-between mb-6'>
        <div className='flex items-center gap-1.5'>
          <h2 className='text-2xl font-bold tracking-tight'>{t('Courier Integrations', 'কুরিয়ার ইন্টিগ্রেশন')}</h2>
        </div>
      </div>

      {webhookBanner && (
        <div className='flex items-start gap-2.5 mb-6 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200'>
          <AlertCircle className='h-4 w-4 mt-0.5 shrink-0' />
          <p>{webhookBanner}</p>
        </div>
      )}

      <Card className='mb-6 border-dashed'>
        <CardHeader className='pb-3'>
          <div className='flex items-center gap-2'>
            <FileText className='h-4 w-4 text-muted-foreground' />
            <CardTitle className='text-base'>{t('Default Office Note', 'ডিফল্ট অফিস নোট')}</CardTitle>
          </div>
        </CardHeader>
        <CardContent className='space-y-3'>
          <Textarea
            value={defaultNote}
            onChange={e => setDefaultNote(e.target.value)}
            placeholder={t('e.g. Handle with care — fragile items', 'যেমন: সাবধানে ধরুন — ভঙ্গুর জিনিস')}
            rows={3}
            className='resize-none text-sm'
          />
          <Button
            size='sm'
            onClick={() => saveDefaultNoteMut.mutate(defaultNote)}
            disabled={saveDefaultNoteMut.isPending || noteLoading}
            className='gap-2'
          >
            {saveDefaultNoteMut.isPending ? <EcoMateLoader size='sm' className='text-white dark:text-white' /> : <Save className='h-3.5 w-3.5' />}
            {t('Save Default Note', 'ডিফল্ট নোট সেভ করুন')}
          </Button>
        </CardContent>
      </Card>

      <div className='grid gap-4 md:grid-cols-2'>
        {displayList.map((c: Record<string, unknown>) => {
          const courier = c['courier'] as string
          const info = courierInfo[courier]
          const form = forms[courier] || defaultForm
          if (!info) return null

          const connection = resolveCourierConnectionState({
            courier,
            enabled: form.enabled,
            values: effectiveValues(courier, form),
            hasManagedCredentialSet: courier === 'steadfast' && hasDefaultSteadfastSet,
          })
          const togglePending = toggleEnabledMut.isPending && toggleEnabledMut.variables?.courier === courier
          const connectionToneClass = connection.tone === 'success'
            ? 'text-green-600'
            : connection.tone === 'warning'
              ? 'text-amber-600 dark:text-amber-400'
              : 'text-muted-foreground'

          return (
            <Card key={courier} className={form.enabled ? 'border-l-4' : ''} style={form.enabled ? { borderLeftColor: info.color } : {}}>
              <CardHeader className='pb-3'>
                <div className='flex items-center justify-between'>
                <div className='flex items-center gap-3'>
                  <img loading='lazy' src={courierLogos[courier]} alt={info.name} className='h-9 w-9 rounded-lg object-contain bg-muted p-1' />
                  <div>
                      <CardTitle className='text-base'>{info.name}</CardTitle>
                      <p
                        className={`text-xs flex items-center gap-1 ${connectionToneClass}`}
                        role='status'
                        aria-live='polite'
                        title={connection.state === 'enabled-credentials-missing'
                          ? `Missing: ${connection.missingFieldLabels.join(', ')}`
                          : undefined}
                      >
                        {connection.tone === 'success'
                          ? <CheckCircle2 className='h-3 w-3' aria-hidden='true' />
                          : connection.tone === 'warning'
                            ? <AlertTriangle className='h-3 w-3' aria-hidden='true' />
                            : <XCircle className='h-3 w-3' aria-hidden='true' />}
                        {bn
                          ? connection.state === 'connected'
                            ? 'কানেক্টেড'
                            : connection.state === 'disabled'
                              ? 'বন্ধ'
                              : 'ক্রেডেনশিয়াল বাকি'
                          : connection.label}
                      </p>
                    </div>
                  </div>
                  <Switch
                    checked={form.enabled}
                    onCheckedChange={(v) => handleToggleEnabled(courier, v)}
                    disabled={toggleEnabledMut.isPending}
                    aria-busy={togglePending || undefined}
                    aria-label={`${info.name} courier enabled`}
                  />
                </div>
              </CardHeader>
              <CardContent className='space-y-3'>
                <div className='flex gap-2'>
                  <Badge variant='outline' className='text-xs'>{form.mode === 'production' ? t('Production', 'প্রোডাকশন') : t('Sandbox', 'স্যান্ডবক্স')}</Badge>
                  <button
                    className='text-xs text-muted-foreground hover:text-primary'
                    onClick={() => setForms(prev => ({ ...prev, [courier]: { ...prev[courier], mode: (prev[courier] ?? defaultForm).mode === 'sandbox' ? 'production' : 'sandbox' } }))}
                  >
                    {t('Switch to', 'বদলে')} {form.mode === 'sandbox' ? t('Production', 'প্রোডাকশন') : t('Sandbox', 'স্যান্ডবক্স')}
                  </button>
                </div>

                {hasFeature(MULTIPLE_COURIER_ACCOUNTS_FEATURE) && (
                  <Badge
                    variant='outline'
                    className='text-[9px] px-1'
                    title={t(
                      'Used only when no account matches the order channel and no default account exists',
                      'অর্ডারের চ্যানেলের অ্যাকাউন্ট বা ডিফল্ট অ্যাকাউন্ট না থাকলেই শুধু এটা ব্যবহার হয়',
                    )}
                  >
                    {t('Legacy default', 'লিগ্যাসি ডিফল্ট')}
                  </Badge>
                )}
                <div className='space-y-2'>
                  {info.fields.map(field => {
                    const isSavedField = (savedFields[courier] || []).includes(field)
                    const shown = !!shownFields[`${courier}:${field}`]
                    const isSecretField = /secret|password/i.test(field)
                    const formValue = String(form[field] || '')
                    // Revealing never writes form state: an untouched field
                    // DISPLAYS the stored value while shown, and a save still
                    // sends blank (= keep) unless staff actually type.
                    const displayValue = formValue || (shown ? (revealedValues[courier]?.[field] || '') : '')
                    return (
                      <div key={field}>
                        <Label className='text-xs'>{fieldLabel[field] || field}</Label>
                        <div className='relative'>
                          <Input
                            className='h-8 text-sm pr-8'
                            type={isSecretField && !shown ? 'password' : 'text'}
                            value={displayValue}
                            onChange={e => setForms(prev => ({ ...prev, [courier]: { ...prev[courier], [field]: e.target.value } }))}
                            placeholder={isSavedField && !formValue && !shown
                              ? t('Saved — leave blank to keep', 'সেভ করা আছে — খালি রাখলে আগেরটা থাকবে')
                              : `Enter ${fieldLabel[field] || field}...`}
                          />
                          {isSavedField && (
                            <button
                              type='button'
                              aria-label={shown ? `Hide saved ${fieldLabel[field] || field}` : `Show saved ${fieldLabel[field] || field}`}
                              title={shown ? 'Hide saved value' : 'Show saved value'}
                              onClick={() => toggleFieldShown(courier, field)}
                              className='absolute right-1 top-1/2 -translate-y-1/2 p-1 text-muted-foreground hover:text-foreground'
                            >
                              {shown ? <EyeOff className='h-3.5 w-3.5' /> : <Eye className='h-3.5 w-3.5' />}
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                  {info.integrationField && (
                    <div>
                      <Label className='text-xs'>{fieldLabel[info.integrationField] || info.integrationField}</Label>
                      <div className='relative'>
                        <Input
                          className='h-8 text-sm pr-8'
                          value={String(form[info.integrationField] || '') || (shownFields[`${courier}:${info.integrationField}`] ? (revealedValues[courier]?.[info.integrationField] || '') : '')}
                          onChange={e => setForms(prev => ({ ...prev, [courier]: { ...prev[courier], [info.integrationField!]: e.target.value } }))}
                          placeholder={(savedFields[courier] || []).includes(info.integrationField) && !form[info.integrationField] && !shownFields[`${courier}:${info.integrationField}`]
                            ? t('Saved — leave blank to keep', 'সেভ করা আছে — খালি রাখলে আগেরটা থাকবে')
                            : 'The fixed token shown in Pathao docs (e.g. f3992ecc-...) — echoed in the response header'}
                        />
                        {(savedFields[courier] || []).includes(info.integrationField) && (
                          <button
                            type='button'
                            aria-label={shownFields[`${courier}:${info.integrationField}`] ? 'Hide saved value' : 'Show saved value'}
                            title={shownFields[`${courier}:${info.integrationField}`] ? 'Hide saved value' : 'Show saved value'}
                            onClick={() => toggleFieldShown(courier, info.integrationField!)}
                            className='absolute right-1 top-1/2 -translate-y-1/2 p-1 text-muted-foreground hover:text-foreground'
                          >
                            {shownFields[`${courier}:${info.integrationField}`] ? <EyeOff className='h-3.5 w-3.5' /> : <Eye className='h-3.5 w-3.5' />}
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {info.docUrl && (
                  <a href={info.docUrl} target='_blank' rel='noopener noreferrer' title={info.guide} className='text-[11px] text-primary hover:underline inline-flex items-center gap-0.5'>
                    {t('Docs', 'ডকস')} <ExternalLink className='h-2.5 w-2.5' />
                  </a>
                )}

                <div className='bg-muted/50 rounded-md p-2 space-y-1'>
                  <Label className='text-[10px] text-muted-foreground flex items-center gap-1'><Webhook className='h-3 w-3' /> Webhook URL</Label>
                  <div className='flex items-center gap-1'>
                    <code className='text-[11px] bg-background rounded px-1.5 py-0.5 flex-1 truncate'>{webhookBase}/{courier}</code>
                    <Button variant='ghost' size='icon' className='h-6 w-6 shrink-0' onClick={() => { navigator.clipboard.writeText(`${webhookBase}/${courier}`); toast.success(t('Copied', 'কপি হয়েছে')) }}>
                      <Copy className='h-3 w-3' />
                    </Button>
                  </div>
                </div>

{(
                  <div className='bg-muted/50 rounded-md p-2 space-y-2'>
                    <div className='flex items-center justify-between'>
                      <Label className='text-[10px] text-muted-foreground flex items-center gap-1'><Webhook className='h-3 w-3' /> {courier === 'pathao' ? 'Webhook Secret' : courier === 'redx' ? 'Webhook Secret (HMAC / ?token=)' : t('Bearer Token (Auth)', 'বেয়ারার টোকেন (অথ)')}</Label>
                      {form.webhookSecret ? (
                        <Button 
                          variant='ghost' 
                          size='sm' 
                          className='h-5 text-[10px]' 
                          onClick={() => setShowSecret(prev => ({ ...prev, [courier]: !prev[courier] }))}
                        >
                          {showSecret[courier] ? <EyeOff className='h-3 w-3 mr-1' /> : <Eye className='h-3 w-3 mr-1' />}
                          {showSecret[courier] ? t('Hide', 'লুকান') : t('Show', 'দেখান')}
                        </Button>
                      ) : null}
                    </div>
                    {form.webhookSecret ? (
                      <>
                        <div className='flex items-center gap-1'>
                          <code className='text-[11px] bg-background rounded px-1.5 py-0.5 flex-1 truncate font-mono'>
                            {showSecret[courier] ? form.webhookSecret : '••••••••••••••••••••••••••••••••'}
                          </code>
                          <Button variant='ghost' size='icon' className='h-6 w-6 shrink-0' onClick={() => { navigator.clipboard.writeText(form.webhookSecret || ''); toast.success(t('Token copied', 'টোকেন কপি হয়েছে')) }}>
                            <Copy className='h-3 w-3' />
                          </Button>
                        </div>
                        <Button 
                          size='sm' 
                          variant='outline' 
                          className='w-full text-xs h-7' 
                          onClick={() => setRegenDialog({ open: true, courier })}
                        >
                          <RefreshCw className='h-3 w-3 mr-1' />
                          {t('Regenerate Token', 'টোকেন আবার তৈরি করুন')}
                        </Button>
                      </>
                    ) : (
                      <Button 
                        size='sm' 
                        variant='outline' 
                        className='w-full text-xs h-7' 
                        onClick={() => generateWebhookMut.mutate(courier)}
                        disabled={generateWebhookMut.isPending}
                      >
                        {generateWebhookMut.isPending ? <EcoMateLoader size='sm' className='mr-1' /> : <RefreshCw className='h-3 w-3 mr-1' />}
                        {t('Generate Webhook Secret', 'ওয়েবহুক সিক্রেট তৈরি করুন')}
                      </Button>
                    )}
                  </div>
                )}

                <WebhookDiagnosticsSection courier={courier} />

                {/* Multiple Courier Accounts: with the feature, every courier
                    gets accounts + channel assignments; without it the card
                    stays single-account only (hidden, no upsell — same
                    gating pattern as courier_<name> / smtp_server). */}
                {hasFeature(MULTIPLE_COURIER_ACCOUNTS_FEATURE) && (
                  <CourierAccountsManager courier={courier} courierName={info.name} />
                )}

                <Button size='sm' onClick={() => handleSave(courier)} disabled={updateMut.isPending} className='w-full'>
                  <Save className='h-3.5 w-3.5 mr-1' /> {t('Save Credentials', 'ক্রেডেনশিয়াল সেভ করুন')}
                </Button>
              </CardContent>
            </Card>
          )
        })}
      </div>

      {missingEntitled.length > 0 && (
        <div className='mt-4 flex flex-wrap gap-2'>
          {missingEntitled.map((courier) => (
            <Button
              key={courier}
              size='sm'
              variant='outline'
              onClick={() => setAddedCouriers((prev) => [...prev, courier])}
            >
              <Plus className='h-3.5 w-3.5 mr-1' />
              {t(
                `Add ${courierInfo[courier].name}`,
                `${courierInfo[courier].name} যোগ করুন`,
              )}
            </Button>
          ))}
        </div>
      )}

      <Dialog open={regenDialog.open} onOpenChange={(open) => setRegenDialog(prev => ({ ...prev, open }))}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('Regenerate Webhook Secret', 'ওয়েবহুক সিক্রেট আবার তৈরি করুন')}</DialogTitle>
            <DialogDescription asChild>
              <p className='text-sm text-destructive font-medium'>
                {bn
                  ? `${regenDialog.courier}-এর পুরোনো টোকেন এখনই বাতিল হবে — কুরিয়ারের ড্যাশবোর্ডে নতুনটা বসাতে হবে।`
                  : `The current ${regenDialog.courier} token stops working immediately — update it on the courier dashboard.`}
              </p>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant='outline' onClick={() => setRegenDialog({ open: false, courier: '' })}>{t('Cancel', 'বাতিল')}</Button>
            <Button 
              variant='destructive' 
              onClick={() => generateWebhookMut.mutate(regenDialog.courier)}
              disabled={generateWebhookMut.isPending}
            >
              {generateWebhookMut.isPending ? <EcoMateLoader size='sm' className='mr-1 text-white dark:text-white' /> : <RefreshCw className='h-3.5 w-3.5 mr-1' />}
              {t('Regenerate', 'আবার তৈরি করুন')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function WebhookDiagnosticsSection({ courier }: { courier: string }) {
  const bn = useAdminLanguage().language === 'bn'
  const t = (en: string, bnText: string) => (bn ? bnText : en)
  const [expanded, setExpanded] = useState(false)

  const { data: summary } = useQuery({
    queryKey: ['webhook-summary', courier],
    queryFn: () => courierApi.webhookSummary(courier).then(r => r.data),
    enabled: expanded,
    refetchInterval: 60_000,
  })

  const { data: attempts, isLoading: attemptsLoading } = useQuery({
    queryKey: ['webhook-attempts', courier],
    queryFn: () => courierApi.webhookAttempts(courier, 20).then(r => r.data),
    enabled: expanded,
    refetchInterval: 60_000,
  })

  return (
    <div className='border rounded-md'>
      <button
        className='w-full flex items-center justify-between p-2 text-[10px] text-muted-foreground hover:bg-muted/30'
        onClick={() => setExpanded(!expanded)}
      >
        <span className='flex items-center gap-1 font-medium'>
          <Webhook className='h-3 w-3' /> {t('Webhook Diagnostics', 'ওয়েবহুক ডায়াগনস্টিক্স')}
        </span>
        {expanded ? <ChevronUp className='h-3 w-3' /> : <ChevronDown className='h-3 w-3' />}
      </button>

      {expanded && (
        <div className='p-2 border-t space-y-2'>
          {summary && (
            <div className='grid grid-cols-2 gap-1 text-[10px]'>
              <div className='bg-muted/30 rounded p-1.5'>
                <span className='text-muted-foreground block'>{t('Last Received', 'শেষ এসেছে')}</span>
                <span className='font-medium'>{formatDate(summary.lastReceivedAt)}</span>
              </div>
              <div className='bg-muted/30 rounded p-1.5'>
                <span className='text-muted-foreground block'>{t('Last Success', 'শেষ সফল')}</span>
                <span className='font-medium text-green-600'>{formatDate(summary.lastSuccessAt)}</span>
              </div>
              <div className='bg-muted/30 rounded p-1.5'>
                <span className='text-muted-foreground block'>{t('Last Failure', 'শেষ ব্যর্থ')}</span>
                <span className='font-medium text-red-600'>{formatDate(summary.lastFailureAt)}</span>
              </div>
              <div className='bg-muted/30 rounded p-1.5'>
                <span className='text-muted-foreground block'>{t('Last HTTP', 'শেষ HTTP')}</span>
                <span className='font-medium'>{summary.lastHttpStatus ?? '—'}</span>
              </div>
              {summary.lastFailureReason && (
                <div className='col-span-2 bg-red-50 dark:bg-red-950/30 rounded p-1.5'>
                  <span className='text-muted-foreground block'>{t('Last Failure Reason', 'ব্যর্থতার কারণ')}</span>
                  <span className='font-medium text-red-600 break-all'>{summary.lastFailureReason}</span>
                </div>
              )}
            </div>
          )}

          {attemptsLoading ? (
            <div className='flex justify-center py-2'><EcoMateLoader size='sm' /></div>
          ) : attempts && attempts.length > 0 ? (
            <div className='max-h-64 overflow-y-auto'>
              <table className='w-full text-[10px]'>
                <thead>
                  <tr className='text-muted-foreground border-b'>
                    <th className='text-left py-1 px-1 font-medium'>Time</th>
                    <th className='text-left py-1 px-1 font-medium'>Result</th>
                    <th className='text-left py-1 px-1 font-medium'>HTTP</th>
                    <th className='text-left py-1 px-1 font-medium'>Consignment</th>
                    <th className='text-left py-1 px-1 font-medium'>Message</th>
                  </tr>
                </thead>
                <tbody>
                  {attempts.map((a: any) => {
                    const badge = outcomeBadge(a.outcome)
                    return (
                      <tr key={a.id} className='border-b last:border-0 hover:bg-muted/20'>
                        <td className='py-1 px-1 whitespace-nowrap'>{new Date(a.receivedAt).toLocaleTimeString(undefined, { timeZone: 'Asia/Dhaka' })}</td>
                        <td className='py-1 px-1'>
                          <Badge variant={badge.variant} className='text-[9px] px-1 py-0'>{badge.label}</Badge>
                        </td>
                        <td className='py-1 px-1'>{a.responseStatus ?? '—'}</td>
                        <td className='py-1 px-1 truncate max-w-[80px]'>{a.consignmentId || a.invoice || '—'}</td>
                        <td className='py-1 px-1 truncate max-w-[120px] text-muted-foreground'>{a.message || '—'}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p className='text-[10px] text-muted-foreground text-center py-2'>{t('No webhook attempts yet.', 'এখনো কোনো ওয়েবহুক আসেনি।')}</p>
          )}
        </div>
      )}
    </div>
  )
}
