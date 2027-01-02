import { Suspense, lazy, useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  ChevronDown, ChevronUp, ExternalLink, Eye, EyeOff, Monitor,
  PanelLeft, PencilRuler, RotateCcw, Smartphone, Tablet, X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { themeApi } from './api'
import type { EditorLang } from './editor-adapter'
import {
  PAGE_DEFS, pageDef, pageSections, sectionDef, validateThemeDocument,
  withPageSections,
  type PageId, type ThemeDocument, type ThemeSection,
} from './theme-schema'

/**
 * Theme/section editor (Builder S3 + plan §12/§13): Puck shell
 * (lazy chunk, admin only) for drag-drop/fields on desktop and
 * tablet; mobile gets preview + small edits only. Document,
 * registry, draft autosave, signed real-data preview, publish
 * (preview-first), discard and rollback stay EcoMate's.
 * Dark: renders nothing unless the API gate
 * (THEME_BUILDER_ENABLED) is enabled — hidden, never locked.
 * Text-less BN/EN: labels/pills only, never mixed.
 */
const PuckEditor = lazy(() => import('./puck-editor'))

const L = {
  en: {
    customize: 'Customize', editBuilder: 'Edit with builder', close: 'Close', openTab: 'Open in new tab', saving: 'Saving…', unsaved: 'Unsaved',
    draft: 'Draft', preview: 'Preview', discard: 'Discard',
    publish: 'Publish', confirm: 'Confirm publish', published: 'Published',
    previewFirst: 'Preview first', fixErrors: 'Fix errors first',
    rolledBack: 'Rolled back', colours: 'Colours', history: 'History',
    rollback: 'Rollback', show: 'Show', hide: 'Hide',
    moveUp: 'Move up', moveDown: 'Move down', loading: 'Loading…',
    retry: 'Retry', loadFailed: 'Builder could not load',
  },
  bn: {
    customize: 'কাস্টমাইজ', editBuilder: 'বিল্ডার দিয়ে এডিট', close: 'বন্ধ', openTab: 'নতুন ট্যাবে খুলুন', saving: 'সেভ হচ্ছে…', unsaved: 'সেভ হয়নি',
    draft: 'ড্রাফট', preview: 'প্রিভিউ', discard: 'বাদ দিন',
    publish: 'পাবলিশ', confirm: 'পাবলিশ নিশ্চিত করুন', published: 'পাবলিশ হয়েছে',
    previewFirst: 'আগে প্রিভিউ করুন', fixErrors: 'আগে ত্রুটি ঠিক করুন',
    rolledBack: 'ফেরত নেওয়া হয়েছে', colours: 'রঙ', history: 'ইতিহাস',
    rollback: 'ফেরত নিন', show: 'দেখান', hide: 'লুকান',
    moveUp: 'উপরে', moveDown: 'নিচে', loading: 'লোড হচ্ছে…',
    retry: 'আবার চেষ্টা করুন', loadFailed: 'বিল্ডার লোড করা যায়নি',
  },
} as const

type Viewport = 'desktop' | 'tablet' | 'mobile'
const VIEWPORT_WIDTH: Record<Viewport, number | undefined> = {
  desktop: undefined, tablet: 834, mobile: 390,
}

function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(
    () => typeof window !== 'undefined' && window.innerWidth < 768,
  )
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)')
    const on = () => setNarrow(mq.matches)
    on()
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [])
  return narrow
}

export function ThemeEditor({ websiteId, domain }: {
  websiteId: string; domain?: string | null;
}) {
  const qc = useQueryClient()
  const state = useQuery({
    queryKey: ['website-theme', websiteId],
    queryFn: () => themeApi.get(websiteId),
  })
  const [doc, setDoc] = useState<ThemeDocument | null>(null)
  const [savedRevision, setSavedRevision] = useState(0)
  const [previewedRevision, setPreviewedRevision] = useState(-1)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [viewport, setViewport] = useState<Viewport>('desktop')
  // Page document being edited (A2): home/product/category/cart.
  const [page, setPage] = useState<PageId>('home')
  const [confirmPublish, setConfirmPublish] = useState(false)
  const [open, setOpen] = useState(false)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [panelOpen, setPanelOpen] = useState(true)
  const [lang, setLang] = useState<EditorLang>(() =>
    typeof document !== 'undefined' && document.documentElement.lang.startsWith('bn')
      ? 'bn' : 'en')
  // Remount key for the Puck shell: its data prop is initial-only,
  // so server syncs and theme switches must remount it.
  const [editorKey, setEditorKey] = useState(0)
  const dirty = useRef(false)
  // Mirror for render: a ref alone never re-renders, so Publish
  // stayed disabled after autosave/preview with no visible reason.
  const [isDirty, setIsDirty] = useState(false)
  const setDirty = (v: boolean) => { dirty.current = v; setIsDirty(v) }
  const docRef = useRef<ThemeDocument | null>(null)
  const narrow = useNarrow()
  const t = L[lang]

  useEffect(() => {
    if (state.data?.enabled && state.data.draft && !dirty.current) {
      const draft = state.data.draft as ThemeDocument
      if (JSON.stringify(docRef.current) !== JSON.stringify(draft)) {
        docRef.current = draft
        setDoc(draft)
        setEditorKey((k) => k + 1)
      }
      setSavedRevision(draft.revision ?? 0)
    }
  }, [state.data])

  const save = useMutation({
    mutationFn: (d: ThemeDocument) => themeApi.saveDraft(websiteId, d, savedRevision),
    onSuccess: (r) => { setSavedRevision(r.revision); setDirty(false) },
    onError: (e: any) => {
      toast.error(e?.response?.data?.message ?? 'Save failed')
      if (e?.response?.status === 409) {
        setDirty(false)
        qc.invalidateQueries({ queryKey: ['website-theme', websiteId] })
      }
    },
  })

  // Debounced autosave; invalid documents never leave the editor
  // (Rust re-validates regardless — authority stays server-side).
  useEffect(() => {
    if (!doc || !dirty.current) return
    if (validateThemeDocument(doc).length > 0) return
    const timer = setTimeout(() => save.mutate(doc), 800)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc])

  const publish = useMutation({
    mutationFn: () => themeApi.publish(websiteId, savedRevision),
    onSuccess: () => {
      toast.success(t.published)
      setConfirmPublish(false)
      setPreviewOpen(false)
      qc.invalidateQueries({ queryKey: ['website-theme', websiteId] })
    },
    onError: (e: any) => toast.error(e?.response?.data?.message ?? 'Publish failed'),
  })
  const discard = useMutation({
    mutationFn: () => themeApi.discard(websiteId),
    onSuccess: () => {
      setDirty(false)
      qc.invalidateQueries({ queryKey: ['website-theme', websiteId] })
    },
  })
  const rollback = useMutation({
    mutationFn: (revision: number) => themeApi.rollback(websiteId, revision),
    onSuccess: () => {
      toast.success(t.rolledBack)
      setDirty(false)
      qc.invalidateQueries({ queryKey: ['website-theme', websiteId] })
    },
  })

  // Never a blank white panel: only a confirmed disabled gate
  // hides the editor; loading, load error and a missing draft
  // all render a visible card (with retry where it can help).
  if (state.isLoading || (state.data?.enabled && state.data.draft && !doc)) {
    return (
      <Card id='website-section-customize' className='rounded-[4px] shadow-none'>
        <CardContent className='flex items-center gap-2 p-3'>
          <PencilRuler className='h-4 w-4 text-primary-ink' />
          <span className='text-[13px] font-extrabold'>{t.customize}</span>
          <span className='text-[13px] text-muted-foreground'>{t.loading}</span>
        </CardContent>
      </Card>
    )
  }
  if (state.isError || (state.data?.enabled && !state.data.draft)) {
    return (
      <Card id='website-section-customize' className='rounded-[4px] shadow-none'>
        <CardContent className='flex items-center gap-2 p-3'>
          <PencilRuler className='h-4 w-4 text-primary-ink' />
          <span className='text-[13px] font-extrabold'>{t.customize}</span>
          <span className='text-[13px] text-muted-foreground'>{t.loadFailed}</span>
          <Button size='sm' variant='outline' className='ml-auto h-8 rounded-[4px]'
            onClick={() => state.refetch()}>{t.retry}</Button>
        </CardContent>
      </Card>
    )
  }
  if (!state.data?.enabled || !doc) return null

  const update = (next: ThemeDocument) => {
    docRef.current = next
    setDirty(true)
    setDoc(next)
  }
  // Puck may echo its initial data through onChange; an echo is
  // not an edit and must not dirty/autosave the draft.
  const onPuckChange = (next: ThemeDocument) => {
    if (JSON.stringify(next) === JSON.stringify(docRef.current)) return
    update(next)
  }
  const errors = validateThemeDocument(doc)
  const previewed = previewedRevision === savedRevision && savedRevision > 0
  const canPublish = errors.length === 0 && !isDirty && previewed
  // Publish is never mysteriously disabled: the reason shows as
  // a pill, and clicking Publish before preview opens the
  // mandatory preview instead of doing nothing.
  const publishBlocker = errors.length > 0 ? t.fixErrors
    : isDirty || save.isPending ? t.saving
    : !previewed ? t.previewFirst : null

  const sections = pageSections(doc, page)
  const patchSection = (id: string, patch: Partial<ThemeSection>) =>
    update(withPageSections(
      doc, page, sections.map((s) => (s.id === id ? { ...s, ...patch } : s)),
    ))
  const move = (index: number, dir: -1 | 1) => {
    const target = index + dir
    if (target < 0 || target >= sections.length) return
    const next = [...sections]
    ;[next[index], next[target]] = [next[target], next[index]]
    update(withPageSections(doc, page, next))
  }
  const switchPage = (next: PageId) => {
    if (next === page) return
    setPage(next)
    // Puck data is initial-only: remount with the new page.
    setEditorKey((k) => k + 1)
  }

  const openPreview = async () => {
    try {
      // Migrated/unsaved draft (revision 0) must persist first:
      // preview reads the stored draft behind the signed token.
      let revision = savedRevision
      if (revision === 0 || dirty.current) {
        const saved = await themeApi.saveDraft(websiteId, doc, savedRevision)
        revision = saved.revision
        setSavedRevision(revision)
        setDirty(false)
      }
      const { token } = await themeApi.previewToken(websiteId)
      const host = domain ? `https://${domain}` : ''
      // Preview opens the page being edited (product preview
      // lands on the archive until the theme API carries a
      // sample product slug; the token works on any PDP URL).
      const path = pageDef(page).previewPath
      setPreviewUrl(`${host}${path}?theme_preview=${encodeURIComponent(token)}`)
      setPreviewedRevision(revision)
      setPreviewOpen(true)
    } catch (e: any) {
      toast.error(e?.response?.data?.message ?? 'Preview failed')
    }
  }

  const groupSelect = (group: 'header' | 'footer' | 'productCard' | 'checkout', type: string) => (
    <div className='py-1'>
      <Label className='text-[13px]'>{sectionDef(type)?.label[lang]}</Label>
      <div className='mt-1 flex flex-wrap gap-1'>
        {sectionDef(type)!.variants.map((v) => (
          <Button key={v} size='sm' type='button'
            variant={doc[group]?.variant === v ? 'default' : 'outline'}
            className='h-8 rounded-[4px]'
            onClick={() => update({ ...doc, [group]: { variant: v, settings: doc[group]?.settings ?? {} } } as ThemeDocument)}>
            {v}
          </Button>
        ))}
      </div>
    </div>
  )

  const viewportButton = (v: Viewport, Icon: typeof Monitor, label: string) => (
    <Button size='sm' variant={viewport === v ? 'default' : 'outline'}
      className='h-8 w-8 rounded-[4px] p-0' aria-label={label}
      onClick={() => setViewport(v)}>
      <Icon className='h-4 w-4' />
    </Button>
  )

  if (!open) {
    return (
      <Card id='website-section-customize' className='rounded-[4px] shadow-none'>
        <CardContent className='flex flex-wrap items-center gap-2 p-3'>
          <PencilRuler className='h-4 w-4 text-primary-ink' />
          <span className='min-w-0 flex-1'>
            <span className='block text-[13px] font-extrabold'>{t.customize}</span>
            <span className='block truncate text-xs capitalize text-muted-foreground'>
              {doc.templateId} · {doc.templateVersion} · {t.draft} r{savedRevision}
            </span>
          </span>
          <Button size='sm' className='h-9 rounded-[4px]' onClick={() => setOpen(true)}>
            <PencilRuler className='mr-1 h-4 w-4' /> {t.editBuilder}
          </Button>
        </CardContent>
      </Card>
    )
  }

  return (
    <div className='fixed inset-0 z-[80] flex flex-col bg-background' role='dialog' aria-modal='true' aria-label={t.editBuilder}>
        <div className='flex flex-wrap items-center gap-2 border-b px-3 py-2'>
          <Button size='sm' variant='ghost' className='h-8 w-8 rounded-[4px] p-0'
            aria-label={t.close} onClick={() => setOpen(false)}>
            <X className='h-4 w-4' />
          </Button>
          <Button size='sm' variant='ghost' className='h-8 w-8 rounded-[4px] p-0'
            aria-label='Panel' aria-pressed={panelOpen}
            onClick={() => setPanelOpen((v) => !v)}>
            <PanelLeft className='h-4 w-4' />
          </Button>
          <h2 className='text-[13px] font-extrabold'>{t.customize}</h2>
          <span className='text-xs text-muted-foreground'>
            {save.isPending ? t.saving : isDirty ? t.unsaved : `${t.draft} r${savedRevision}`}
          </span>
          <div className='flex flex-wrap items-center gap-1' role='tablist'
            aria-label={lang === 'bn' ? 'পেজ' : 'Page'}>
            {PAGE_DEFS.map((p) => (
              <Button key={p.id} size='sm' type='button' role='tab'
                aria-selected={page === p.id}
                variant={page === p.id ? 'default' : 'outline'}
                className='h-8 rounded-[4px]'
                onClick={() => switchPage(p.id)}>
                {p.label[lang]}
              </Button>
            ))}
          </div>
          <div className='ml-auto flex flex-wrap items-center gap-1'>
            {(['en', 'bn'] as const).map((l) => (
              <Button key={l} size='sm' type='button'
                variant={lang === l ? 'default' : 'outline'}
                className='h-8 rounded-[4px]' onClick={() => setLang(l)}>
                {l === 'en' ? 'EN' : 'বাংলা'}
              </Button>
            ))}
            {viewportButton('desktop', Monitor, 'Desktop')}
            {viewportButton('tablet', Tablet, 'Tablet')}
            {viewportButton('mobile', Smartphone, 'Mobile')}
            <Button size='sm' variant='outline' className='h-8 rounded-[4px]'
              disabled={save.isPending} onClick={openPreview}>
              <Eye className='mr-1 h-4 w-4' /> {t.preview}
            </Button>
            <Button size='sm' variant='ghost' className='h-8 rounded-[4px]'
              onClick={() => discard.mutate()}>
              <RotateCcw className='mr-1 h-4 w-4' /> {t.discard}
            </Button>
            {publishBlocker && (
              <span className='rounded-[4px] bg-muted px-2 py-1 text-xs text-muted-foreground'>
                {publishBlocker}
              </span>
            )}
            {confirmPublish && canPublish ? (
              <Button size='sm' className='h-8 rounded-[4px]'
                disabled={publish.isPending}
                onClick={() => publish.mutate()}>{t.confirm}</Button>
            ) : (
              <Button size='sm' className='h-8 rounded-[4px]'
                disabled={errors.length > 0 || save.isPending}
                onClick={() => {
                  if (!previewed || isDirty) { void openPreview() }
                  else setConfirmPublish(true)
                }}>
                {t.publish}
              </Button>
            )}
          </div>
        </div>

        <div className={`grid min-h-0 flex-1 ${panelOpen ? 'lg:grid-cols-[300px_1fr]' : 'lg:grid-cols-1'}`}>
          {panelOpen && (<div className='space-y-2 overflow-y-auto border-r p-3'>
            {/* Theme switching lives in the theme library above:
                preview mandatory, apply to draft only. No instant
                switch here (it bypassed preview + confirm). */}
            <div className='flex flex-wrap items-center gap-1'>
              <span className='text-[13px] font-bold capitalize'>{doc.templateId}</span>
              <span className='text-xs text-muted-foreground'>{doc.templateVersion}</span>
              <Button size='sm' type='button' variant='outline'
                className='ml-auto h-8 rounded-[4px]'
                onClick={() => { setOpen(false); requestAnimationFrame(() => document.getElementById('website-section-theme')?.scrollIntoView({ block: 'start' })) }}>
                Theme
              </Button>
            </div>
            {groupSelect('header', 'header')}
            {groupSelect('footer', 'footer')}
            {groupSelect('productCard', 'product-card')}
            {groupSelect('checkout', 'checkout')}
            <div className='py-1'>
              <Label className='text-[13px]'>{lang === 'bn' ? 'চেকআউট ধরন' : 'Checkout type'}</Label>
              <div className='mt-1 flex flex-wrap gap-1'>
                {([
                  ['page', lang === 'bn' ? 'Classic checkout পেজ' : 'Classic checkout page'],
                  ['popup', lang === 'bn' ? 'থিম পপআপ' : 'Theme popup'],
                ] as const).map(([v, label]) => (
                  <Button key={v} size='sm' type='button'
                    variant={(doc.checkout?.settings?.mode ?? (doc.templateId === 'food' ? 'popup' : 'page')) === v ? 'default' : 'outline'}
                    className='h-8 rounded-[4px]'
                    onClick={() => update({ ...doc, checkout: {
                      variant: doc.checkout?.variant ?? 'classic-split',
                      settings: { ...doc.checkout?.settings, mode: v },
                    } })}>
                    {label}
                  </Button>
                ))}
              </div>
            </div>
            <div className='py-1'>
              <Label className='text-[13px]'>{lang === 'bn' ? 'পেমেন্ট পপআপ' : 'Payment popup'}</Label>
              <div className='mt-1 flex flex-wrap gap-1'>
                {['center', 'bottom-sheet', 'full-screen'].map((v) => (
                  <Button key={v} size='sm' type='button'
                    variant={(doc.checkout?.settings?.popup ?? 'center') === v ? 'default' : 'outline'}
                    className='h-8 rounded-[4px]'
                    onClick={() => update({ ...doc, checkout: {
                      variant: doc.checkout?.variant ?? 'classic-split',
                      settings: { ...doc.checkout?.settings, popup: v },
                    } })}>
                    {v}
                  </Button>
                ))}
              </div>
            </div>
            <div className='border-t pt-2'>
              <Label className='text-[13px] font-extrabold'>{t.colours}</Label>
              {(['primary', 'accent', 'text', 'bg'] as const).map((name) => (
                <div key={name} className='flex items-center justify-between gap-2 py-1'>
                  <Label className='text-[13px] capitalize'>{name}</Label>
                  <input type='color' aria-label={name}
                    className='h-9 w-12 cursor-pointer rounded-[4px] border bg-background p-0.5'
                    value={typeof doc.tokens?.[name] === 'string'
                      && /^#[0-9a-f]{6}$/i.test(doc.tokens[name] as string)
                      ? (doc.tokens[name] as string) : '#1446cb'}
                    onChange={(e) => update({
                      ...doc, tokens: { ...doc.tokens, [name]: e.target.value },
                    })} />
                </div>
              ))}
              <div className='mt-1 flex flex-wrap gap-1'>
                {['comfortable', 'compact'].map((d) => (
                  <Button key={d} size='sm' type='button'
                    variant={doc.tokens?.density === d ? 'default' : 'outline'}
                    className='h-8 rounded-[4px]'
                    onClick={() => update({ ...doc, tokens: { ...doc.tokens, density: d } })}>
                    {d}
                  </Button>
                ))}
              </div>
            </div>
            {(state.data.revisions?.length ?? 0) > 0 && (
              <div className='space-y-1 border-t pt-2'>
                <Label className='text-[13px]'>{t.history}</Label>
                {state.data.revisions!.map((r) => (
                  <div key={r.revision} className='flex items-center gap-2 text-[13px]'>
                    <span className='flex-1'>r{r.revision} · {r.templateId}</span>
                    <Button size='sm' variant='ghost' className='h-8 rounded-[4px]'
                      onClick={() => rollback.mutate(r.revision)}>{t.rollback}</Button>
                  </div>
                ))}
              </div>
            )}
            {errors.length > 0 && (
              <ul className='space-y-1 text-[13px] text-destructive'>
                {errors.slice(0, 5).map((e) => <li key={e}>{e}</li>)}
              </ul>
            )}
          </div>)}

          <div className='min-h-0 min-w-0 overflow-y-auto bg-muted/30 p-3 lg:p-0'>
            {narrow ? (
              /* Mobile (§13): preview + small edits, no drag canvas.
                 The Puck chunk is not even downloaded here. */
              <div className='space-y-1.5'>
                {sections.map((section, i) => (
                  <div key={section.id}
                    className={`rounded-[4px] border px-2 py-1.5 ${section.enabled === false ? 'opacity-50' : ''}`}>
                    <div className='flex items-center gap-1'>
                      <span className='min-w-0 flex-1 truncate text-[13px] font-bold'>
                        {sectionDef(section.type)?.label[lang] ?? section.type}
                        <span className='font-normal text-muted-foreground'> · {section.variant}</span>
                      </span>
                      <Button size='sm' variant='ghost' className='h-8 w-8 rounded-[4px] p-0'
                        aria-label={t.moveUp} onClick={() => move(i, -1)}>
                        <ChevronUp className='h-4 w-4' />
                      </Button>
                      <Button size='sm' variant='ghost' className='h-8 w-8 rounded-[4px] p-0'
                        aria-label={t.moveDown} onClick={() => move(i, 1)}>
                        <ChevronDown className='h-4 w-4' />
                      </Button>
                      {!sectionDef(section.type)?.engine && (
                        <Button size='sm' variant='ghost' className='h-8 w-8 rounded-[4px] p-0'
                          aria-label={section.enabled === false ? t.show : t.hide}
                          onClick={() => patchSection(section.id, { enabled: section.enabled === false })}>
                          {section.enabled === false
                            ? <EyeOff className='h-4 w-4' /> : <Eye className='h-4 w-4' />}
                        </Button>
                      )}
                    </div>
                    {sectionDef(section.type)?.settings.heading && (
                      <Input className='mt-1 h-9 rounded-[4px]'
                        aria-label={sectionDef(section.type)?.label[lang]}
                        value={typeof section.settings.heading === 'string'
                          ? section.settings.heading : ''}
                        onChange={(e) => patchSection(section.id, {
                          settings: {
                            ...section.settings,
                            heading: e.target.value || undefined,
                          },
                        })} />
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <div className='h-full min-h-[520px] overflow-hidden bg-background lg:min-h-0'>
                <Suspense fallback={
                  <div className='flex h-full items-center justify-center text-[13px] text-muted-foreground'>
                    {t.loading}
                  </div>
                }>
                  <PuckEditor key={editorKey} doc={doc} lang={lang} page={page}
                    onChange={onPuckChange} onPreview={openPreview} />
                </Suspense>
              </div>
            )}

          </div>
        </div>
        {/* Final preview: large modal, real storefront + signed
            draft token; new-tab option beside it. */}
        {previewOpen && previewUrl && (
          <div className='fixed inset-0 z-[90] flex items-center justify-center bg-black/60 p-2 sm:p-4'
            role='dialog' aria-modal='true' aria-label={t.preview}>
            <div className='flex h-[94dvh] w-[96vw] flex-col overflow-hidden rounded-[6px] bg-background shadow-xl'>
              <div className='flex items-center gap-2 border-b px-3 py-2'>
                <Eye className='h-4 w-4' />
                <span className='text-[13px] font-extrabold'>{t.preview}</span>
                <div className='ml-auto flex items-center gap-1'>
                  {viewportButton('desktop', Monitor, 'Desktop')}
                  {viewportButton('tablet', Tablet, 'Tablet')}
                  {viewportButton('mobile', Smartphone, 'Mobile')}
                  <Button size='sm' variant='outline' className='h-8 rounded-[4px]' asChild>
                    <a href={previewUrl} target='_blank' rel='noreferrer'>
                      <ExternalLink className='mr-1 h-4 w-4' /> {t.openTab}
                    </a>
                  </Button>
                  <Button size='sm' variant='ghost' className='h-8 w-8 rounded-[4px] p-0'
                    aria-label={t.close} onClick={() => setPreviewOpen(false)}>
                    <X className='h-4 w-4' />
                  </Button>
                </div>
              </div>
              <div className='flex items-center gap-1 border-b px-3 py-2'>
                <span className='text-xs text-muted-foreground'>
                  {t.draft} r{savedRevision}
                </span>
                <Button size='sm' className='ml-auto h-8 rounded-[4px]'
                  disabled={!canPublish || publish.isPending}
                  onClick={() => publish.mutate()}>
                  {t.confirm}
                </Button>
              </div>
              <div className='min-h-0 flex-1 overflow-auto bg-muted/40'>
                <iframe title={t.preview} src={previewUrl}
                  className='h-full bg-white'
                  style={VIEWPORT_WIDTH[viewport]
                    ? { width: VIEWPORT_WIDTH[viewport], maxWidth: '100%', marginInline: 'auto', display: 'block' }
                    : { width: '100%' }} />
              </div>
            </div>
          </div>
        )}
    </div>
  )
}
