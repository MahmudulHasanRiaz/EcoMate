import { useState, useRef, useEffect } from 'react'
import { classifyApiError } from '@/lib/api-error'
import { useMutation, useQueryClient, useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Plus, Globe, GlobeOff, Trash2, Pencil, ExternalLink, Code, Layout, Search, X, Copy, Eye, EyeOff, ChevronUp, ChevronDown, GripVertical, History, RotateCcw, ImagePlus, LayoutPanelTop, Sparkles, FileText, LayoutGrid, ShoppingCart, ShieldCheck, Megaphone, Images, Video, Star, MessagesSquare, HelpCircle, Monitor, Smartphone, RefreshCw, type LucideIcon } from 'lucide-react'

import { EcoMateLoader } from '@/assets/ecomate-loader'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import { MediaPicker } from '@/components/media-picker'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Switch } from '@/components/ui/switch'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription,
} from '@/components/ui/dialog'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { landingPagesApi, type LandingPage } from './api'
import {
  CHOOSE_LANDING_TEMPLATE_LABEL, LANDING_TEMPLATES,
  filterLandingTemplates, landingCategories,
  presetSections, type LandingTemplatePreset,
} from './landing-templates'
import {
  DndContext, KeyboardSensor, PointerSensor, closestCenter,
  useSensor, useSensors, type DragEndEvent,
} from '@dnd-kit/core'
import {
  SortableContext, arrayMove, sortableKeyboardCoordinates,
  useSortable, verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { AI_INSTRUCTION_SECTIONS, buildAiInstructions } from './ai-instructions'
import { buildClonePayload, buildCustomPreviewDocument, buildPreviewUrl, buildSavePayload, buildStorefrontPageUrl, computeCustomPreviewScale, CUSTOM_PREVIEW_SANDBOX, CUSTOM_PREVIEW_VIEWPORTS, extractApiErrorMessage, getLandingPageStatus, isContactWidgetEnabled, isCustomCodeEmpty, landingCheckoutFields, type CheckoutExpandMode, type CheckoutFieldMode, type CustomPreviewDevice } from './helpers'
import { apiClient } from '@/lib/api-client'
import { useEntitlementsStore } from '@/stores/entitlements-store'
import {
  LandingWebsiteSelect, WebsiteFilterSelect, showWebsiteFilter,
  useWebsites, websiteFilterParam,
} from '@/features/channels/websites/website-filter'

/** Custom Landing Page micro add-on flag (template mode is main feature). */
export const LANDING_CUSTOM_CODE_FEATURE = 'admin_landing_custom_code'
import { PageInfo } from '@/components/page-info'
/** Asia/Dhaka, en-GB — same format as the rest of admin; kept local so this
 *  feature does not depend on the channels feature files. */
const fmtDateTime = (v?: string | Date | null) =>
  v
    ? new Intl.DateTimeFormat('en-GB', {
        day: '2-digit', month: 'short', year: 'numeric',
        hour: 'numeric', minute: '2-digit', hour12: true,
        timeZone: 'Asia/Dhaka', timeZoneName: 'short',
      }).format(new Date(v))
    : '—'
import { SearchableSelect } from '@/components/ui/searchable-select'

/** Which section field the MediaPicker is currently choosing an image for. */
type PickerTarget =
  | { kind: 'hero'; sectionIndex: number }
  | { kind: 'gallery'; sectionIndex: number }
  | { kind: 'poster'; sectionIndex: number }
  | { kind: 'review-image'; sectionIndex: number; itemIndex: number }

/**
 * Product-search picker for the Product Grid section — the same debounced
 * /products search used by the Products tab, so operators pick real products
 * by name instead of pasting raw product UUIDs.
 */
function SectionProductPicker({ onAdd }: { onAdd: (p: any) => void }) {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<any[]>([])
  const [searching, setSearching] = useState(false)
  const [open, setOpen] = useState(false)
  const boxRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    if (!query || query.length < 2) { setResults([]); setOpen(false); return }
    clearTimeout(searchRef.current)
    searchRef.current = setTimeout(() => {
      setSearching(true)
      apiClient.get('/products', { params: { search: query, perPage: 50, isActive: true } })
        .then(res => {
          const items = (res.data as any)?.data || []
          setResults(items)
          setOpen(items.length > 0)
        })
        .catch(() => toast.error('Product search failed'))
        .finally(() => setSearching(false))
    }, 300)
    return () => { clearTimeout(searchRef.current) }
  }, [query])

  // Close the result dropdown on outside click (same behaviour as the
  // Products tab picker).
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  return (
    <div className='relative' ref={boxRef}>
      <div className='flex items-center border rounded-[4px] px-2 bg-background h-8'>
        <Search className='h-3.5 w-3.5 text-muted-foreground mr-2 shrink-0' />
        <input
          type='search' autoComplete='off'
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder='Search products to add...'
          className='flex-1 text-xs bg-transparent outline-none border-0 p-0'
        />
        {searching && <EcoMateLoader size='sm' />}
      </div>
      {open && (
        <div className='absolute z-50 top-full mt-1 left-0 right-0 bg-background border rounded-[4px] shadow-lg max-h-60 overflow-y-auto'>
          {results.map((p: any) => (
            <button
              key={p.id}
              type='button'
              onClick={() => { onAdd(p); setQuery(''); setOpen(false) }}
              className='w-full flex items-center gap-2 px-2.5 py-2 text-xs hover:bg-muted/50 text-left transition-colors'
            >
              <span className='min-w-0 flex-1 truncate font-medium'>{p.name}</span>
              <span className='text-muted-foreground shrink-0'>{p.sku || 'No SKU'}</span>
              <Plus className='h-3.5 w-3.5 shrink-0 text-muted-foreground' />
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/** Drag-sortable section card (defect 5: arrows were the only
 *  reorder). Arrows stay as the non-drag alternative; the grip
 *  handle carries the drag listeners so fields stay editable. */
function SortableSection({ id, children }: { id: string; children: (handle: React.ReactNode) => React.ReactNode }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id })
  return (
    <div ref={setNodeRef} className='space-y-3 rounded-[4px] border p-3'
      style={{
        transform: CSS.Transform.toString(transform), transition,
        opacity: isDragging ? 0.6 : undefined,
        zIndex: isDragging ? 10 : undefined, position: 'relative',
        background: 'var(--background)',
      }}>
      {children(
        <button type='button' aria-label='Drag to reorder section' title='Drag to reorder'
          className='cursor-grab touch-none rounded p-1 text-muted-foreground transition-colors hover:bg-muted/50 active:cursor-grabbing'
          {...attributes} {...listeners}>
          <GripVertical className='h-4 w-4' />
        </button>,
      )}
    </div>
  )
}

/** Schematic thumbnail for a gallery preset (not a fake screenshot). */
function TemplateThumbnail({ preset }: { preset: LandingTemplatePreset }) {
  return (
    <span className='block space-y-1 rounded-[4px] border bg-background/60 p-1.5' aria-hidden='true'>
      {preset.thumbnail.map((b, i) => b.kind === 'grid' ? (
        <span key={i} className='grid grid-cols-3 gap-1'>
          {[0, 1, 2].map((j) => (
            <span key={j} className='h-4 rounded-[4px]' style={{ backgroundColor: b.tone }} />
          ))}
        </span>
      ) : (
        <span key={i} className={`block rounded-[4px] ${b.kind === 'hero' ? 'h-7' : b.kind === 'form' ? 'h-5' : 'h-4'}`}
          style={{ backgroundColor: b.tone }} />
      ))}
    </span>
  )
}

export type CustomCodeTab = 'html' | 'css' | 'js' | 'preview'

/**
 * Sandboxed live preview of the custom code. sandbox="allow-scripts"
 * ONLY (see CUSTOM_PREVIEW_SANDBOX): the srcDoc document runs with an
 * opaque origin, so previewed HTML/CSS/JS has zero access to the admin
 * session, cookies, storage or parent DOM, and cannot navigate the tab,
 * open popups, submit forms or show modals.
 */
export function CustomPreviewFrame({ doc, device, nonce }: { doc: string; device: CustomPreviewDevice; nonce: number }) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const [containerWidth, setContainerWidth] = useState(0)
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const measure = () => setContainerWidth(el.clientWidth)
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const viewport = CUSTOM_PREVIEW_VIEWPORTS[device]
  const scale = computeCustomPreviewScale(containerWidth, device)
  return (
    <div ref={wrapRef} className='w-full'>
      <div
        className='mx-auto overflow-hidden rounded-[4px] border bg-white'
        style={{ width: Math.floor(viewport.width * scale), height: Math.floor(viewport.height * scale) }}
      >
        <iframe
          key={nonce}
          title='Custom code preview'
          sandbox={CUSTOM_PREVIEW_SANDBOX}
          srcDoc={doc}
          referrerPolicy='no-referrer'
          style={{
            width: viewport.width,
            height: viewport.height,
            border: 0,
            transform: `scale(${scale})`,
            transformOrigin: 'top left',
          }}
        />
      </div>
      <p className='pt-1 text-center text-[11px] text-muted-foreground'>
        {device === 'desktop' ? 'Desktop' : 'Mobile'} · {viewport.width}px{scale < 1 ? ` · ${Math.round(scale * 100)}%` : ''}
      </p>
    </div>
  )
}

/** Code textarea: Tab inserts two spaces instead of leaving the field. */
export function CodeEditorTextarea({ value, onChange, placeholder, label }: {
  value: string
  onChange: (v: string) => void
  placeholder: string
  label: string
}) {
  return (
    <Textarea
      aria-label={label}
      value={value}
      onChange={e => onChange(e.target.value)}
      onKeyDown={e => {
        if (e.key !== 'Tab' || e.shiftKey) return
        e.preventDefault()
        const el = e.currentTarget
        const { selectionStart, selectionEnd } = el
        onChange(value.slice(0, selectionStart) + '  ' + value.slice(selectionEnd))
        requestAnimationFrame(() => el.setSelectionRange(selectionStart + 2, selectionStart + 2))
      }}
      placeholder={placeholder}
      spellCheck={false}
      autoCapitalize='none'
      autoCorrect='off'
      wrap='off'
      className='field-sizing-fixed h-[50dvh] resize-none overflow-auto whitespace-pre rounded-[4px] font-mono text-xs leading-relaxed'
    />
  )
}

const codeStats = (v: string) =>
  `${v ? v.split('\n').length : 0} lines · ${(new TextEncoder().encode(v).length / 1024).toFixed(1)} KB`

export function LandingPages() {
  const hasFeature = useEntitlementsStore((s) => s.hasFeature)
  const canUseCustomCode = hasFeature(LANDING_CUSTOM_CODE_FEATURE)
  const queryClient = useQueryClient()
  const [formOpen, setFormOpen] = useState(false)
  const [editRow, setEditRow] = useState<LandingPage | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<LandingPage | null>(null)
  const [tab, setTab] = useState('general')
  const [page, setPage] = useState(1)
  const [listSearch, setListSearch] = useState('')
  const [listStatus, setListStatus] = useState('all')
  const [listWebsite, setListWebsite] = useState('')
  const { data: websites } = useWebsites()
  const multiWebsite = showWebsiteFilter(websites)
  const [hasUnsaved, setHasUnsaved] = useState(false)
  const [closeConfirm, setCloseConfirm] = useState(false)

  // Form state
  const [title, setTitle] = useState('')
  const [slug, setSlug] = useState('')
  const [websiteId, setWebsiteId] = useState('')
  const [pageType, setPageType] = useState<string>('template')
  const [templateId, setTemplateId] = useState('clothing')
  const [sections, setSections] = useState<any[]>([])
  const [customHtml, setCustomHtml] = useState('')
  const [customCss, setCustomCss] = useState('')
  const [customJs, setCustomJs] = useState('')
  const [codeTab, setCodeTab] = useState<CustomCodeTab>('html')
  const [previewDevice, setPreviewDevice] = useState<'desktop' | 'mobile'>('desktop')
  const [previewDoc, setPreviewDoc] = useState('')
  const [previewNonce, setPreviewNonce] = useState(0)
  const [selectedProducts, setSelectedProducts] = useState<{ id: string; name: string }[]>([])
  const [productSearch, setProductSearch] = useState('')
  const [productResults, setProductResults] = useState<any[]>([])
  const [searching, setSearching] = useState(false)
  const [showProductDropdown, setShowProductDropdown] = useState(false)
  const [primaryColor, setPrimaryColor] = useState('#3730a3')
  const [contactWidgetEnabled, setContactWidgetEnabled] = useState(true)
  const [districtMode, setDistrictMode] = useState<CheckoutFieldMode>('inherit')
  const [thanaMode, setThanaMode] = useState<CheckoutFieldMode>('inherit')
  const [couponExpandMode, setCouponExpandMode] = useState<CheckoutExpandMode>('inherit')
  const [notesExpandMode, setNotesExpandMode] = useState<CheckoutExpandMode>('inherit')
  const [pickerTarget, setPickerTarget] = useState<PickerTarget | null>(null)
  const [templateLibraryOpen, setTemplateLibraryOpen] = useState(false)
  const [templateQuery, setTemplateQuery] = useState('')
  const [templateCategory, setTemplateCategory] = useState('')
  const searchRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const productSearchRef = useRef<HTMLDivElement>(null)
  // Add Section uses the Radix DropdownMenu below: it portals out of the
  // editor's overflow-y-auto container (and the dialog's overflow-hidden),
  // so collision handling flips/shifts it instead of the old absolutely
  // positioned menu being clipped by the scroll box / modal footer. The
  // previous flip-up + scrollIntoView fix could not work: an absolute
  // child of a scroll container is clipped to that container no matter
  // which side it opens on, and its 240px guess was smaller than the
  // menu's real max-height (min(320px, 50dvh)).

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['landing-pages', page, listSearch, listStatus, listWebsite],
    queryFn: () => landingPagesApi.list({ page, perPage: 20, search: listSearch || undefined, status: listStatus === 'all' ? undefined : listStatus, websiteId: websiteFilterParam(listWebsite) }).then(r => r.data),
  })

  const pages = (data as any)?.data || []
  const totalPages = (data as any)?.meta?.totalPages || 1

  // Refresh the open editor's row from a mutation response so the footer
  // (Preview slug, Publish/Unpublish) never acts on stale state.
  const syncEditRow = (res: any) => {
    const row = res?.data
    if (row?.id) setEditRow(prev => (prev && prev.id === row.id ? row : prev))
  }

  const createMut = useMutation({
    mutationFn: landingPagesApi.create,
    onSuccess: async (res: any, sent: any) => { setListSearch(''); setListStatus('all'); setPage(1); await queryClient.invalidateQueries({ queryKey: ['landing-pages'] }); setFormOpen(false); reset(); const sentCount = Array.isArray(sent?.sections) ? sent.sections.length : 0; const savedCount = Array.isArray(res?.data?.sections) ? res.data.sections.length : 0; if (sentCount !== savedCount) toast.error(`Created, but sections saved ${savedCount} of ${sentCount} — reopen and save again`); else toast.success('Landing page created'); setHasUnsaved(false); },
    onError: (e: any) => toast.error(extractApiErrorMessage(e)),
  })

  const updateMut = useMutation({
    mutationFn: ({ id, data }: { id: string; data: any }) => landingPagesApi.update(id, data),
    onSuccess: async (res: any) => { await queryClient.invalidateQueries({ queryKey: ['landing-pages'] }); syncEditRow(res); toast.success('Saved'); setHasUnsaved(false); },
    onError: (e: any) => toast.error(extractApiErrorMessage(e)),
  })

  const deleteMut = useMutation({
    mutationFn: landingPagesApi.delete,
    onSuccess: async () => { await queryClient.invalidateQueries({ queryKey: ['landing-pages'] }); setDeleteTarget(null); toast.success('Deleted'); },
    onError: (e: any) => toast.error(extractApiErrorMessage(e)),
  })

  const publishMut = useMutation({
    mutationFn: landingPagesApi.publish,
    onSuccess: async (res: any) => { await queryClient.invalidateQueries({ queryKey: ['landing-pages'] }); syncEditRow(res); toast.success('Published'); },
    onError: (e: any) => toast.error(extractApiErrorMessage(e, 'Publish failed')),
  })

  const unpublishMut = useMutation({
    mutationFn: landingPagesApi.unpublish,
    onSuccess: async (res: any) => { await queryClient.invalidateQueries({ queryKey: ['landing-pages'] }); syncEditRow(res); toast.success('Unpublished'); },
    onError: (e: any) => toast.error(extractApiErrorMessage(e, 'Unpublish failed')),
  })

  const rollbackMut = useMutation({
    mutationFn: ({ id, savedAt }: { id: string; savedAt: string }) =>
      landingPagesApi.rollback(id, savedAt),
    onSuccess: async (res: any) => {
      await queryClient.invalidateQueries({ queryKey: ['landing-pages'] })
      const row = res?.data
      if (row?.id) {
        setEditRow(row)
        setTitle(row.title); setSlug(row.slug); setPageType(row.pageType)
        setTemplateId(row.templateId || 'clothing')
        setSections(row.sections || [])
        setCustomHtml(row.customHtml || ''); setCustomCss(row.customCss || '')
        setCustomJs(row.customJs || '')
        setPrimaryColor(row.trackingJson?.primaryColor || '#3730a3')
        setContactWidgetEnabled(isContactWidgetEnabled(row.trackingJson)); { const cf = landingCheckoutFields(row.trackingJson); setDistrictMode(cf.district); setThanaMode(cf.thana); setCouponExpandMode(cf.coupon); setNotesExpandMode(cf.notes) }
        setHasUnsaved(false)
      }
      toast.success('Rolled back')
    },
    onError: (e: any) => toast.error(extractApiErrorMessage(e, 'Rollback failed')),
  })

  const cloneMut = useMutation({
    mutationFn: (row: LandingPage) => landingPagesApi.create(buildClonePayload(row)),
    onSuccess: async () => { setListSearch(''); setListStatus('all'); setPage(1); await queryClient.invalidateQueries({ queryKey: ['landing-pages'] }); toast.success('Duplicated'); },
    onError: (e: any) => toast.error(extractApiErrorMessage(e)),
  })

  const isPending = createMut.isPending || updateMut.isPending
  const isPublishing = publishMut.isPending || unpublishMut.isPending

  // Mark form as dirty when any field changes
  const markDirty = () => { if (!hasUnsaved) setHasUnsaved(true) }

  const reset = () => {
    setTitle(''); setSlug(''); setWebsiteId(''); setPageType('template'); setTemplateId('clothing'); setSections([])
    setCustomHtml(''); setCustomCss(''); setCustomJs(''); setCodeTab('html'); setPrimaryColor('#3730a3'); setContactWidgetEnabled(true); setDistrictMode('inherit'); setThanaMode('inherit'); setCouponExpandMode('inherit'); setNotesExpandMode('inherit'); setSelectedProducts([]); setTab('general'); setEditRow(null); setHasUnsaved(false)
  }

  const openEdit = (row: LandingPage) => {
    setEditRow(row)
    setTitle(row.title); setSlug(row.slug); setWebsiteId(row.websiteId || ''); setPageType(row.pageType)
    setTemplateId(row.templateId || 'clothing')
    setSections(row.sections || [])
    setCustomHtml(row.customHtml || '')
    setCustomCss(row.customCss || '')
    setCustomJs(row.customJs || '')
    setCodeTab('html')
    setHasUnsaved(false)
    setPrimaryColor(row.trackingJson?.primaryColor || '#3730a3')
        setContactWidgetEnabled(isContactWidgetEnabled(row.trackingJson)); { const cf = landingCheckoutFields(row.trackingJson); setDistrictMode(cf.district); setThanaMode(cf.thana); setCouponExpandMode(cf.coupon); setNotesExpandMode(cf.notes) }
    // Resolve product names from IDs
    const pIds = Array.isArray(row.productIds) ? row.productIds : []
    if (pIds.length > 0) {
      apiClient.get('/products', { params: { ids: pIds.slice(0, 20).join(','), perPage: 20 } })
        .then(res => {
          const items = (res.data as any)?.data || []
          setSelectedProducts(pIds.map((id: string) => {
            const found = items.find((p: any) => p.id === id)
            return { id, name: found?.name || 'Unknown product' }
          }))
        })
        .catch(() => {
          toast.error('Failed to load selected product names')
          setSelectedProducts(pIds.map((id: string) => ({ id, name: 'Unknown product' })))
        })
    } else {
      setSelectedProducts([])
    }
    // Combos are not loaded: combo assignment was removed — combos are
    // stored on the row but rendered nowhere (audit §3.3), so the editor
    // neither shows nor sends them. Existing rows keep their stored value.
    setFormOpen(true)
    setTab('general')
  }

  const validatedPayload = (): Record<string, any> | null => {
    if (!title || !slug) { toast.error('Title and slug are required'); return null }
    if (!/^[a-z0-9-]+$/.test(slug)) { toast.error('Slug must be lowercase alphanumeric with dashes only'); return null }
    if (pageType === 'custom' && !canUseCustomCode) {
      toast.error('Custom Landing Page is not included in your plan. Switch to Template mode or upgrade to use custom code.')
      return null
    }
    if (pageType === 'custom' && isCustomCodeEmpty(customHtml, customCss, customJs)) {
      toast.error('Custom code is empty. Add HTML, CSS or JavaScript, or switch to Template mode.')
      return null
    }
    return buildSavePayload({
      title, slug, pageType, templateId, sections, customHtml, customCss, customJs,
      productIds: selectedProducts.map(p => p.id),
      primaryColor,
      contactWidgetEnabled,
      checkoutFields: { district: districtMode, thana: thanaMode, coupon: couponExpandMode, notes: notesExpandMode },
      // Omit entirely for single-website tenants (assignment
      // untouched); null = works without a website.
      websiteId: multiWebsite ? (websiteId || null) : undefined,
      existingTrackingJson: editRow?.trackingJson,
    })
  }

  const handleSave = () => {
    const payload = validatedPayload()
    if (!payload) return
    if (editRow) {
      updateMut.mutate({ id: editRow.id, data: payload })
    } else {
      createMut.mutate(payload)
    }
  }

  // Publish must never silently publish the OLD saved version while the
  // editor holds unsaved changes: save first, publish only on success.
  const handlePublish = async () => {
    if (!editRow) return
    if (!hasUnsaved) { publishMut.mutate(editRow.id); return }
    const payload = validatedPayload()
    if (!payload) return
    try {
      await updateMut.mutateAsync({ id: editRow.id, data: payload })
      await publishMut.mutateAsync(editRow.id)
    } catch {
      // The failing mutation's onError already toasted the reason;
      // publish is not attempted when the save failed.
    }
  }

  // Preview must never open a blank/stale page (defect 5): unsaved
  // changes are saved first (a new page is created as a draft),
  // then the saved slug is previewed. Failure = no preview opens.
  const [previewing, setPreviewing] = useState(false)
  const [previewModalUrl, setPreviewModalUrl] = useState<string | null>(null)
  const handlePreview = async () => {
    const payload = validatedPayload()
    if (!payload) return
    setPreviewing(true)
    try {
      let slug = editRow?.slug
      if (!editRow) {
        const res: any = await landingPagesApi.create(payload)
        const row = res?.data
        if (row?.id) { setEditRow(row); slug = row.slug }
        await queryClient.invalidateQueries({ queryKey: ['landing-pages'] })
        setHasUnsaved(false)
        toast.success('Draft created — preview shows the saved version')
      } else if (hasUnsaved) {
        const res: any = await updateMut.mutateAsync({ id: editRow.id, data: payload })
        slug = res?.data?.slug ?? slug
      }
      if (slug) setPreviewModalUrl(buildPreviewUrl(slug))
    } catch (e: any) {
      toast.error(extractApiErrorMessage(e, 'Save failed — preview not opened'))
    } finally {
      setPreviewing(false)
    }
  }

  const requestClose = () => {
    if (hasUnsaved) { setCloseConfirm(true); return }
    setFormOpen(false); reset()
  }

  // Sandboxed preview: rebuild the srcDoc document 500ms after typing
  // stops, so the iframe (and its JS) does not reload on every keystroke.
  useEffect(() => {
    if (!formOpen || pageType !== 'custom') return
    const t = setTimeout(
      () => setPreviewDoc(buildCustomPreviewDocument({ customHtml, customCss, customJs, title })),
      500,
    )
    return () => clearTimeout(t)
  }, [formOpen, pageType, customHtml, customCss, customJs, title])

  // Product search with debounce
  useEffect(() => {
    if (!productSearch || productSearch.length < 2) { setProductResults([]); setShowProductDropdown(false); return }
    clearTimeout(searchRef.current)
    searchRef.current = setTimeout(() => {
      setSearching(true)
      apiClient.get('/products', { params: { search: productSearch, perPage: 50, isActive: true } })
        .then(res => {
          const items = (res.data as any)?.data || []
          setProductResults(items)
          setShowProductDropdown(items.length > 0)
        })
        .catch(() => toast.error('Product search failed'))
        .finally(() => setSearching(false))
    }, 300)
    return () => { clearTimeout(searchRef.current) }
  }, [productSearch])

  const addProduct = (p: any) => {
    if (!selectedProducts.find(sp => sp.id === p.id)) {
      setSelectedProducts(prev => [...prev, { id: p.id, name: p.name }])
      markDirty()
    }
    setProductSearch(''); setShowProductDropdown(false)
  }

  const removeProduct = (id: string) => {
    setSelectedProducts(prev => prev.filter(p => p.id !== id))
    markDirty()
  }

  // Media picker: the value(s) for the field the picker is choosing for.
  const pickerSelected: string[] = (() => {
    if (!pickerTarget) return []
    const sec = sections[pickerTarget.sectionIndex]
    if (!sec) return []
    if (pickerTarget.kind === 'hero') return sec.image ? [sec.image] : []
    if (pickerTarget.kind === 'poster') return sec.poster ? [sec.poster] : []
    if (pickerTarget.kind === 'gallery') return Array.isArray(sec.images) ? sec.images.filter(Boolean) : []
    const item = sec.items?.[pickerTarget.itemIndex]
    return item?.image ? [item.image] : []
  })()

  const handlePickerSelect = (urls: string[]) => {
    if (!pickerTarget) return
    const { sectionIndex } = pickerTarget
    if (pickerTarget.kind === 'hero') {
      updateSection(sectionIndex, 'image', urls[0] || '')
    } else if (pickerTarget.kind === 'poster') {
      updateSection(sectionIndex, 'poster', urls[0] || '')
    } else if (pickerTarget.kind === 'gallery') {
      const current: string[] = Array.isArray(sections[sectionIndex]?.images) ? sections[sectionIndex].images : []
      updateSection(sectionIndex, 'images', Array.from(new Set([...current.filter(Boolean), ...urls])))
    } else {
      const items = [...(sections[sectionIndex]?.items || [])]
      items[pickerTarget.itemIndex] = { ...items[pickerTarget.itemIndex], image: urls[0] || '' }
      updateSection(sectionIndex, 'items', items)
    }
    markDirty()
    setPickerTarget(null)
  }

  // Close dropdowns on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (productSearchRef.current && !productSearchRef.current.contains(e.target as Node)) {
        setShowProductDropdown(false)
      }
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  // Template section builder
  const updateSection = (index: number, field: string, value: any) => {
    markDirty()
    setSections(prev => {
      const next = [...prev]
      next[index] = { ...next[index], [field]: value }
      return next
    })
  }

  const SECTION_TYPES: Record<string, { label: string; icon: LucideIcon; default: any }> = {
    hero: { label: 'Hero Banner', icon: LayoutPanelTop, default: { type: 'hero', title: 'Premium Collection', subtitle: '', image: '', ctaText: 'Shop Now', badgeText: '', offerEndsAt: '', stockCount: 0 } },
    features: { label: 'Features Grid', icon: Sparkles, default: { type: 'features', title: 'Why Choose Us', items: [{ text: 'Feature 1', icon: '' }, { text: 'Feature 2', icon: '' }, { text: 'Feature 3', icon: '' }] } },
    'product-info': { label: 'Product Info', icon: FileText, default: { type: 'product-info', title: 'Product Details', items: [{ title: 'Feature', text: 'Description' }] } },
    'featured-grid': { label: 'Product Grid', icon: LayoutGrid, default: { type: 'featured-grid', title: 'Our Products', productIds: [] } },
    'checkout-form': { label: 'Checkout Form', icon: ShoppingCart, default: { type: 'checkout-form', title: 'Order Now', submitText: 'Place Order', productId: '', freeDelivery: false } },
    'trust-badges': { label: 'Trust Badges', icon: ShieldCheck, default: { type: 'trust-badges', title: 'Why Shop With Us', items: [{ icon: '', label: 'Free Delivery' }, { icon: '', label: 'Cash on Delivery' }, { icon: '', label: 'Easy Returns' }, { icon: '', label: 'Secure Payment' }] } },
    'cta-footer': { label: 'CTA Footer', icon: Megaphone, default: { type: 'cta-footer', title: 'Limited Time Offer', subtitle: 'Order now before stock runs out', ctaText: 'Order Now', badgeText: '', offerEndsAt: '', stockCount: 0 } },
    'image-gallery': { label: 'Image Gallery', icon: Images, default: { type: 'image-gallery', title: 'Gallery', images: [''] } },
    'video-embed': { label: 'Video Embed', icon: Video, default: { type: 'video-embed', title: 'Watch', videoUrl: '', poster: '' } },
    testimonials: { label: 'Testimonials', icon: Star, default: { type: 'testimonials', title: 'What Our Customers Say', items: [{ name: 'Customer', text: 'Great product!', rating: 5 }] } },
    'review-slider': { label: 'Review Slider', icon: MessagesSquare, default: { type: 'review-slider', title: 'Reviews', items: [{ image: '', title: 'Review', text: 'Amazing!', rating: 5 }] } },
    faq: { label: 'FAQ', icon: HelpCircle, default: { type: 'faq', title: 'FAQs', items: [{ question: 'Question?', answer: 'Answer here.' }] } },
  }

  const addSection = (type: string) => {
    const config = SECTION_TYPES[type]
    if (!config) return
    setSections(prev => [...prev, JSON.parse(JSON.stringify(config.default))])
    markDirty()
  }

  const removeSection = (index: number) => {
    setSections(prev => prev.filter((_, i) => i !== index))
    markDirty()
  }

  const moveSection = (index: number, direction: 'up' | 'down') => {
    setSections(prev => {
      const next = [...prev]
      const target = direction === 'up' ? index - 1 : index + 1
      if (target < 0 || target >= next.length) return prev
      ;[next[index], next[target]] = [next[target], next[index]]
      return next
    })
    markDirty()
  }

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )
  const onSectionDragEnd = (e: DragEndEvent) => {
    const { active, over } = e
    if (!over || active.id === over.id) return
    const from = Number(String(active.id).replace('sec-', ''))
    const to = Number(String(over.id).replace('sec-', ''))
    if (Number.isNaN(from) || Number.isNaN(to)) return
    setSections(prev => arrayMove(prev, from, to))
    markDirty()
  }

  // Gallery preset: seeds its starter sections (Eid Sale = 3) so a
  // new page never creates with 0 sections. Replacing existing
  // sections is explicit via the card button label.
  const applyPreset = (preset: LandingTemplatePreset) => {
    setTemplateLibraryOpen(false)
    setTemplateId(preset.id)
    setSections(presetSections(preset))
    markDirty()
    toast.success(`${preset.label}: ${preset.sections.length} sections added`)
  }

  const renderSectionFields = (sec: any, i: number) => {
    const fields: React.ReactElement[] = [
      <div className='space-y-1' key='title'>
        <Label className='text-xs'>Title</Label>
        <Input className='h-8 text-xs' value={sec.title || ''} onChange={e => updateSection(i, 'title', e.target.value)} placeholder='Section title' />
      </div>,
    ]

    if (sec.subtitle !== undefined) {
      fields.push(
        <div className='space-y-1' key='subtitle'>
          <Label className='text-xs'>Subtitle</Label>
          <Input className='h-8 text-xs' value={sec.subtitle || ''} onChange={e => updateSection(i, 'subtitle', e.target.value)} placeholder='Subtitle' />
        </div>,
      )
    }

    if (sec.ctaText !== undefined) {
      fields.push(
        <div className='space-y-1' key='ctaText'>
          <Label className='text-xs'>Button Text</Label>
          <Input className='h-8 text-xs' value={sec.ctaText || ''} onChange={e => updateSection(i, 'ctaText', e.target.value)} placeholder='Shop Now' />
        </div>,
      )
    }

    if (sec.badgeText !== undefined) {
      fields.push(
        <div className='space-y-1' key='badgeText'>
          <Label className='text-xs'>Badge Text</Label>
          <Input className='h-8 text-xs' value={sec.badgeText || ''} onChange={e => updateSection(i, 'badgeText', e.target.value)} placeholder='Limited Offer' />
        </div>,
      )
    }

    if (sec.offerEndsAt !== undefined) {
      fields.push(
        <div className='space-y-1' key='offerEndsAt'>
          <Label className='text-xs'>Offer End Date</Label>
          <Input className='h-8 text-xs' value={sec.offerEndsAt || ''} onChange={e => updateSection(i, 'offerEndsAt', e.target.value)} placeholder='2026-07-31' />
        </div>,
      )
    }

    if (sec.stockCount !== undefined) {
      fields.push(
        <div className='space-y-1' key='stockCount'>
          <Label className='text-xs'>Stock Count</Label>
          <Input className='h-8 text-xs' type='number' value={sec.stockCount ?? 0} onChange={e => updateSection(i, 'stockCount', parseInt(e.target.value) || 0)} placeholder='0' />
        </div>,
      )
    }

    if (sec.image !== undefined && !Array.isArray(sec.image)) {
      fields.push(
        <div className='space-y-1 col-span-2' key='image'>
          <Label className='text-xs'>Image URL</Label>
          <div className='flex items-center gap-2'>
            <Input className='h-8 text-xs flex-1' value={sec.image || ''} onChange={e => updateSection(i, 'image', e.target.value)} placeholder='https://...' />
            <Button variant='outline' size='sm' className='h-8 text-xs shrink-0' onClick={() => setPickerTarget({ kind: 'hero', sectionIndex: i })}>
              <ImagePlus className='h-3.5 w-3.5 mr-1' /> Browse
            </Button>
          </div>
        </div>,
      )
    }

    if (sec.images !== undefined && Array.isArray(sec.images)) {
      fields.push(
        <div className='space-y-2 col-span-2' key='images'>
          <Label className='text-xs'>Images</Label>
          {sec.images.map((img: string, imgI: number) => (
            <div key={imgI} className='flex items-center gap-2'>
              <Input className='h-8 text-xs flex-1' value={img} onChange={e => {
                const next = [...sec.images]
                next[imgI] = e.target.value
                updateSection(i, 'images', next)
              }} placeholder='https://...' />
              <button type='button' onClick={() => {
                const next = sec.images.filter((_: any, j: number) => j !== imgI)
                updateSection(i, 'images', next)
              }} className='text-xs p-1 rounded hover:bg-destructive/10 text-destructive shrink-0'>
                <X className='h-3.5 w-3.5' />
              </button>
            </div>
          ))}
          <div className='flex gap-2'>
            <Button variant='outline' size='sm' className='text-xs' onClick={() => updateSection(i, 'images', [...sec.images, ''])}>
              <Plus className='h-3 w-3 mr-1' /> Add Image
            </Button>
            <Button variant='outline' size='sm' className='text-xs' onClick={() => setPickerTarget({ kind: 'gallery', sectionIndex: i })}>
              <ImagePlus className='h-3 w-3 mr-1' /> Browse library
            </Button>
          </div>
        </div>,
      )
    }

    if (sec.videoUrl !== undefined) {
      fields.push(
        <div className='space-y-1 col-span-2' key='videoUrl'>
          <Label className='text-xs'>Video URL</Label>
          <Input className='h-8 text-xs' value={sec.videoUrl || ''} onChange={e => updateSection(i, 'videoUrl', e.target.value)} placeholder='https://youtube.com/...' />
        </div>,
      )
    }

    if (sec.poster !== undefined) {
      fields.push(
        <div className='space-y-1 col-span-2' key='poster'>
          <Label className='text-xs'>Poster URL</Label>
          <div className='flex items-center gap-2'>
            <Input className='h-8 text-xs flex-1' value={sec.poster || ''} onChange={e => updateSection(i, 'poster', e.target.value)} placeholder='https://...' />
            <Button variant='outline' size='sm' className='h-8 text-xs shrink-0' onClick={() => setPickerTarget({ kind: 'poster', sectionIndex: i })}>
              <ImagePlus className='h-3.5 w-3.5 mr-1' /> Browse
            </Button>
          </div>
        </div>,
      )
    }

    if (sec.submitText !== undefined) {
      fields.push(
        <div className='space-y-1' key='submitText'>
          <Label className='text-xs'>Submit Button Text</Label>
          <Input className='h-8 text-xs' value={sec.submitText || ''} onChange={e => updateSection(i, 'submitText', e.target.value)} placeholder='Place Order' />
        </div>,
      )
    }

    if (sec.type === 'checkout-form') {
      // Landing-level free-delivery offer. Legacy Gur checkouts
      // (no flag stored) already render/bill free, so the switch
      // shows that truth; turning it off writes explicit false.
      fields.push(
        <div className='flex items-center justify-between gap-3 col-span-2' key='freeDelivery'>
          <Label className='text-xs'>Free Delivery</Label>
          <Switch
            checked={sec.freeDelivery ?? sec.variant === 'gur'}
            onCheckedChange={v => updateSection(i, 'freeDelivery', v)}
          />
        </div>,
      )
    }

    if (sec.productId !== undefined) {
      const productOptions: { id: string; label: string }[] = [
        { id: '', label: 'None (use page-level products)' },
        ...selectedProducts.map(p => ({ id: p.id, label: p.name })),
      ]
      // Keep a stored productId visible even when it is no longer in the
      // assigned list (mirrors the old disabled option).
      if (sec.productId && !selectedProducts.find(p => p.id === sec.productId)) {
        productOptions.push({ id: sec.productId, label: 'Unavailable product' })
      }
      fields.push(
        <div className='space-y-1' key='productId'>
          <Label className='text-xs'>Product</Label>
          <SearchableSelect
            triggerClassName='h-8 text-xs rounded-[4px] shadow-none'
            value={sec.productId || ''}
            onChange={v => updateSection(i, 'productId', v || '')}
            options={productOptions}
            placeholder='Select a product'
            searchPlaceholder='Search products…'
            emptyMessage='No products found'
          />
        </div>,
      )
    }

    if (sec.productIds !== undefined && Array.isArray(sec.productIds)) {
      fields.push(
        <div className='space-y-1 col-span-2' key='productIds'>
          <Label className='text-xs'>Products</Label>
          <div className='flex flex-wrap gap-1.5'>
            {sec.productIds.map((pid: string, pi: number) => {
              const p = selectedProducts.find(sp => sp.id === pid)
              return (
                <Badge key={pi} variant='secondary' className='gap-1 pr-1 text-xs'>
                  <span className='truncate max-w-[120px]'>{p?.name || 'Unknown product'}</span>
                  <button type='button' onClick={() => updateSection(i, 'productIds', sec.productIds.filter((_: any, j: number) => j !== pi))} className='ml-0.5 hover:text-destructive'>
                    <X className='h-3 w-3' />
                  </button>
                </Badge>
              )
            })}
          </div>
          <SectionProductPicker
            onAdd={(p) => {
              if (!sec.productIds.includes(p.id)) {
                updateSection(i, 'productIds', [...sec.productIds, p.id])
                markDirty()
              }
            }}
          />
        </div>,
      )
    }

    if (sec.items !== undefined && Array.isArray(sec.items)) {
      const first = sec.items[0]
      const isIconText = first && 'icon' in first && 'text' in first && !('title' in first) && !('name' in first) && !('question' in first) && !('image' in first)
      const isTitleText = first && 'title' in first && 'text' in first && !('icon' in first)
      const isNameText = first && 'name' in first && 'text' in first && !('image' in first) && !('question' in first)
      const isImageTitleText = first && 'image' in first && 'title' in first && 'text' in first
      const isQuestionAnswer = first && 'question' in first && 'answer' in first

      fields.push(
        <div className='space-y-2 col-span-2' key='items'>
          <Label className='text-xs'>Items</Label>
          {sec.items.map((item: any, itemI: number) => (
            <div key={itemI} className='border rounded p-2 space-y-2'>
              <div className='flex items-center justify-between'>
                <span className='text-xs text-muted-foreground'>Item #{itemI + 1}</span>
                <button type='button' onClick={() => {
                  const next = sec.items.filter((_: any, j: number) => j !== itemI)
                  updateSection(i, 'items', next)
                }} className='text-xs p-1 rounded hover:bg-destructive/10 text-destructive'>
                  <X className='h-3 w-3' />
                </button>
              </div>
              {isIconText && (
                <div className='grid grid-cols-2 gap-2'>
                  <Input className='h-8 text-xs' value={item.icon || ''} onChange={e => { const next = [...sec.items]; next[itemI] = { ...next[itemI], icon: e.target.value }; updateSection(i, 'items', next) }} placeholder='Icon' />
                  <Input className='h-8 text-xs' value={item.text || ''} onChange={e => { const next = [...sec.items]; next[itemI] = { ...next[itemI], text: e.target.value }; updateSection(i, 'items', next) }} placeholder='Feature text' />
                </div>
              )}
              {isTitleText && (
                <div className='grid grid-cols-2 gap-2'>
                  <Input className='h-8 text-xs' value={item.title || ''} onChange={e => { const next = [...sec.items]; next[itemI] = { ...next[itemI], title: e.target.value }; updateSection(i, 'items', next) }} placeholder='Title' />
                  <Input className='h-8 text-xs' value={item.text || ''} onChange={e => { const next = [...sec.items]; next[itemI] = { ...next[itemI], text: e.target.value }; updateSection(i, 'items', next) }} placeholder='Description' />
                </div>
              )}
              {isNameText && (
                <div className='grid grid-cols-3 gap-2'>
                  <Input className='h-8 text-xs' value={item.name || ''} onChange={e => { const next = [...sec.items]; next[itemI] = { ...next[itemI], name: e.target.value }; updateSection(i, 'items', next) }} placeholder='Name' />
                  <Input className='h-8 text-xs' value={item.text || ''} onChange={e => { const next = [...sec.items]; next[itemI] = { ...next[itemI], text: e.target.value }; updateSection(i, 'items', next) }} placeholder='Review' />
                  <Input className='h-8 text-xs' type='number' min={1} max={5} value={item.rating ?? 5} onChange={e => { const next = [...sec.items]; next[itemI] = { ...next[itemI], rating: parseInt(e.target.value) || 5 }; updateSection(i, 'items', next) }} placeholder='Rating' />
                </div>
              )}
              {isImageTitleText && (
                <div className='grid grid-cols-2 gap-2'>
                  <div className='flex items-center gap-2 col-span-2'>
                    <Input className='h-8 text-xs flex-1' value={item.image || ''} onChange={e => { const next = [...sec.items]; next[itemI] = { ...next[itemI], image: e.target.value }; updateSection(i, 'items', next) }} placeholder='Image URL' />
                    <Button variant='outline' size='sm' className='h-8 text-xs shrink-0' onClick={() => setPickerTarget({ kind: 'review-image', sectionIndex: i, itemIndex: itemI })}>
                      <ImagePlus className='h-3.5 w-3.5 mr-1' /> Browse
                    </Button>
                  </div>
                  <Input className='h-8 text-xs' value={item.title || ''} onChange={e => { const next = [...sec.items]; next[itemI] = { ...next[itemI], title: e.target.value }; updateSection(i, 'items', next) }} placeholder='Title' />
                  <Input className='h-8 text-xs' value={item.text || ''} onChange={e => { const next = [...sec.items]; next[itemI] = { ...next[itemI], text: e.target.value }; updateSection(i, 'items', next) }} placeholder='Review' />
                  <Input className='h-8 text-xs' type='number' min={1} max={5} value={item.rating ?? 5} onChange={e => { const next = [...sec.items]; next[itemI] = { ...next[itemI], rating: parseInt(e.target.value) || 5 }; updateSection(i, 'items', next) }} placeholder='Rating' />
                </div>
              )}
              {isQuestionAnswer && (
                <div className='space-y-2'>
                  <Input className='h-8 text-xs' value={item.question || ''} onChange={e => { const next = [...sec.items]; next[itemI] = { ...next[itemI], question: e.target.value }; updateSection(i, 'items', next) }} placeholder='Question' />
                  <Textarea className='text-xs' rows={2} value={item.answer || ''} onChange={e => { const next = [...sec.items]; next[itemI] = { ...next[itemI], answer: e.target.value }; updateSection(i, 'items', next) }} placeholder='Answer' />
                </div>
              )}
            </div>
          ))}
          <Button variant='outline' size='sm' className='text-xs' onClick={() => {
            let newItem: any
            if (isIconText) newItem = { icon: '', text: '' }
            else if (isTitleText) newItem = { title: '', text: '' }
            else if (isNameText) newItem = { name: '', text: '', rating: 5 }
            else if (isImageTitleText) newItem = { image: '', title: '', text: '', rating: 5 }
            else if (isQuestionAnswer) newItem = { question: '', answer: '' }
            else newItem = { text: '' }
            updateSection(i, 'items', [...sec.items, newItem])
          }}>
            <Plus className='h-3 w-3 mr-1' /> Add Item
          </Button>
        </div>,
      )
    }

    return fields
  }

  return (
    <>
      <Header fixed>
        {/* The title renders once, in the page-body <h2> below (app
            convention, cf. products/shipments). Rendering it here too
            duplicated the heading on screen. */}
        <div className='me-auto' />
        <div className='ms-auto flex items-center gap-2'>
          <ThemeSwitch /><ProfileDropdown />
        </div>
      </Header>
      <Main className='flex flex-1 flex-col gap-4 sm:gap-6'>
        <div className='flex flex-wrap items-center gap-2'>
          <Button size='sm' className='h-8' onClick={() => { reset(); setFormOpen(true); }}>
            <Plus className='h-4 w-4 mr-1' /> Add New
          </Button>
          <h2 className='text-xl font-bold tracking-tight'>Landing Pages</h2>
          <span className='text-xs text-muted-foreground'>{isLoading ? 'Loading…' : isError ? 'Could not load' : `${pages.length} shown`}</span>
          <div className='ms-auto flex flex-wrap items-center gap-2'>
            <Input
              type='search' name='landing-list-search' autoComplete='off'
              value={listSearch}
              onChange={e => { setListSearch(e.target.value); setPage(1) }}
              placeholder='Search title or slug…'
              className='h-8 w-48 text-xs'
            />
            <WebsiteFilterSelect
              value={listWebsite}
              onChange={(v) => { setListWebsite(v); setPage(1) }}
              className='h-8 w-[170px] rounded-[4px] border-border/60 bg-background/80 text-xs shadow-2xs focus:bg-background'
            />
            <div className='flex rounded-[4px] border p-0.5' role='tablist' aria-label='Filter by status'>
              {([['all', 'All'], ['published', 'Published'], ['draft', 'Draft'], ['unpublished', 'Unpublished']] as [string, string][]).map(([value, label]) => (
                <button
                  key={value} type='button' role='tab' aria-selected={listStatus === value}
                  onClick={() => { setListStatus(value); setPage(1) }}
                  className={`h-6 rounded-[3px] px-2 text-xs font-medium transition-colors ${listStatus === value ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'}`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* List table */}
        <div className='overflow-x-auto rounded-[4px] border'>
          {isLoading ? (
            <div className='flex items-center justify-center py-16 text-muted-foreground'>
              <EcoMateLoader size="md" className="mr-2" /> Loading...
            </div>
          ) : isError ? (
            <div className='text-center py-10 text-muted-foreground'>
              <p className='mb-3 font-semibold'>{classifyApiError(error).message}</p>
              <Button size='sm' variant='outline' onClick={() => refetch()}>Retry</Button>
            </div>
          ) : pages.length === 0 ? (
            <div className='text-center py-10 text-muted-foreground'>
              <Layout className='h-10 w-10 mx-auto mb-3 opacity-40' />
              <p className='text-sm'>{listSearch || listStatus !== 'all' ? 'No pages match' : 'No landing pages yet'}</p>
              <Button variant='outline' size='sm' className='mt-3' onClick={() => { reset(); setFormOpen(true); }}>
                Add New
              </Button>
            </div>
          ) : (
            <table className='w-full text-sm'>
              <thead className='bg-muted/50 border-b'>
                <tr>
                  <th className='text-left px-3 py-2 font-medium'>Title</th>
                  <th className='text-left px-3 py-2 font-medium'>Slug</th>
                  <th className='text-left px-3 py-2 font-medium'>Type</th>
                  <th className='text-left px-3 py-2 font-medium'>Status</th>
                  <th className='text-left px-3 py-2 font-medium'>Updated</th>
                  <th className='text-right px-3 py-2 font-medium'>Actions</th>
                </tr>
              </thead>
              <tbody className='divide-y'>
                {pages.map((p: LandingPage) => (
                  <tr key={p.id} className='hover:bg-muted/10 transition-colors'>
                    <td className='px-3 py-2 font-medium'><button type='button' className='text-left hover:underline' onClick={() => openEdit(p)}>{p.title}</button></td>
                    <td className='px-3 py-2 text-muted-foreground'>/landing/{p.slug}</td>
                    <td className='px-3 py-2'>
                      <Badge variant='outline' className='rounded-[2px] text-xs'>{p.pageType === 'custom' ? 'Custom code' : 'Template'}</Badge>
                    </td>
                    <td className='px-3 py-2'>
                      {(() => {
                        const status = getLandingPageStatus(p)
                        return status === 'Published' ? (
                          <Badge variant='default' className='bg-green-600 text-xs'>Published</Badge>
                        ) : status === 'Unpublished' ? (
                          <Badge variant='outline' className='text-xs text-warning border-amber-600'>Unpublished</Badge>
                        ) : (
                          <Badge variant='secondary' className='text-xs'>Draft</Badge>
                        )
                      })()}
                    </td>
                    <td className='px-3 py-2 text-muted-foreground text-xs'>
                      {fmtDateTime(p.updatedAt)}
                    </td>
                    <td className='px-3 py-2 text-right'>
                      <div className='flex items-center justify-end gap-1'>
                        {p.isActive && !p.isDraft && (
                          <Button variant='ghost' size='sm' className='h-8 w-8 p-0' title='View'
                            onClick={() => window.open(buildStorefrontPageUrl(p.slug), '_blank', 'noopener,noreferrer')}>
                            <ExternalLink className='h-4 w-4' />
                          </Button>
                        )}
                        <Button variant='ghost' size='sm' className='h-8 w-8 p-0' title='Copy link'
                          onClick={() => { navigator.clipboard.writeText(buildStorefrontPageUrl(p.slug)); toast.success('Link copied') }}>
                          <Copy className='h-4 w-4' />
                        </Button>
                        <Button variant='ghost' size='sm' className='h-8 w-8 p-0' title='Edit' onClick={() => openEdit(p)}>
                          <Pencil className='h-4 w-4' />
                        </Button>
                        {p.isActive && !p.isDraft ? (
                          <Button variant='ghost' size='sm' className='h-8 w-8 p-0' title='Unpublish'
                            onClick={() => unpublishMut.mutate(p.id)}>
                            <GlobeOff className='h-4 w-4 text-warning' />
                          </Button>
                        ) : (
                          <Button variant='ghost' size='sm' className='h-8 w-8 p-0' title='Publish'
                            onClick={() => publishMut.mutate(p.id)}>
                            <Globe className='h-4 w-4 text-success' />
                          </Button>
                        )}
                        <Button variant='ghost' size='sm' className='h-8 w-8 p-0' title='Duplicate' onClick={() => cloneMut.mutate(p)}>
                          <Copy className='h-4 w-4' />
                        </Button>
                        <Button variant='ghost' size='sm' className='h-8 w-8 p-0 text-destructive' title='Delete'
                          onClick={() => setDeleteTarget(p)}>
                          <Trash2 className='h-4 w-4' />
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {/* Pagination */}
          {totalPages > 1 && (
            <div className='flex items-center justify-between px-4 py-3 border-t bg-muted/20'>
              <span className='text-xs text-muted-foreground'>Page {page} of {totalPages}</span>
              <div className='flex gap-1'>
                <Button variant='outline' size='sm' disabled={page <= 1} onClick={() => setPage(p => Math.max(1, p - 1))}>Previous</Button>
                <Button variant='outline' size='sm' disabled={page >= totalPages} onClick={() => setPage(p => p + 1)}>Next</Button>
              </div>
            </div>
          )}
        </div>
      </Main>

      {/* Create/Edit Dialog */}
      <Dialog open={formOpen} onOpenChange={(v) => { if (!v) requestClose() }}>
        <DialogContent className='flex h-[100dvh] w-screen max-w-none flex-col overflow-hidden rounded-none p-0 sm:rounded-none'>
          <DialogHeader className='border-b px-4 py-3'>
            <DialogTitle>{editRow ? `Edit: ${editRow.title}` : 'New Landing Page'}</DialogTitle>
                      </DialogHeader>

          <div className='flex min-h-0 flex-1'>
          <Tabs value={tab} onValueChange={setTab} className='flex w-full flex-col overflow-hidden lg:w-[440px] lg:shrink-0 lg:border-r'>
            <TabsList className='mx-3 h-auto max-w-[calc(100%-1.5rem)] flex-wrap justify-start overflow-x-auto rounded-[4px] border-b'>
              <TabsTrigger value='general'>General</TabsTrigger>
              <TabsTrigger value='content'>{pageType === 'custom' ? 'Code' : 'Content'}</TabsTrigger>
              <TabsTrigger value='products'>Products</TabsTrigger>
              {editRow && <TabsTrigger value='history'>History</TabsTrigger>}
            </TabsList>

            <div className='flex-1 overflow-y-auto px-4 py-4'>
              {/* General Tab */}
              <TabsContent value='general' className='mt-0 space-y-4'>
                <div className='space-y-1.5'>
                  <Label>Page Title *</Label>
                  <Input name='landing-title' autoComplete='off' value={title} onChange={e => { setTitle(e.target.value); markDirty(); if (!editRow) setSlug(e.target.value.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '')) }} placeholder='Summer Sale 2026' />
                </div>
                <div className='space-y-1.5'>
                  <Label>Slug *</Label>
                  <Input name='landing-slug' autoComplete='off' autoCapitalize='none' spellCheck={false} value={slug} onChange={e => { setSlug(e.target.value); markDirty(); }} placeholder='summer-sale-2026' />
                  <p className='text-xs text-muted-foreground'>URL: /landing/{slug || 'slug'}</p>
                </div>
                {multiWebsite && (
                  <div className='space-y-1.5'>
                    <Label>EcoMate Website</Label>
                    <LandingWebsiteSelect
                      value={websiteId}
                      onChange={(v) => { setWebsiteId(v); markDirty() }}
                    />
                  </div>
                )}
                <div className='space-y-1.5'>
                  <Label>Page Type</Label>
                  <div className='flex gap-3'>
                    <button
                      onClick={() => { setPageType('template'); markDirty() }}
                      className={`flex-1 flex items-center gap-2 rounded-[4px] border p-2.5 text-sm transition-colors ${
                        pageType === 'template' ? 'border-primary bg-primary/5' : 'border-border hover:border-muted-foreground'
                      }`}
                    >
                      <Layout className='h-4 w-4 shrink-0' />
                      <div className='text-left'>
                        <p className='font-medium'>Template</p>
                        <p className='text-xs text-muted-foreground'>Pre-built sections, edit content</p>
                      </div>
                    </button>
                    {(canUseCustomCode || pageType === 'custom') && (
                    <button
                      disabled={!canUseCustomCode}
                      onClick={() => { if (canUseCustomCode) { setPageType('custom'); markDirty() } }}
                      className={`flex-1 flex items-center gap-2 rounded-[4px] border p-2.5 text-sm transition-colors ${
                        pageType === 'custom' ? 'border-primary bg-primary/5' : 'border-border hover:border-muted-foreground'
                      }`}
                    >
                      <Code className='h-4 w-4 shrink-0' />
                      <div className='text-left'>
                        <p className='font-medium'>Custom Code{!canUseCustomCode ? ' (locked)' : ''}</p>
                        <p className='text-xs text-muted-foreground'>Full HTML, CSS &amp; JavaScript</p>
                      </div>
                    </button>
                    )}
                  </div>
                  {!canUseCustomCode && (
                    <p className='text-xs text-muted-foreground'>
                      Custom code needs the Custom Landing Page add-on.{pageType === 'custom' ? ' Switch to Template to save; stored code is kept.' : ''}
                    </p>
                  )}
                </div>

                <div className='flex items-center justify-between gap-3 rounded-[4px] border p-2.5'>
                  <div>
                    <Label htmlFor='landing-contact-widget'>Contact widget</Label>
                    <p className='text-xs text-muted-foreground'>Show the storefront contact widget on this landing page</p>
                  </div>
                  <Switch id='landing-contact-widget' checked={contactWidgetEnabled}
                    onCheckedChange={v => { setContactWidgetEnabled(v); markDirty() }} />
                </div>

                <div className='grid gap-2 sm:grid-cols-2'>
                  {([['District field', districtMode, setDistrictMode], ['Thana field', thanaMode, setThanaMode]] as const).map(([label, value, set]) => (
                    <div key={label} className='space-y-1.5 rounded-[4px] border p-2.5'>
                      <Label>{label}</Label>
                      <select aria-label={label} value={value}
                        onChange={e => { set(e.target.value as CheckoutFieldMode); markDirty() }}
                        className='h-9 w-full rounded-[4px] border bg-background px-2 text-sm'>
                        <option value='inherit'>Website default</option>
                        <option value='off'>Off</option>
                        <option value='optional'>Optional</option>
                        <option value='required'>Required</option>
                      </select>
                    </div>
                  ))}
                </div>
                <p className='text-xs text-muted-foreground'>District off also hides thana on this landing page.</p>
                <div className='grid gap-2 sm:grid-cols-2'>
                  {([['Coupon default', couponExpandMode, setCouponExpandMode], ['Order notes default', notesExpandMode, setNotesExpandMode]] as const).map(([label, value, set]) => (
                    <div key={label} className='space-y-1.5 rounded-[4px] border p-2.5'>
                      <Label>{label}</Label>
                      <select aria-label={label} value={value}
                        onChange={e => { set(e.target.value as CheckoutExpandMode); markDirty() }}
                        className='h-9 w-full rounded-[4px] border bg-background px-2 text-sm'>
                        <option value='inherit'>Website default</option>
                        <option value='expanded'>Expanded</option>
                        <option value='collapsed'>Collapsed</option>
                      </select>
                    </div>
                  ))}
                </div>

                {pageType === 'template' && (() => {
                  // Active landing template only here; the full
                  // landing library opens in its own place.
                  // Website themes never appear in it.
                  const activePreset = LANDING_TEMPLATES
                    .find((preset) => preset.id === templateId)
                  const visible = filterLandingTemplates(
                    LANDING_TEMPLATES, templateQuery,
                    templateCategory, templateId)
                  return (
                  <div className='space-y-1.5'>
                    <Label>Template</Label>
                    <div className='flex flex-wrap items-center gap-2 rounded-[4px] border p-2.5'>
                      {activePreset ? (
                        <>
                          <span className='w-20 shrink-0'>
                            <TemplateThumbnail preset={activePreset} />
                          </span>
                          <span>
                            <span className='block text-[13px] font-bold'>
                              {activePreset.label}
                            </span>
                            <span className='block text-xs capitalize text-muted-foreground'>
                              {activePreset.category} · {activePreset.sections.length} sections
                            </span>
                          </span>
                          <Badge className='rounded-[4px]'>Active</Badge>
                        </>
                      ) : (
                        <span className='text-[13px] font-bold'>
                          {templateId}
                          <Badge className='ml-2 rounded-[4px]'>Active</Badge>
                        </span>
                      )}
                      <Button type='button' size='sm'
                        className='ml-auto h-8 rounded-[4px]'
                        onClick={() => setTemplateLibraryOpen(true)}>
                        <LayoutGrid className='mr-1 h-4 w-4' />{CHOOSE_LANDING_TEMPLATE_LABEL}
                      </Button>
                    </div>

                    <Dialog open={templateLibraryOpen}
                      onOpenChange={setTemplateLibraryOpen}>
                      <DialogContent
                        className='max-h-[92dvh] w-[min(96vw,72rem)] max-w-none overflow-y-auto rounded-[6px] p-0'>
                        <DialogHeader className='border-b px-3 py-2'>
                          <DialogTitle className='text-[15px]'>
                            {CHOOSE_LANDING_TEMPLATE_LABEL}
                          </DialogTitle>
                        </DialogHeader>
                        <div className='flex flex-wrap items-center gap-1 border-b px-3 py-2'>
                          <span className='relative'>
                            <Search className='pointer-events-none absolute left-2 top-2 h-4 w-4 text-muted-foreground' />
                            <Input value={templateQuery}
                              onChange={(e) => setTemplateQuery(e.target.value)}
                              placeholder='Search' aria-label='Search'
                              className='h-8 w-44 rounded-[4px] pl-8 text-[13px]' />
                          </span>
                          <Button type='button' size='sm'
                            variant={templateCategory === '' ? 'default' : 'outline'}
                            className='h-8 rounded-[4px]'
                            onClick={() => setTemplateCategory('')}>All</Button>
                          {landingCategories(LANDING_TEMPLATES).map((category) => (
                            <Button key={category} type='button' size='sm'
                              variant={templateCategory === category ? 'default' : 'outline'}
                              className='h-8 rounded-[4px] capitalize'
                              onClick={() => setTemplateCategory(category)}>
                              {category}
                            </Button>
                          ))}
                        </div>
                        {visible.length === 0 && (
                          <p className='p-3 text-[13px] text-muted-foreground'>
                            No template matches
                          </p>
                        )}
                        <div className='grid gap-3 p-3 sm:grid-cols-2 lg:grid-cols-3'>
                          {visible.map((preset) => {
                            const isActive = templateId === preset.id
                            return (
                            <div key={preset.id}
                              className={`rounded-[4px] border p-3 ${isActive ? 'border-primary ring-1 ring-primary' : ''}`}>
                              <TemplateThumbnail preset={preset} />
                              <p className='mt-2 flex flex-wrap items-center gap-2 text-[13px] font-bold'>
                                {preset.label}
                                {isActive && (
                                  <Badge className='rounded-[4px]'>Active</Badge>
                                )}
                              </p>
                              <p className='text-xs capitalize text-muted-foreground'>
                                {preset.category} · {preset.sections.length} sections
                              </p>
                              <Button type='button' size='sm'
                                variant={isActive ? 'default' : 'outline'}
                                className='mt-2 h-8 w-full rounded-[4px]'
                                onClick={() => applyPreset(preset)}>
                                {isActive
                                  ? 'Active'
                                  : sections.length > 0
                                    ? 'Replace sections' : 'Use template'}
                              </Button>
                            </div>
                            )
                          })}
                        </div>
                      </DialogContent>
                    </Dialog>
                  </div>
                  )
                })()}
                {pageType === 'template' && (
                <div className='space-y-1.5'>
                  <Label>Brand Primary Color</Label>
                  <div className='flex items-center gap-2'>
                    <input type='color' value={primaryColor} onChange={e => { setPrimaryColor(e.target.value); markDirty() }}
                      className='w-10 h-10 rounded cursor-pointer border' />
                    <span className='text-xs text-muted-foreground'>{primaryColor}</span>
                  </div>
                </div>
                )}
              </TabsContent>

              {/* Content Tab */}
              <TabsContent value='content' className='mt-0 space-y-4'>
                {pageType === 'template' ? (
                  <div className='space-y-4'>
                    <div className='flex flex-wrap items-center justify-between gap-2'>
                      <p className='text-sm font-medium'>Template Sections ({sections.length})</p>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant='outline' size='sm'>
                            <Plus className='h-4 w-4 mr-1' /> Add Section
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent
                          align='end'
                          side='bottom'
                          sideOffset={8}
                          collisionPadding={8}
                          className='grid w-[min(320px,calc(100vw-16px))] grid-cols-2 rounded-[4px] p-1'
                        >
                          {Object.entries(SECTION_TYPES).map(([type, config]) => (
                            <DropdownMenuItem
                              key={type}
                              onSelect={() => addSection(type)}
                              className='flex items-center gap-2 px-3 py-2 text-sm'
                            >
                              <config.icon className='h-4 w-4 shrink-0 text-muted-foreground' />
                              <span>{config.label}</span>
                            </DropdownMenuItem>
                          ))}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                    {sections.length === 0 ? (
                      <div className='rounded-[4px] border border-dashed py-8 text-center text-sm text-muted-foreground'>No sections yet</div>
                    ) : (
                      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onSectionDragEnd}>
                      <SortableContext items={sections.map((_, i) => `sec-${i}`)} strategy={verticalListSortingStrategy}>
                      <div className='space-y-3'>
                        {sections.map((sec, i) => (
                          <SortableSection key={i} id={`sec-${i}`}>
                            {(dragHandle) => (<>
                            <div className='flex items-center justify-between'>
                              <div className='flex items-center gap-2'>
                                {dragHandle}
                                <Badge variant='outline' className='flex items-center gap-1 text-xs uppercase'>
                                  {SECTION_TYPES[sec.type] && (() => { const SecIcon = SECTION_TYPES[sec.type].icon; return <SecIcon className='h-3 w-3' /> })()}
                                  {SECTION_TYPES[sec.type]?.label || sec.type}
                                </Badge>
                                <span className='text-xs text-muted-foreground'>#{i + 1}</span>
                              </div>
                              <div className='flex items-center gap-1'>
                                <button type='button' onClick={() => moveSection(i, 'up')} disabled={i === 0} className='text-xs p-1 rounded hover:bg-muted/50 transition-colors disabled:opacity-30' title='Move up'>
                                  <ChevronUp className='h-3.5 w-3.5' />
                                </button>
                                <button type='button' onClick={() => moveSection(i, 'down')} disabled={i === sections.length - 1} className='text-xs p-1 rounded hover:bg-muted/50 transition-colors disabled:opacity-30' title='Move down'>
                                  <ChevronDown className='h-3.5 w-3.5' />
                                </button>
                                <button type='button' onClick={() => updateSection(i, 'hidden', !sec.hidden)} className={`text-xs p-1 rounded transition-colors ${sec.hidden ? 'text-muted-foreground' : 'text-foreground'}`} title={sec.hidden ? 'Show section' : 'Hide section'}>
                                  {sec.hidden ? <EyeOff className='h-3.5 w-3.5' /> : <Eye className='h-3.5 w-3.5' />}
                                </button>
                                <button type='button' onClick={() => removeSection(i)} className='text-xs p-1 rounded hover:bg-destructive/10 text-destructive transition-colors' title='Remove section'>
                                  <Trash2 className='h-3.5 w-3.5' />
                                </button>
                              </div>
                            </div>
                            {sec.hidden && (
                              <div className='bg-muted/30 rounded px-3 py-2'>
                                <p className='text-xs text-muted-foreground'>This section is hidden and will not appear on the published page.</p>
                              </div>
                            )}
                            <div className='grid grid-cols-2 gap-3'>
                              {renderSectionFields(sec, i)}
                            </div>
                            </>)}
                          </SortableSection>
                        ))}
                      </div>
                      </SortableContext>
                      </DndContext>
                    )}
                  </div>
                ) : !canUseCustomCode ? (
                  <div className='rounded-[4px] border border-dashed p-6 text-center space-y-1'>
                    <p className='text-sm font-medium'>Custom code is locked</p>
                    <p className='text-xs text-muted-foreground'>Custom HTML/CSS/JS needs the Custom Landing Page add-on. Switch to Template mode in General to edit and save this page; your stored code is kept.</p>
                  </div>
                ) : (
                  <div className='space-y-2'>
                    <div className='flex flex-wrap items-center gap-2'>
                      <div className='flex rounded-[4px] border p-0.5' role='tablist' aria-label='Custom code editor'>
                        {([
                          ['html', 'HTML'],
                          ['css', 'CSS'],
                          ['js', 'JavaScript'],
                          ['preview', 'Preview'],
                        ] as [CustomCodeTab, string][]).map(([value, label]) => (
                          <button
                            key={value}
                            type='button'
                            role='tab'
                            aria-selected={codeTab === value}
                            onClick={() => setCodeTab(value)}
                            className={`h-7 rounded-[3px] px-2.5 text-xs font-medium transition-colors ${codeTab === value ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'}`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                      {codeTab === 'preview' && (
                        <div className='flex items-center gap-1'>
                          <Button variant={previewDevice === 'desktop' ? 'secondary' : 'ghost'} size='sm' className='h-7 w-7 p-0' title='Desktop preview (1280px)' aria-label='Desktop preview' onClick={() => setPreviewDevice('desktop')}>
                            <Monitor className='h-3.5 w-3.5' />
                          </Button>
                          <Button variant={previewDevice === 'mobile' ? 'secondary' : 'ghost'} size='sm' className='h-7 w-7 p-0' title='Mobile preview (390px)' aria-label='Mobile preview' onClick={() => setPreviewDevice('mobile')}>
                            <Smartphone className='h-3.5 w-3.5' />
                          </Button>
                          <Button variant='ghost' size='sm' className='h-7 w-7 p-0' title='Reload preview' onClick={() => setPreviewNonce(n => n + 1)}>
                            <RefreshCw className='h-3.5 w-3.5' />
                          </Button>
                        </div>
                      )}
                      <div className='ms-auto flex items-center gap-2'>
                        <Button variant='outline' size='sm' className='h-7 text-xs' onClick={() => {
                          navigator.clipboard.writeText(buildAiInstructions())
                          toast.success('AI instructions copied to clipboard')
                        }}>
                          <Copy className='h-3.5 w-3.5 mr-1' /> Copy AI instructions
                        </Button>
                        <PromptReferenceModal />
                      </div>
                    </div>

                    {codeTab === 'html' && (
                      <CodeEditorTextarea
                        label='Custom HTML'
                        value={customHtml}
                        onChange={v => { setCustomHtml(v); markDirty() }}
                        placeholder={'<section class="hero">\n  <h1>Your headline</h1>\n</section>\n<div id="ecomate-checkout-mount"></div>'}
                      />
                    )}
                    {codeTab === 'css' && (
                      <CodeEditorTextarea
                        label='Custom CSS'
                        value={customCss}
                        onChange={v => { setCustomCss(v); markDirty() }}
                        placeholder={'.hero {\n  padding: 2rem;\n}'}
                      />
                    )}
                    {codeTab === 'js' && (
                      <CodeEditorTextarea
                        label='Custom JavaScript'
                        value={customJs}
                        onChange={v => { setCustomJs(v); markDirty() }}
                        placeholder={'// Runs after the HTML, inside the sandboxed page\nconsole.log("hello")'}
                      />
                    )}
                    {codeTab === 'preview' && (
                      <CustomPreviewFrame doc={previewDoc} device={previewDevice} nonce={previewNonce} />
                    )}

                    <div className='flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground'>
                      <span>
                        {codeTab === 'preview'
                          ? 'Sandboxed preview — isolated from the admin.'
                          : `${codeTab === 'html' ? `HTML · ${codeStats(customHtml)}` : codeTab === 'css' ? `CSS · ${codeStats(customCss)}` : `JavaScript · ${codeStats(customJs)}`} · Full freedom: any HTML, CSS and JS.`}
                      </span>
                      {hasUnsaved && <span className='font-medium text-warning'>Unsaved changes</span>}
                    </div>
                  </div>
                )}
              </TabsContent>

              {/* Products Tab */}
              <TabsContent value='products' className='mt-0 space-y-6'>
                <div className='space-y-1.5'>
                  <Label>Assigned Products</Label>
                  <div className='relative' ref={productSearchRef}>
                    <div className='flex items-center border rounded-[4px] px-3 py-2 bg-background'>
                      <Search className='h-4 w-4 text-muted-foreground mr-2 shrink-0' />
                      <input
                        type='search' name='landing-product-search' autoComplete='off'
                        value={productSearch}
                        onChange={e => setProductSearch(e.target.value)}
                        placeholder='Search products by name...'
                        className='flex-1 text-sm bg-transparent outline-none border-0 p-0'
                      />
                      {searching && <EcoMateLoader size="sm" />}
                    </div>
                    {showProductDropdown && (
                      <div className='absolute z-50 top-full mt-1 left-0 right-0 bg-background border rounded-[4px] shadow-lg max-h-60 overflow-y-auto'>
                        {productResults.map((p: any) => (
                          <button
                            key={p.id}
                            type='button'
                            onClick={() => addProduct(p)}
                            className='w-full flex items-center gap-3 px-3 py-2.5 text-sm hover:bg-muted/50 text-left transition-colors'
                          >
                            {p.images?.[0] ? (
                              <img loading='lazy' src={p.images[0]} alt='' className='w-8 h-8 rounded object-cover bg-muted' />
                            ) : (
                              <div className='w-8 h-8 rounded bg-muted flex items-center justify-center text-xs text-muted-foreground'>?</div>
                            )}
                            <div className='min-w-0 flex-1'>
                              <p className='font-medium truncate'>{p.name}</p>
                              <p className='text-xs text-muted-foreground'>৳{Number(p.basePrice || 0).toLocaleString('en-GB')}</p>
                            </div>
                            <Plus className='h-4 w-4 shrink-0 text-muted-foreground' />
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  {selectedProducts.length > 0 && (
                    <div className='flex flex-wrap items-center gap-1.5 mt-2'>
                      {selectedProducts.map(p => (
                        <Badge key={p.id} variant='secondary' className='gap-1 pr-1 text-xs max-w-[200px]'>
                          <span className='truncate'>{p.name}</span>
                          <button onClick={() => removeProduct(p.id)} className='ml-0.5 hover:text-destructive shrink-0'>
                            <X className='h-3 w-3' />
                          </button>
                        </Badge>
                      ))}
                      {selectedProducts.length > 1 && (
                        <button onClick={() => { setSelectedProducts([]); markDirty() }} className='text-[11px] text-muted-foreground hover:text-destructive ml-1'>
                          Clear all
                        </button>
                      )}
                    </div>
                  )}
                  {selectedProducts.length === 0 && (
                    <p className='text-xs text-muted-foreground'>Search and select products above.</p>
                  )}
                </div>

              </TabsContent>

              {editRow && (
                <TabsContent value='history' className='mt-0 space-y-2'>
                  {(() => {
                    const revisions: any[] = Array.isArray(editRow.trackingJson?.__revisions)
                      ? editRow.trackingJson.__revisions : []
                    if (revisions.length === 0) {
                      return <div className='rounded-[4px] border border-dashed py-8 text-center text-sm text-muted-foreground'>No earlier versions yet — saving or publishing keeps the previous version here.</div>
                    }
                    return revisions.map((r: any) => (
                      <div key={r.savedAt} className='flex flex-wrap items-center gap-2 rounded-[4px] border p-3'>
                        <History className='h-4 w-4 text-muted-foreground' />
                        <span className='min-w-0 flex-1'>
                          <span className='block truncate text-[13px] font-bold'>{r.title || editRow.title}</span>
                          <span className='block text-xs text-muted-foreground'>
                            {fmtDateTime(r.savedAt)} · {Array.isArray(r.sections) ? r.sections.length : 0} sections
                          </span>
                        </span>
                        <Button type='button' size='sm' variant='outline' className='h-8 rounded-[4px]'
                          disabled={rollbackMut.isPending || hasUnsaved}
                          title={hasUnsaved ? 'Save or discard unsaved changes first' : 'Restore this version'}
                          onClick={() => rollbackMut.mutate({ id: editRow.id, savedAt: r.savedAt })}>
                          <RotateCcw className='mr-1 h-4 w-4' /> Rollback
                        </Button>
                      </div>
                    ))
                  })()}
                  {hasUnsaved && <p className='text-xs font-medium text-warning'>Unsaved changes — save first, then rollback.</p>}
                </TabsContent>
              )}
            </div>
          </Tabs>
          {/* Canvas: the page itself fills the remaining area;
              final preview opens in a large modal / new tab. */}
          <div className='relative hidden min-w-0 flex-1 bg-muted/40 lg:block'>
            {slug ? (
              <iframe title='Preview' src={buildPreviewUrl(slug)}
                className='h-full w-full bg-white' />
            ) : (
              <div className='flex h-full items-center justify-center text-sm text-muted-foreground'>
                Preview
              </div>
            )}
          </div>
          </div>

          <div className='border-t px-4 py-3 flex flex-wrap gap-2 justify-between items-center'>
            <div className='flex flex-wrap items-center gap-2'>
                <Button variant='outline' size='sm' disabled={previewing || !title || !slug} onClick={handlePreview}>
                  <ExternalLink className='h-4 w-4 mr-1' /> {previewing ? 'Saving…' : hasUnsaved || !editRow ? 'Save & Preview' : 'Preview'}
                </Button>
                {hasUnsaved && (
                  <span className='text-xs font-medium text-warning'>Unsaved changes — preview saves first, never shows a blank or stale page.</span>
                )}
                {editRow && (editRow.isActive && !editRow.isDraft ? (
                  <Button variant='outline' size='sm' disabled={isPublishing} onClick={() => unpublishMut.mutate(editRow.id)}>
                    <GlobeOff className='h-4 w-4 mr-1' /> Unpublish
                  </Button>
                ) : (
                  <Button variant='outline' size='sm' className='text-success border-green-600' disabled={isPending || isPublishing} onClick={handlePublish}>
                    <Globe className='h-4 w-4 mr-1' /> {hasUnsaved ? 'Save & Publish' : 'Publish'}
                  </Button>
                ))}
            </div>
            <div className='flex gap-2 ms-auto'>
              <Button variant='outline' onClick={requestClose}>Cancel</Button>
              <Button onClick={handleSave} disabled={!title || !slug || isPending}>
                {isPending ? <EcoMateLoader size="sm" className="text-current mr-1" /> : null}
                {editRow ? 'Save' : 'Create'}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {previewModalUrl && (
        <div className='fixed inset-0 z-[90] flex items-center justify-center bg-black/60 p-2 sm:p-4'
          role='dialog' aria-modal='true' aria-label='Preview'>
          <div className='flex h-[94dvh] w-[96vw] flex-col overflow-hidden rounded-[6px] bg-background shadow-xl'>
            <div className='flex items-center gap-2 border-b px-3 py-2'>
              <Eye className='h-4 w-4' />
              <span className='text-[13px] font-extrabold'>Preview</span>
              <div className='ml-auto flex items-center gap-1'>
                <Button size='sm' variant='outline' className='h-8 rounded-[4px]' asChild>
                  <a href={previewModalUrl} target='_blank' rel='noreferrer'>
                    <ExternalLink className='mr-1 h-4 w-4' /> Open in new tab
                  </a>
                </Button>
                <Button size='sm' variant='ghost' className='h-8 w-8 rounded-[4px] p-0'
                  aria-label='Close' onClick={() => setPreviewModalUrl(null)}>
                  <X className='h-4 w-4' />
                </Button>
              </div>
            </div>
            <iframe title='Preview' src={previewModalUrl} className='min-h-0 flex-1 bg-white' />
          </div>
        </div>
      )}

      {/* Media Library picker for section image fields (hero, gallery, review photos,
          video poster). The poster is only rendered by the storefront for native
          <video> sections; YouTube embeds ignore it (iframes have no poster). */}
      <MediaPicker folder='landing-pages'
        open={pickerTarget !== null}
        onOpenChange={(v) => { if (!v) setPickerTarget(null) }}
        selected={pickerSelected}
        multiple={pickerTarget?.kind === 'gallery'}
        accept='image'
        onSelect={handlePickerSelect}
      />

      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={() => setDeleteTarget(null)}
        title='Delete Landing Page'
        desc={`Are you sure you want to delete "${deleteTarget?.title}"?`}
        confirmText='Delete'
        destructive
        isLoading={deleteMut.isPending}
        handleConfirm={() => deleteTarget && deleteMut.mutate(deleteTarget.id)}
      />

      <ConfirmDialog
        open={closeConfirm}
        onOpenChange={() => setCloseConfirm(false)}
        title='Unsaved Changes'
        desc='You have unsaved changes. Are you sure you want to close?'
        confirmText='Discard'
        destructive
        handleConfirm={() => { setCloseConfirm(false); setFormOpen(false); reset(); }}
      />
    </>
  )
}

export function PromptReferenceModal() {
  const [open, setOpen] = useState(false)

  return (
    <>
      <Button variant='outline' size='sm' className='h-7 text-xs' onClick={() => setOpen(true)}>
        <Code className='h-3.5 w-3.5 mr-1' /> Prompt Reference
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className='max-w-2xl max-h-[85vh] overflow-y-auto'>
          <DialogHeader>
            <DialogTitle>Custom Code — Full Integration Guide</DialogTitle>
            <DialogDescription>
              Full HTML, CSS and JavaScript freedom in three fields, running in a sandboxed
              page. Give this to any AI to generate a page for you.
            </DialogDescription>
          </DialogHeader>
          <div className='space-y-4 text-sm'>
            {AI_INSTRUCTION_SECTIONS.map((sec, i) => (
              <div key={i} className='bg-muted/20 rounded-[4px] p-4 space-y-1'>
                <h4 className='font-semibold text-xs uppercase tracking-wider text-muted-foreground'>{sec.title}</h4>
                <p className='text-xs text-foreground/90 leading-relaxed whitespace-pre-wrap'>{sec.content}</p>
              </div>
            ))}

            <div className='border-t pt-4'>
              <h4 className='font-semibold text-sm mb-2'>Copy the instructions for any AI</h4>
              <p className='text-xs text-muted-foreground leading-relaxed mb-3'>
                This copies the same contract shown above, plus a slot for your requirements.
                Paste it into any AI, fill in your requirements, and paste the three blocks it
                returns into the HTML, CSS and JavaScript fields.
              </p>
              <Button variant='default' size='sm' onClick={() => {
                navigator.clipboard.writeText(buildAiInstructions())
                toast.success('AI instructions copied to clipboard')
              }}>
                <Copy className='h-4 w-4 mr-1' /> Copy AI instructions
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}
