import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { toast } from 'sonner'
import { ArrowLeft, Eye, Globe, ImageIcon, RotateCcw, Settings } from 'lucide-react'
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
import {
  COLOR_KEYS, JSON_KEYS, LONG_KEYS, MEDIA_KEYS, OVERRIDE_SECTION, TEMPLATES,
  WEBSITE_SECTIONS, isBooleanKey, isOverridden, resolveWebsiteSetting,
  settingLabel, websitesApi, type EcoMateWebsite, type WebsiteSection,
  type WebsiteSettings,
} from './api'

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
  useEffect(() => { setValue(resolved.value) }, [resolved.value])

  const invalidate = () =>
    qc.invalidateQueries({ queryKey: ['website-settings', websiteId] })
  const save = useMutation({
    mutationFn: (v: string) => websitesApi.set(websiteId, settingKey, v),
    onSuccess: () => { toast.success('Saved'); invalidate() },
    onError: (e: any) => toast.error(e?.response?.data?.message ?? 'Save failed'),
  })
  const clear = useMutation({
    mutationFn: () => websitesApi.clear(websiteId, settingKey),
    onSuccess: () => { toast.success('Saved'); invalidate() },
    onError: (e: any) => toast.error(e?.response?.data?.message ?? 'Save failed'),
  })

  // C-class inherited: read-only until the user opts into an override.
  const inherited = !!override && !overridden
  const label = settingLabel(settingKey)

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
            <MediaPicker open={picker} onOpenChange={setPicker} multiple={false}
              selected={value ? [value] : []}
              onSelect={(m) => { setPicker(false); save.mutate(m[0] ?? '') }} />
          </div>
        ) : isBooleanKey(settingKey) ? (
          <Switch checked={value === 'true'} disabled={inherited || save.isPending}
            aria-label={label}
            onCheckedChange={(on) => save.mutate(on ? 'true' : 'false')} />
        ) : COLOR_KEYS.has(settingKey) ? (
          <div className='flex items-center gap-2'>
            <input type='color' aria-label={label} disabled={inherited}
              className='h-9 w-12 shrink-0 cursor-pointer rounded-[4px] border bg-background p-0.5'
              value={/^#[0-9a-f]{6}$/i.test(value) ? value : '#1446cb'}
              onChange={(e) => setValue(e.target.value)}
              onBlur={() => value !== resolved.value && save.mutate(value)} />
            <Input className='h-9 rounded-[4px]' value={value} disabled={inherited}
              onChange={(e) => setValue(e.target.value)}
              onBlur={() => value !== resolved.value && save.mutate(value)} />
          </div>
        ) : JSON_KEYS.has(settingKey) || LONG_KEYS.has(settingKey) ? (
          <Textarea className='rounded-[4px] text-[13px]' rows={JSON_KEYS.has(settingKey) ? 4 : 2}
            value={value} disabled={inherited} aria-label={label}
            onChange={(e) => setValue(e.target.value)}
            onBlur={() => value !== resolved.value && save.mutate(value)} />
        ) : (
          <Input className='h-9 rounded-[4px]' value={value} disabled={inherited}
            aria-label={label} onChange={(e) => setValue(e.target.value)}
            onBlur={() => value !== resolved.value && save.mutate(value)} />
        )}
      </div>
      {override && (
        inherited ? (
          <>
            <Pill tone='n'>Default</Pill>
            <Button size='sm' variant='outline' className='h-8 rounded-[4px]'
              onClick={() => save.mutate(resolved.value)}>Override</Button>
          </>
        ) : (
          <>
            <Pill tone='g'>Override</Pill>
            <Button size='sm' variant='ghost' className='h-8 rounded-[4px]'
              title='Use default' aria-label='Use default'
              onClick={() => clear.mutate()}>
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

/** Template slot: current template from the Website entity.
 *  Preview-before-apply is dark (no preview API yet) — cards are
 *  selectable for preview state only, nothing applies. */
function TemplateCard({ website }: { website: EcoMateWebsite }) {
  const [preview, setPreview] = useState<string | null>(null)
  return (
    <Card id='website-section-template' className={`rounded-[4px] shadow-none ${gradient}`}>
      <CardContent className='p-0'>
        <div className='border-b px-3 py-2'>
          <h2 className='text-[13px] font-extrabold'>Template</h2>
        </div>
        <div className='grid gap-3 p-3 sm:grid-cols-2'>
          {TEMPLATES.map((t) => {
            const current = website.templateId === t.id
            const selected = (preview ?? website.templateId) === t.id
            return (
              <button key={t.id} type='button' onClick={() => setPreview(t.id)}
                aria-pressed={selected}
                className={`rounded-[4px] border p-3 text-left ${selected ? 'border-primary-ink' : ''} ${gradient}`}>
                <span className='flex items-center gap-2'>
                  <span className='font-bold'>{t.name}</span>
                  {current && <Pill tone='g'>Current</Pill>}
                </span>
                <span className='mt-3 block h-16 rounded-[4px] border bg-background/60 p-2'>
                  <span className='block h-2 w-1/3 rounded-[4px] bg-primary/40' />
                  <span className='mt-2 block h-2 w-2/3 rounded-[4px] bg-muted' />
                  <span className='mt-2 block h-2 w-1/2 rounded-[4px] bg-muted' />
                </span>
              </button>
            )
          })}
        </div>
        {preview && preview !== website.templateId && (
          <div className='flex items-center gap-2 border-t px-3 py-2'>
            <Eye className='h-4 w-4 text-muted-foreground' />
            <span className='text-[13px] font-semibold'>
              {TEMPLATES.find((t) => t.id === preview)?.name}
            </span>
            {/* Dark: preview/apply API not landed — no apply control. */}
          </div>
        )}
      </CardContent>
    </Card>
  )
}

export function WebsiteSettingsPage({ websiteId, section }: {
  websiteId: string
  section?: string
}) {
  const { hasFeature } = useFeatures()
  const websites = useQuery({ queryKey: ['websites'], queryFn: websitesApi.list })
  const settings = useQuery({
    queryKey: ['website-settings', websiteId],
    queryFn: () => websitesApi.settings(websiteId),
  })
  const website = websites.data?.find((w) => w.id === websiteId)

  useEffect(() => {
    if (!section || settings.isLoading) return
    document.getElementById(`website-section-${section}`)
      ?.scrollIntoView({ block: 'start' })
  }, [section, settings.isLoading])

  const visibleSections = WEBSITE_SECTIONS.filter((s) =>
    (!s.feature || hasFeature(s.feature)) &&
    (!s.anyFeatures || s.anyFeatures.some((f) => hasFeature(f))))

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
        <div className='ml-auto flex items-center gap-2'><ThemeSwitch /><ProfileDropdown /></div>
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
              <TemplateCard website={website} />
              <ThemeEditor websiteId={websiteId} domain={website.domain} />
              {visibleSections.map((s) => (
                <SectionCard key={s.id} websiteId={websiteId} section={s} data={settings.data} />
              ))}
              <SectionCard websiteId={websiteId} section={OVERRIDE_SECTION}
                data={settings.data} override />
              {hasFeature('custom_domain') && (
                <Card className={`rounded-[4px] shadow-none ${gradient}`}>
                  <CardContent className='flex flex-wrap items-center gap-2 p-3'>
                    <Globe className='h-4 w-4 text-primary-ink' />
                    <span className='min-w-0 flex-1'>
                      <span className='block text-[13px] font-extrabold'>Domains</span>
                      <span className='block truncate text-xs text-muted-foreground'>
                        {website.domains.map((d) => d.host).join(' · ') || website.domain || '—'}
                      </span>
                    </span>
                  </CardContent>
                  {/* Per-EcoMate-Website domain editor (Phase 5):
                      list scoped to this website, adds attach
                      to it (Owner/Admin enforced API-side). */}
                  <div className='border-t p-3'>
                    <DomainsSettings
                      websiteId={websiteId}
                      isDefaultWebsite={website.isDefault}
                    />
                  </div>
                </Card>
              )}
            </>
          )}
        </div>
      </Main>
    </ChannelsBrandScope>
  )
}
