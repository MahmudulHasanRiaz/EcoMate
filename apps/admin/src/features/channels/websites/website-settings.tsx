import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { toast } from 'sonner'
import { ArrowLeft, Globe, ImageIcon, Paintbrush, RotateCcw, Search, Settings } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { Skeleton } from '@/components/ui/skeleton'
import { MediaPicker } from '@/components/media-picker'
import { SafeImage } from '@/components/safe-image'
import { mediaUrl } from '@/features/media/api'
import { useFeatures } from '@/context/features-provider'
import { DomainsSettings } from '@/features/settings/domains/domains'
import { ChannelsBrandScope, Pill } from '../channel-pages'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import { ThemeEditor } from './theme-editor'
import { ThemeLibrary } from './theme-library'
import {
  COLOR_DEFAULTS, COLOR_KEYS, JSON_KEYS, LONG_KEYS, MEDIA_KEYS,
  OVERRIDE_SECTION, WEBSITE_SECTIONS, builderPanelState, canManageWebsites,
  effectiveColor, isBooleanKey, isOverridden, isValidJsonSetting,
  jsonSettingSummary, resolveWebsiteSetting, settingLabel, shouldArmOverride,
  subdomainHost, themeApi, websitesApi, type WebsiteSection,
  type WebsiteSettings,
} from './api'
import { WebsiteRowMenu } from './website-lifecycle'
import { useAuthStore } from '@/stores/auth-store'

const gradient = 'bg-gradient-to-br from-primary/10 via-background to-background'

function FieldRow({ websiteId, settingKey, data, override }: {
  websiteId: string
  settingKey: string
  data: WebsiteSettings
  override?: boolean
}) {
  const qc = useQueryClient()
  const resolved = resolveWebsiteSetting(settingKey, data)
  const overridden = isOverridden(settingKey, data)
  const [value, setValue] = useState(resolved.value)
  const [picker, setPicker] = useState(false)
  const [editingJson, setEditingJson] = useState(false)
  // Override armed locally (empty General default): field editable,
  // nothing written until a real value is saved — writing the
  // empty default is rejected for delivery keys and locked the
  // field on staging.
  const [armed, setArmed] = useState(false)
  useEffect(() => { setValue(resolved.value) }, [resolved.value])
  const dirty = value !== resolved.value
  const isJson = JSON_KEYS.has(settingKey)

  const invalidate = () =>
    qc.invalidateQueries({ queryKey: ['website-settings', websiteId] })
  const save = useMutation({
    mutationFn: (v: string) => websitesApi.set(websiteId, settingKey, v),
    onSuccess: () => { toast.success('Saved'); invalidate() },
    onError: (e: any) => toast.error(e?.response?.data?.message ?? 'Save failed'),
  })
  const clear = useMutation({
    mutationFn: () => websitesApi.clear(websiteId, settingKey),
    onSuccess: () => { toast.success('Saved'); setArmed(false); invalidate() },
    onError: (e: any) => toast.error(e?.response?.data?.message ?? 'Save failed'),
  })

  // Explicit Save (button / Enter): blur alone never writes, so an
  // edit is never silently lost or silently saved.
  const commit = () => {
    if (!dirty || save.isPending) return
    if (isJson && !isValidJsonSetting(value)) {
      toast.error('Invalid format — check the value and try again')
      return
    }
    save.mutate(value, { onSuccess: () => setEditingJson(false) })
  }

  // C-class inherited: read-only until the user opts into an override.
  const inherited = !!override && !overridden && !armed
  const label = settingLabel(settingKey)
  const saveButton = dirty && !inherited && (
    <Button size='sm' className='h-8 shrink-0 rounded-[4px]'
      disabled={save.isPending} onClick={commit}>
      Save
    </Button>
  )

  return (
    <div className='flex flex-wrap items-center gap-2 border-b px-3 py-2 last:border-0'>
      <Label className='w-44 shrink-0 text-[13px]'>{label}</Label>
      <div className='min-w-52 flex-1'>
        {MEDIA_KEYS.has(settingKey) ? (
          <div className='flex items-center gap-2'>
            {value
              ? <SafeImage src={mediaUrl(value)} alt='' className='h-10 w-10 rounded-[4px] border object-cover' />
              : <span className='flex h-10 w-10 items-center justify-center rounded-[4px] border bg-muted'><ImageIcon className='h-4 w-4 text-muted-foreground' /></span>}
            <Button type='button' size='sm' variant='outline' className='h-8 rounded-[4px]'
              disabled={inherited} onClick={() => setPicker(true)}>
              {value ? 'Change' : 'Upload / choose'}
            </Button>
            <MediaPicker folder='websites' open={picker} onOpenChange={setPicker} multiple={false}
              selected={value ? [value] : []}
              onSelect={(m) => { setPicker(false); save.mutate(m[0] ?? '') }} />
          </div>
        ) : isBooleanKey(settingKey) ? (
          <Switch checked={value === 'true'} disabled={inherited || save.isPending}
            aria-label={label}
            onCheckedChange={(on) => save.mutate(on ? 'true' : 'false')} />
        ) : COLOR_KEYS.has(settingKey) ? (
          <div className='flex items-center gap-2'>
            {/* Unset colour: swatch shows this key's real default and
                the hex box stays empty (placeholder = default) — the
                stored value is only written when the user picks/types
                a colour and saves. */}
            <input type='color' aria-label={label} disabled={inherited}
              className='h-9 w-12 shrink-0 cursor-pointer rounded-[4px] border bg-background p-0.5'
              value={effectiveColor(settingKey, value)}
              onChange={(e) => setValue(e.target.value)} />
            <Input className='h-9 rounded-[4px]' value={value} disabled={inherited}
              aria-label={`${label} hex`} placeholder={COLOR_DEFAULTS[settingKey] ?? ''}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && commit()} />
            {saveButton}
          </div>
        ) : isJson && !editingJson ? (
          <div className='flex items-center gap-2'>
            <span className='min-w-0 flex-1 truncate text-[13px] text-muted-foreground'>
              {jsonSettingSummary(value) ?? 'Set'}
            </span>
            <Button type='button' size='sm' variant='outline' className='h-8 shrink-0 rounded-[4px]'
              disabled={inherited} onClick={() => setEditingJson(true)}>
              Edit
            </Button>
          </div>
        ) : isJson || LONG_KEYS.has(settingKey) ? (
          <div className='space-y-2'>
            <Textarea className='rounded-[4px] text-[13px]' rows={isJson ? 4 : 2}
              value={value} disabled={inherited} aria-label={label}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && (e.metaKey || e.ctrlKey) && commit()} />
            {(dirty || isJson) && (
            <div className='flex items-center gap-2'>
              {saveButton}
              {isJson && (
                <Button type='button' size='sm' variant='ghost' className='h-8 rounded-[4px]'
                  onClick={() => { setValue(resolved.value); setEditingJson(false) }}>
                  Cancel
                </Button>
              )}
            </div>
            )}
          </div>
        ) : (
          <div className='flex items-center gap-2'>
            <Input className='h-9 rounded-[4px]' value={value} disabled={inherited}
              aria-label={label} onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && commit()} />
            {saveButton}
          </div>
        )}
      </div>
      {override && (
        inherited ? (
          <>
            <Pill tone='n'>Default</Pill>
            <Button size='sm' variant='outline' className='h-8 rounded-[4px]'
              onClick={() => {
                if (shouldArmOverride(resolved.value)) {
                  setArmed(true)
                  if (isJson) setEditingJson(true)
                } else {
                  save.mutate(resolved.value)
                }
              }}>Override</Button>
          </>
        ) : (
          <>
            <Pill tone='g'>Override</Pill>
            <Button size='sm' variant='ghost' className='h-8 rounded-[4px]'
              title='Use default' aria-label='Use default'
              onClick={() => {
                if (armed && !overridden) {
                  setArmed(false); setValue(resolved.value); setEditingJson(false)
                } else {
                  clear.mutate()
                }
              }}>
              <RotateCcw className='h-3.5 w-3.5' />
            </Button>
          </>
        )
      )}
    </div>
  )
}

function SectionCard({ websiteId, section, data, override }: {
  websiteId: string
  section: WebsiteSection
  data: WebsiteSettings
  override?: boolean
}) {
  return (
    <Card id={`website-section-${section.id}`} className={`rounded-[4px] shadow-none ${gradient}`}>
      <CardContent className='p-0'>
        <div className='border-b px-3 py-2'>
          <h2 className='text-[13px] font-extrabold'>{section.title}</h2>
        </div>
        {section.keys.map((key) => (
          <FieldRow key={key} websiteId={websiteId} settingKey={key}
            data={data} override={override} />
        ))}
      </CardContent>
    </Card>
  )
}

export function WebsiteSettingsPage({ websiteId, section }: {
  websiteId: string
  section?: string
}) {
  const { hasFeature } = useFeatures()
  const navigate = useNavigate()
  const websites = useQuery({ queryKey: ['websites'], queryFn: websitesApi.list })
  const settings = useQuery({
    queryKey: ['website-settings', websiteId],
    queryFn: () => websitesApi.settings(websiteId),
  })
  const website = websites.data?.find((w) => w.id === websiteId)
  // Lifecycle (disable/enable/default/delete) also lives here,
  // flag-gated exactly like the list: hidden when off, and
  // Owner/Admin only (API enforces the same).
  const role = useAuthStore((st) => st.auth.user?.role)
  const manager = canManageWebsites(role)
  const entitlement = useQuery({
    queryKey: ['website-entitlement'],
    queryFn: websitesApi.entitlement,
    enabled: manager,
  })
  const lifecycle = manager && entitlement.data?.enabled === true

  useEffect(() => {
    if (!section || settings.isLoading) return
    document.getElementById(`website-section-${section}`)
      ?.scrollIntoView({ block: 'start' })
  }, [section, settings.isLoading])

  const visibleSections = WEBSITE_SECTIONS.filter((s) =>
    (!s.feature || hasFeature(s.feature)) &&
    (!s.anyFeatures || s.anyFeatures.some((f) => hasFeature(f))))
  const groups = [
    ...visibleSections.map((s) => ({ id: s.id, title: s.title })),
    { id: 'override', title: OVERRIDE_SECTION.title },
    { id: 'domains', title: 'Domains' },
  ]
  const [active, setActive] = useState(section ?? 'branding')
  const [query, setQuery] = useState('')
  const [builder, setBuilder] = useState(false)
  // Builder gate (same query key ThemeEditor uses, no extra
  // request): the entry is hidden when the gate is confirmed
  // off — opening it rendered ThemeLibrary + ThemeEditor,
  // both gate-hidden, as a blank white panel. Loading/error
  // keep the entry so the panel can show its retry state.
  const themeState = useQuery({
    queryKey: ['website-theme', websiteId],
    queryFn: () => themeApi.get(websiteId),
  })
  const builderState = builderPanelState(themeState)
  useEffect(() => {
    if (builderState === 'disabled') setBuilder(false)
  }, [builderState])
  const shown = query
    ? groups.filter((g) => g.title.toLowerCase().includes(query.toLowerCase()))
    : groups.filter((g) => g.id === active)

  return (
    <ChannelsBrandScope>
      <Header fixed>
        <div className='flex items-center gap-2'>
          <Button size='sm' variant='ghost' className='h-8 rounded-[4px]' asChild>
            <Link to='/op/channels/website' aria-label='Website'>
              <ArrowLeft className='h-4 w-4' />
            </Link>
          </Button>
          <span className='flex h-8 w-8 items-center justify-center rounded-[4px] bg-primary/10 text-primary-ink'>
            <Settings className='h-5 w-5' />
          </span>
          <h1 className='font-semibold'>{website?.name || 'EcoMate Website'}</h1>
          {website?.domain && (
            <span className='hidden text-[13px] text-muted-foreground sm:block'>
              {website.domain}
            </span>
          )}
        </div>
        <div className='ml-auto flex items-center gap-2'>
          {lifecycle && website && (
            <WebsiteRowMenu website={website}
              canDelete={!(website.isDefault
                && (websites.data?.length ?? 0) > 1)}
              onDeleted={() => navigate({ to: '/op/channels/website' })} />
          )}
          <ThemeSwitch /><ProfileDropdown />
        </div>
      </Header>
      <Main>
        <div className='mx-auto w-full max-w-[1100px] space-y-3'>
          {(websites.isLoading || settings.isLoading) && (
            <div className='space-y-2' aria-label='Loading'>
              <Skeleton className='h-24 w-full rounded-[4px]' />
              <Skeleton className='h-24 w-full rounded-[4px]' />
            </div>
          )}
          {settings.isError && (
            <Card className='rounded-[4px] shadow-none'><CardContent className='p-6 text-center'>
              <Button size='sm' variant='outline' className='h-8 rounded-[4px]'
                onClick={() => settings.refetch()}>Retry</Button>
            </CardContent></Card>
          )}
          {website && settings.data && (
            <>
              {builder ? (
                <div className='space-y-3'>
                  <Button size='sm' variant='ghost' className='h-8 rounded-[4px]'
                    onClick={() => setBuilder(false)}>
                    <ArrowLeft className='mr-1 h-4 w-4' />Settings
                  </Button>
                  <ThemeLibrary website={website} />
                  <ThemeEditor websiteId={websiteId} domain={website.domain} />
                </div>
              ) : (
              <div className='grid gap-3 md:grid-cols-[220px_1fr]'>
                <nav className='space-y-1' aria-label='Website settings'>
                  <div className='relative mb-2'>
                    <Search className='absolute left-2 top-2.5 h-4 w-4 text-muted-foreground' />
                    <Input value={query} onChange={(e) => setQuery(e.target.value)}
                      placeholder='Search' aria-label='Search settings'
                      className='h-9 rounded-[4px] pl-8' />
                  </div>
                  {groups.map((g) => (
                    <button key={g.id} onClick={() => { setActive(g.id); setQuery('') }}
                      className={`flex w-full items-center rounded-[4px] px-3 py-2 text-left text-[13px] font-semibold ${active === g.id && !query ? 'bg-primary/10 text-primary-ink' : 'hover:bg-muted'}`}>
                      {g.title}
                    </button>
                  ))}
                  {builderState !== 'disabled' && (
                  <button onClick={() => setBuilder(true)}
                    className='flex w-full items-center gap-2 rounded-[4px] px-3 py-2 text-left text-[13px] font-semibold hover:bg-muted'>
                    <Paintbrush className='h-4 w-4' />Edit with Builder
                  </button>
                  )}
                </nav>
                <div className='min-w-0 space-y-3'>
              {visibleSections.filter((s) => shown.some((g) => g.id === s.id)).map((s) => (
                <SectionCard key={s.id} websiteId={websiteId} section={s} data={settings.data} />
              ))}
              {shown.some((g) => g.id === 'override') && (
              <SectionCard websiteId={websiteId} section={OVERRIDE_SECTION}
                data={settings.data} override />)}
              {shown.some((g) => g.id === 'domains') && (
                <Card id='website-section-domains'
                  className={`rounded-[4px] shadow-none ${gradient}`}>
                  <CardContent className='flex flex-wrap items-center gap-2 p-3'>
                    <Globe className='h-4 w-4 text-primary-ink' />
                    <span className='min-w-0 flex-1'>
                      <span className='block text-[13px] font-extrabold'>Domains</span>
                      <span className='block truncate text-xs text-muted-foreground'>
                        {website.domains.map((d) => d.host).join(' · ')
                          || subdomainHost(website) || website.domain || '—'}
                      </span>
                    </span>
                  </CardContent>
                  {/* Per-EcoMate-Website domain editor (Phase 5):
                      list scoped to this website, adds attach
                      to it (Owner/Admin enforced API-side).
                      Always shown: claiming the secondary
                      platform subdomain is not a custom-domain
                      feature; the API gates custom domains. */}
                  <div className='border-t p-3'>
                    <DomainsSettings
                      websiteId={websiteId}
                      isDefaultWebsite={website.isDefault}
                    />
                  </div>
                </Card>
              )}
                </div>
              </div>
              )}
            </>
          )}
        </div>
      </Main>
    </ChannelsBrandScope>
  )
}
