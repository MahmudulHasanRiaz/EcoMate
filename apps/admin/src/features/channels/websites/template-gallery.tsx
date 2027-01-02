import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Check, Eye, LayoutGrid, Monitor, Search, Smartphone, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { useAdminLanguage } from '@/lib/language'
import { Pill } from '../channel-pages'
import { themeApi, type EcoMateWebsite } from './api'
import {
  canApplyTemplate, filterGallery, galleryNiches,
  type GalleryTemplate,
} from './template-gallery-logic'

/**
 * Template gallery (T3/S6): published TemplateRelease versions
 * only (draft/deprecated hidden, never locked). Preview on the
 * real EcoMate Website domain is mandatory before apply — the
 * server enforces it with a signed candidate-preview token —
 * and apply lands in the DRAFT only, never direct publish.
 * Patch updates apply straight from preview; minor/major and
 * template switches need the confirm step. Text-less: labels,
 * pills and buttons only, one language per surface, radius 4px.
 * Dark: renders nothing unless the builder gate is enabled.
 */

const LABELS = {
  en: {
    template: 'Template', current: 'Current', draft: 'Draft',
    preview: 'Preview', apply: 'Apply to draft', confirm: 'Confirm',
    search: 'Search', all: 'All', update: 'Update',
    patch: 'Patch', minor: 'Minor', major: 'Major',
    applied: 'Applied to draft', previewFailed: 'Preview failed',
    applyFailed: 'Apply failed', loading: 'Loading…',
    empty: 'No template published yet', retry: 'Retry',
    chooseTheme: 'Choose theme', active: 'Active',
    noMatch: 'No template matches',
  },
  bn: {
    template: 'টেমপ্লেট', current: 'বর্তমান', draft: 'ড্রাফট',
    preview: 'প্রিভিউ', apply: 'ড্রাফটে প্রয়োগ করুন', confirm: 'কনফার্ম করুন',
    search: 'খুঁজুন', all: 'সব', update: 'আপডেট',
    patch: 'প্যাচ', minor: 'মাইনর', major: 'মেজর',
    applied: 'ড্রাফটে প্রয়োগ হয়েছে', previewFailed: 'প্রিভিউ করা যায়নি',
    applyFailed: 'প্রয়োগ করা যায়নি', loading: 'লোড হচ্ছে…',
    empty: 'এখনো কোনো টেমপ্লেট পাবলিশ হয়নি', retry: 'আবার চেষ্টা করুন',
    chooseTheme: 'থিম বেছে নিন', active: 'সক্রিয়',
    noMatch: 'কোনো টেমপ্লেট মিলল না',
  },
} as const

const gradient = 'bg-gradient-to-br from-primary/10 via-background to-background'

/** Structural schematic in the template palette (not a fake
 *  screenshot): compact templates lead with the category grid. */
function TemplateSchematic({ template }: { template: GalleryTemplate }) {
  const { primary, accent, bg } = template.palette
  const grid = (
    <span className='grid grid-cols-4 gap-1' aria-hidden='true'>
      {[0, 1, 2, 3].map((i) => (
        <span key={i} className='h-9 rounded-[4px] border'
          style={{ backgroundColor: i === 0 ? accent : bg }} />
      ))}
    </span>
  )
  const hero = (
    <span className='block h-16 rounded-[4px]' aria-hidden='true'
      style={{ backgroundColor: primary }} />
  )
  return (
    <span className='mt-3 block space-y-1.5 rounded-[4px] border bg-background/60 p-2' role='img' aria-label={template.name.en}>
      <span className='flex items-center gap-1.5' aria-hidden='true'>
        <span className='h-2 w-8 rounded-[4px]' style={{ backgroundColor: primary }} />
        <span className='h-2 flex-1 rounded-[4px] bg-muted' />
        <span className='h-2 w-4 rounded-[4px]' style={{ backgroundColor: accent }} />
      </span>
      {template.density === 'compact' ? <>{grid}{hero}</> : <>{hero}{grid}</>}
    </span>
  )
}

export function TemplateGallery({ website }: { website: EcoMateWebsite }) {
  const qc = useQueryClient()
  const { language } = useAdminLanguage()
  const t = LABELS[language]
  const gallery = useQuery({
    queryKey: ['website-templates', website.id],
    queryFn: () => themeApi.templates(website.id),
  })
  const [query, setQuery] = useState('')
  const [niche, setNiche] = useState('')
  const [previewing, setPreviewing] = useState<GalleryTemplate | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [previewToken, setPreviewToken] = useState('')
  const [previewedKey, setPreviewedKey] = useState<string | null>(null)
  const [confirmed, setConfirmed] = useState(false)
  const [mobile, setMobile] = useState(false)
  const [libraryOpen, setLibraryOpen] = useState(false)

  const templates = useMemo(
    () => filterGallery(gallery.data?.templates ?? [], query, niche),
    [gallery.data, query, niche],
  )
  const niches = galleryNiches(gallery.data?.templates ?? [])
  const draft = gallery.data?.draft

  const apply = useMutation({
    mutationFn: (template: GalleryTemplate) => themeApi.applyTemplate(website.id, {
      templateId: template.templateId,
      version: template.version,
      previewToken,
      confirm: confirmed,
    }),
    onSuccess: () => {
      toast.success(t.applied)
      setLibraryOpen(false)
      setPreviewing(null)
      setPreviewUrl(null)
      setPreviewedKey(null)
      setConfirmed(false)
      qc.invalidateQueries({ queryKey: ['website-templates', website.id] })
      qc.invalidateQueries({ queryKey: ['website-theme', website.id] })
      document.getElementById('website-section-customize')
        ?.scrollIntoView({ block: 'start' })
    },
    onError: (e: any) => toast.error(e?.response?.data?.message ?? t.applyFailed),
  })

  // Never silently missing (defect 4): loading and error show the
  // gallery card; only a confirmed disabled gate hides it.
  if (gallery.isLoading || gallery.isError) {
    return (
      <Card id='website-section-template'
        className={`rounded-[4px] shadow-none ${gradient}`} data-no-translate>
        <CardContent className='flex items-center gap-2 p-3'>
          <h2 className='text-[13px] font-extrabold'>{t.template}</h2>
          <span className='text-[13px] text-muted-foreground'>
            {gallery.isLoading ? t.loading : t.previewFailed}
          </span>
          {gallery.isError && (
            <Button size='sm' variant='outline' className='ml-auto h-8 rounded-[4px]'
              onClick={() => gallery.refetch()}>{t.retry}</Button>
          )}
        </CardContent>
      </Card>
    )
  }
  if (!gallery.data?.enabled) return null

  const openPreview = async (template: GalleryTemplate) => {
    try {
      const { token } = await themeApi.templatePreview(
        website.id, template.templateId, template.version)
      const host = website.domain ? `https://${website.domain}` : ''
      setPreviewing(template)
      setPreviewToken(token)
      setPreviewedKey(null)
      setConfirmed(false)
      setPreviewUrl(`${host}/?theme_preview=${encodeURIComponent(token)}`)
    } catch (e: any) {
      toast.error(e?.response?.data?.message ?? t.previewFailed)
    }
  }

  const active = (gallery.data.templates ?? [])
    .find((template) => template.relation === 'current')

  const policyPill = (template: GalleryTemplate) => {
    if (template.relation === 'current') return <Pill tone='g'>{t.active}</Pill>
    if (template.relation === 'update') {
      const label = template.updatePolicy === 'auto-patch' ? t.patch
        : template.updatePolicy === 'notice-minor' ? t.minor : t.major
      return <Pill tone='a'>{t.update} · {label}</Pill>
    }
    return null
  }

  return (
    <Card id='website-section-template'
      className={`rounded-[4px] shadow-none ${gradient}`} data-no-translate>
      <CardContent className='p-3'>
        {/* Active theme only here; the full website-template
            library opens in its own place (Choose theme). */}
        <div className='flex flex-wrap items-center gap-2'>
          <h2 className='text-[13px] font-extrabold'>{t.template}</h2>
          {active ? (
            <>
              <span className='font-bold'>{active.name[language]}</span>
              <span className='text-xs text-muted-foreground'>
                {active.version}
              </span>
              <Pill tone='g'>{t.active}</Pill>
            </>
          ) : (
            <span className='text-[13px] text-muted-foreground'>{t.empty}</span>
          )}
          {draft && (
            <Pill tone='n'>
              {t.draft}: {draft.templateId} {draft.templateVersion}
            </Pill>
          )}
          <Button size='sm' type='button'
            className='ml-auto h-8 rounded-[4px]'
            onClick={() => setLibraryOpen(true)}>
            <LayoutGrid className='mr-1 h-4 w-4' />{t.chooseTheme}
          </Button>
        </div>

        <Dialog open={libraryOpen} onOpenChange={setLibraryOpen}>
          <DialogContent
            className='max-h-[92dvh] w-[min(96vw,72rem)] max-w-none overflow-y-auto rounded-[6px] p-0'
            data-no-translate>
            <DialogHeader className='border-b px-3 py-2'>
              <DialogTitle className='text-[15px]'>{t.chooseTheme}</DialogTitle>
            </DialogHeader>
        <div className='flex flex-wrap items-center gap-2 border-b px-3 py-2'>
          <div className='flex flex-wrap items-center gap-1'>
            <span className='relative'>
              <Search className='pointer-events-none absolute left-2 top-2 h-4 w-4 text-muted-foreground' />
              <Input value={query} onChange={(e) => setQuery(e.target.value)}
                placeholder={t.search} aria-label={t.search}
                className='h-8 w-40 rounded-[4px] pl-8 text-[13px]' />
            </span>
            {niches.length > 1 && (
              <>
                <Button size='sm' type='button'
                  variant={niche === '' ? 'default' : 'outline'}
                  className='h-8 rounded-[4px] capitalize'
                  onClick={() => setNiche('')}>{t.all}</Button>
                {niches.map((n) => (
                  <Button key={n} size='sm' type='button'
                    variant={niche === n ? 'default' : 'outline'}
                    className='h-8 rounded-[4px] capitalize'
                    onClick={() => setNiche(n)}>{n}</Button>
                ))}
              </>
            )}
          </div>
        </div>

        {(gallery.data.templates?.length ?? 0) === 0 && (
          <div className='p-3 text-[13px] text-muted-foreground'>{t.empty}</div>
        )}
        {(gallery.data.templates?.length ?? 0) > 0 && templates.length === 0 && (
          <div className='p-3 text-[13px] text-muted-foreground'>{t.noMatch}</div>
        )}
        <div className='grid gap-3 p-3 sm:grid-cols-2 lg:grid-cols-3'>
          {templates.map((template) => {
            const isDraft = draft?.templateId === template.templateId
              && draft?.templateVersion === template.version
            return (
              <div key={`${template.templateId}@${template.version}`}
                className={`rounded-[4px] border p-3 ${gradient} ${
                  previewing?.templateId === template.templateId
                  && previewing?.version === template.version
                    ? 'border-primary-ink' : ''}`}>
                <span className='flex flex-wrap items-center gap-2'>
                  <span className='font-bold'>{template.name[language]}</span>
                  <span className='text-xs text-muted-foreground'>
                    {template.version}
                  </span>
                  {policyPill(template)}
                  {isDraft && template.relation !== 'current' && (
                    <Pill tone='n'>{t.draft}</Pill>
                  )}
                </span>
                <TemplateSchematic template={template} />
                <span className='mt-3 flex items-center gap-1'>
                  <span className='text-xs capitalize text-muted-foreground'>
                    {template.niche}
                  </span>
                  <Button size='sm' variant='outline'
                    className='ml-auto h-8 rounded-[4px]'
                    onClick={() => openPreview(template)}>
                    <Eye className='mr-1 h-4 w-4' />{t.preview}
                  </Button>
                </span>
              </div>
            )
          })}
        </div>

        {previewing && previewUrl && (
          <div className='border-t p-3'>
            <div className='mb-2 flex flex-wrap items-center gap-2'>
              <span className='text-[13px] font-extrabold'>
                {previewing.name[language]} {previewing.version}
              </span>
              {policyPill(previewing)}
              <div className='ml-auto flex items-center gap-1'>
                <Button size='sm' variant='outline' className='h-8 rounded-[4px]'
                  onClick={() => setMobile(!mobile)} aria-label={t.preview}>
                  {mobile
                    ? <Smartphone className='h-4 w-4' />
                    : <Monitor className='h-4 w-4' />}
                </Button>
                <Button size='sm' variant='ghost' className='h-8 rounded-[4px]'
                  aria-label='Close'
                  onClick={() => { setPreviewing(null); setPreviewUrl(null) }}>
                  <X className='h-4 w-4' />
                </Button>
              </div>
            </div>
            <div className='overflow-hidden rounded-[4px] border bg-muted/30'>
              <iframe title={t.preview} src={previewUrl}
                className='h-[480px] w-full bg-white'
                style={mobile
                  ? { width: 390, marginInline: 'auto', display: 'block' }
                  : undefined}
                onLoad={() => setPreviewedKey(
                  `${previewing.templateId}@${previewing.version}`)} />
            </div>
            {previewing.relation !== 'current' && (
              <div className='mt-2 flex flex-wrap items-center gap-1'>
                {previewing.needsConfirm && !confirmed ? (
                  <Button size='sm' variant='outline' className='h-8 rounded-[4px]'
                    disabled={previewedKey
                      !== `${previewing.templateId}@${previewing.version}`}
                    onClick={() => setConfirmed(true)}>
                    <Check className='mr-1 h-4 w-4' />{t.confirm}
                  </Button>
                ) : (
                  <Button size='sm' className='h-8 rounded-[4px]'
                    disabled={!canApplyTemplate({
                      template: previewing, previewedKey, confirmed,
                      busy: apply.isPending,
                    })}
                    onClick={() => apply.mutate(previewing)}>
                    {t.apply}
                  </Button>
                )}
              </div>
            )}
          </div>
        )}
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  )
}
