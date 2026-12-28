import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  ChevronDown, ChevronUp, Copy, Eye, EyeOff, GripVertical, Monitor,
  Plus, RotateCcw, Smartphone, Trash2,
} from 'lucide-react'
import {
  DndContext, PointerSensor, KeyboardSensor, useSensor, useSensors,
  type DragEndEvent,
} from '@dnd-kit/core'
import {
  SortableContext, arrayMove, sortableKeyboardCoordinates,
  useSortable, verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { themeApi } from './api'
import {
  MAX_BLOCKS, MAX_SECTIONS, SECTION_DEFS,
  sectionDef, validateThemeDocument,
  type SettingKind, type ThemeDocument, type ThemeSection,
} from './theme-schema'

/**
 * Theme/section editor (Builder S3): add/remove/reorder/hide
 * sections, schema-generated settings, draft autosave, signed
 * preview of the real storefront (same renderer), publish only
 * after previewing the current draft revision, rollback.
 * Dark: renders nothing unless the API gate is enabled.
 * Editor JS lives in admin only — never in the storefront bundle.
 */

const ADDABLE = SECTION_DEFS.filter(
  (d) => !['header', 'footer', 'product-card', 'order-form', 'newsletter'].includes(d.type),
)

function newSection(type: string): ThemeSection {
  const def = sectionDef(type)!
  return {
    id: `${type}-${Math.random().toString(36).slice(2, 8)}`,
    type, variant: def.variants[0], enabled: true, settings: {},
    ...(def.blockSettings ? { blocks: [] } : {}),
  }
}

function SettingField({ name, kind, value, onChange }: {
  name: string; kind: SettingKind; value: unknown;
  onChange: (v: unknown) => void;
}) {
  const label = name.replace(/([a-z])([A-Z])/g, '$1 $2')
  if (kind.kind === 'bool') {
    return (
      <div className='flex items-center justify-between gap-2 py-1'>
        <Label className='text-[13px] capitalize'>{label}</Label>
        <Switch checked={value === true} aria-label={label}
          onCheckedChange={(on) => onChange(on)} />
      </div>
    )
  }
  if (kind.kind === 'enum') {
    return (
      <div className='py-1'>
        <Label className='text-[13px] capitalize'>{label}</Label>
        <div className='mt-1 flex flex-wrap gap-1'>
          {kind.values.map((v) => (
            <Button key={v} size='sm' type='button'
              variant={value === v ? 'default' : 'outline'}
              className='h-8 rounded-[4px]' onClick={() => onChange(v)}>{v}</Button>
          ))}
        </div>
      </div>
    )
  }
  if (kind.kind === 'range') {
    return (
      <div className='flex items-center justify-between gap-2 py-1'>
        <Label className='text-[13px] capitalize'>{label}</Label>
        <Input type='number' min={kind.min} max={kind.max} aria-label={label}
          className='h-9 w-24 rounded-[4px]'
          value={typeof value === 'number' ? value : ''}
          onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))} />
      </div>
    )
  }
  if (kind.kind === 'color') {
    return (
      <div className='flex items-center justify-between gap-2 py-1'>
        <Label className='text-[13px] capitalize'>{label}</Label>
        <input type='color' aria-label={label}
          className='h-9 w-12 cursor-pointer rounded-[4px] border bg-background p-0.5'
          value={typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : '#1446cb'}
          onChange={(e) => onChange(e.target.value)} />
      </div>
    )
  }
  return (
    <div className='py-1'>
      <Label className='text-[13px] capitalize'>{label}</Label>
      <Input className='mt-1 h-9 rounded-[4px]' aria-label={label}
        value={typeof value === 'string' ? value : ''}
        onChange={(e) => onChange(e.target.value || undefined)} />
    </div>
  )
}

function SortableRow({ section, selected, onSelect, onMove, onToggle, onDuplicate, onDelete }: {
  section: ThemeSection; selected: boolean;
  onSelect: () => void; onMove: (dir: -1 | 1) => void;
  onToggle: () => void; onDuplicate: () => void; onDelete: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition } =
    useSortable({ id: section.id })
  const def = sectionDef(section.type)
  return (
    <div ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={`flex items-center gap-1 rounded-[4px] border px-2 py-1.5 ${selected ? 'border-primary-ink bg-primary/5' : ''} ${section.enabled === false ? 'opacity-50' : ''}`}>
      <button type='button' aria-label={`Drag ${def?.label.en ?? section.type}`}
        className='cursor-grab p-1 text-muted-foreground' {...attributes} {...listeners}>
        <GripVertical className='h-4 w-4' />
      </button>
      <button type='button' onClick={onSelect} className='min-w-0 flex-1 text-left'>
        <span className='block truncate text-[13px] font-bold'>{def?.label.en ?? section.type}</span>
        <span className='block truncate text-xs text-muted-foreground'>{section.variant}</span>
      </button>
      <Button size='sm' variant='ghost' className='h-8 w-8 rounded-[4px] p-0'
        aria-label='Move up' onClick={() => onMove(-1)}><ChevronUp className='h-4 w-4' /></Button>
      <Button size='sm' variant='ghost' className='h-8 w-8 rounded-[4px] p-0'
        aria-label='Move down' onClick={() => onMove(1)}><ChevronDown className='h-4 w-4' /></Button>
      <Button size='sm' variant='ghost' className='h-8 w-8 rounded-[4px] p-0'
        aria-label={section.enabled === false ? 'Show' : 'Hide'} onClick={onToggle}>
        {section.enabled === false ? <EyeOff className='h-4 w-4' /> : <Eye className='h-4 w-4' />}
      </Button>
      <Button size='sm' variant='ghost' className='h-8 w-8 rounded-[4px] p-0'
        aria-label='Duplicate' onClick={onDuplicate}><Copy className='h-4 w-4' /></Button>
      <Button size='sm' variant='ghost' className='h-8 w-8 rounded-[4px] p-0'
        aria-label='Delete' onClick={onDelete}><Trash2 className='h-4 w-4' /></Button>
    </div>
  )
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
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [savedRevision, setSavedRevision] = useState(0)
  const [previewedRevision, setPreviewedRevision] = useState(-1)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [mobile, setMobile] = useState(false)
  const [confirmPublish, setConfirmPublish] = useState(false)
  const dirty = useRef(false)
  const sensors = useSensors(
    useSensor(PointerSensor), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )

  useEffect(() => {
    if (state.data?.enabled && state.data.draft && !dirty.current) {
      setDoc(state.data.draft as ThemeDocument)
      setSavedRevision((state.data.draft as ThemeDocument).revision ?? 0)
    }
  }, [state.data])

  const save = useMutation({
    mutationFn: (d: ThemeDocument) => themeApi.saveDraft(websiteId, d, savedRevision),
    onSuccess: (r) => { setSavedRevision(r.revision); dirty.current = false },
    onError: (e: any) => {
      toast.error(e?.response?.data?.message ?? 'Save failed')
      if (e?.response?.status === 409) {
        dirty.current = false
        qc.invalidateQueries({ queryKey: ['website-theme', websiteId] })
      }
    },
  })

  // Debounced autosave; invalid documents never leave the editor
  // (Rust re-validates regardless — authority stays server-side).
  useEffect(() => {
    if (!doc || !dirty.current) return
    if (validateThemeDocument(doc).length > 0) return
    const t = setTimeout(() => save.mutate(doc), 800)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc])

  const publish = useMutation({
    mutationFn: () => themeApi.publish(websiteId, savedRevision),
    onSuccess: () => {
      toast.success('Published')
      setConfirmPublish(false)
      qc.invalidateQueries({ queryKey: ['website-theme', websiteId] })
    },
    onError: (e: any) => toast.error(e?.response?.data?.message ?? 'Publish failed'),
  })
  const discard = useMutation({
    mutationFn: () => themeApi.discard(websiteId),
    onSuccess: () => {
      dirty.current = false
      qc.invalidateQueries({ queryKey: ['website-theme', websiteId] })
    },
  })
  const rollback = useMutation({
    mutationFn: (revision: number) => themeApi.rollback(websiteId, revision),
    onSuccess: () => {
      toast.success('Rolled back')
      dirty.current = false
      qc.invalidateQueries({ queryKey: ['website-theme', websiteId] })
    },
  })

  if (!state.data?.enabled || !doc) return null

  const update = (next: ThemeDocument) => { dirty.current = true; setDoc(next) }
  const selected = doc.sections.find((s) => s.id === selectedId) ?? null
  const errors = validateThemeDocument(doc)
  const canPublish = errors.length === 0 && !dirty.current
    && previewedRevision === savedRevision && savedRevision > 0

  const move = (index: number, dir: -1 | 1) => {
    const target = index + dir
    if (target < 0 || target >= doc.sections.length) return
    update({ ...doc, sections: arrayMove(doc.sections, index, target) })
  }
  const onDragEnd = (e: DragEndEvent) => {
    const from = doc.sections.findIndex((s) => s.id === e.active.id)
    const to = doc.sections.findIndex((s) => s.id === e.over?.id)
    if (from >= 0 && to >= 0 && from !== to) {
      update({ ...doc, sections: arrayMove(doc.sections, from, to) })
    }
  }
  const patchSection = (id: string, patch: Partial<ThemeSection>) =>
    update({ ...doc, sections: doc.sections.map((s) => (s.id === id ? { ...s, ...patch } : s)) })

  const openPreview = async () => {
    try {
      // Migrated/unsaved draft (revision 0) must persist first:
      // preview reads the stored draft behind the signed token.
      let revision = savedRevision
      if (revision === 0 || dirty.current) {
        const saved = await themeApi.saveDraft(websiteId, doc, savedRevision)
        revision = saved.revision
        setSavedRevision(revision)
        dirty.current = false
      }
      const { token } = await themeApi.previewToken(websiteId)
      const host = domain ? `https://${domain}` : ''
      setPreviewUrl(`${host}/?theme_preview=${encodeURIComponent(token)}`)
      setPreviewedRevision(revision)
    } catch (e: any) {
      toast.error(e?.response?.data?.message ?? 'Preview failed')
    }
  }

  const groupSelect = (group: 'header' | 'footer' | 'productCard', type: string) => (
    <div className='py-1'>
      <Label className='text-[13px]'>{sectionDef(type)?.label.en}</Label>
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

  return (
    <Card id='website-section-customize' className='rounded-[4px] shadow-none'>
      <CardContent className='p-0'>
        <div className='flex flex-wrap items-center gap-2 border-b px-3 py-2'>
          <h2 className='text-[13px] font-extrabold'>Customize</h2>
          <span className='text-xs text-muted-foreground'>
            {save.isPending ? 'Saving…' : dirty.current ? 'Unsaved' : `Draft r${savedRevision}`}
          </span>
          <div className='ml-auto flex flex-wrap items-center gap-1'>
            <Button size='sm' variant='outline' className='h-8 rounded-[4px]'
              onClick={() => setMobile(!mobile)} aria-label='Preview width'>
              {mobile ? <Smartphone className='h-4 w-4' /> : <Monitor className='h-4 w-4' />}
            </Button>
            <Button size='sm' variant='outline' className='h-8 rounded-[4px]'
              disabled={save.isPending} onClick={openPreview}>
              <Eye className='mr-1 h-4 w-4' /> Preview
            </Button>
            <Button size='sm' variant='ghost' className='h-8 rounded-[4px]'
              onClick={() => discard.mutate()}>
              <RotateCcw className='mr-1 h-4 w-4' /> Discard
            </Button>
            {confirmPublish ? (
              <Button size='sm' className='h-8 rounded-[4px]'
                disabled={!canPublish || publish.isPending}
                onClick={() => publish.mutate()}>Confirm publish</Button>
            ) : (
              <Button size='sm' className='h-8 rounded-[4px]'
                disabled={!canPublish} onClick={() => setConfirmPublish(true)}>
                Publish
              </Button>
            )}
          </div>
        </div>

        <div className='grid gap-3 p-3 lg:grid-cols-[300px_1fr_280px]'>
          <div className='space-y-2'>
            {/* Template switching lives in the gallery above:
                preview mandatory, apply to draft only. No instant
                switch here (it bypassed preview + confirm). */}
            <div className='flex flex-wrap items-center gap-1'>
              <span className='text-[13px] font-bold capitalize'>{doc.templateId}</span>
              <span className='text-xs text-muted-foreground'>{doc.templateVersion}</span>
              <Button size='sm' type='button' variant='outline'
                className='ml-auto h-8 rounded-[4px]'
                onClick={() => document.getElementById('website-section-template')
                  ?.scrollIntoView({ block: 'start' })}>
                Template
              </Button>
            </div>
            {groupSelect('header', 'header')}
            {groupSelect('footer', 'footer')}
            {groupSelect('productCard', 'product-card')}
            <DndContext sensors={sensors} onDragEnd={onDragEnd}>
              <SortableContext items={doc.sections.map((s) => s.id)}
                strategy={verticalListSortingStrategy}>
                <div className='space-y-1.5'>
                  {doc.sections.map((section, i) => (
                    <SortableRow key={section.id} section={section}
                      selected={section.id === selectedId}
                      onSelect={() => setSelectedId(section.id)}
                      onMove={(dir) => move(i, dir)}
                      onToggle={() => patchSection(section.id, { enabled: section.enabled === false })}
                      onDuplicate={() => doc.sections.length < MAX_SECTIONS && update({
                        ...doc,
                        sections: [
                          ...doc.sections.slice(0, i + 1),
                          { ...section, id: `${section.type}-${Math.random().toString(36).slice(2, 8)}` },
                          ...doc.sections.slice(i + 1),
                        ],
                      })}
                      onDelete={() => update({
                        ...doc, sections: doc.sections.filter((s) => s.id !== section.id),
                      })} />
                  ))}
                </div>
              </SortableContext>
            </DndContext>
            <div className='flex flex-wrap gap-1'>
              {ADDABLE.map((def) => (
                <Button key={def.type} size='sm' variant='outline'
                  className='h-8 rounded-[4px]'
                  disabled={doc.sections.length >= MAX_SECTIONS}
                  onClick={() => {
                    const section = newSection(def.type)
                    update({ ...doc, sections: [...doc.sections, section] })
                    setSelectedId(section.id)
                  }}>
                  <Plus className='mr-1 h-3.5 w-3.5' />{def.label.en}
                </Button>
              ))}
            </div>
            {(state.data.revisions?.length ?? 0) > 0 && (
              <div className='space-y-1 border-t pt-2'>
                <Label className='text-[13px]'>History</Label>
                {state.data.revisions!.map((r) => (
                  <div key={r.revision} className='flex items-center gap-2 text-[13px]'>
                    <span className='flex-1'>r{r.revision} · {r.templateId}</span>
                    <Button size='sm' variant='ghost' className='h-8 rounded-[4px]'
                      onClick={() => rollback.mutate(r.revision)}>Rollback</Button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className='min-h-[480px] overflow-hidden rounded-[4px] border bg-muted/30'>
            {previewUrl ? (
              <iframe title='Preview' src={previewUrl}
                className='h-full min-h-[480px] w-full bg-white'
                style={mobile ? { width: 390, marginInline: 'auto', display: 'block' } : undefined} />
            ) : (
              <div className='flex h-full min-h-[480px] items-center justify-center'>
                <Button size='sm' variant='outline' className='h-8 rounded-[4px]'
                  disabled={save.isPending} onClick={openPreview}>
                  <Eye className='mr-1 h-4 w-4' /> Preview
                </Button>
              </div>
            )}
          </div>

          <div>
            {selected ? (
              <>
                <Label className='text-[13px] font-extrabold'>
                  {sectionDef(selected.type)?.label.en}
                </Label>
                <div className='mt-1 flex flex-wrap gap-1'>
                  {sectionDef(selected.type)!.variants.map((v) => (
                    <Button key={v} size='sm' type='button'
                      variant={selected.variant === v ? 'default' : 'outline'}
                      className='h-8 rounded-[4px]'
                      onClick={() => patchSection(selected.id, { variant: v })}>{v}</Button>
                  ))}
                </div>
                {Object.entries(sectionDef(selected.type)!.settings).map(([name, kind]) => (
                  <SettingField key={name} name={name} kind={kind}
                    value={selected.settings[name]}
                    onChange={(v) => patchSection(selected.id, {
                      settings: { ...selected.settings, [name]: v },
                    })} />
                ))}
                {sectionDef(selected.type)?.blockSettings && (
                  <div className='mt-2 space-y-2 border-t pt-2'>
                    {(selected.blocks ?? []).map((block, bi) => (
                      <div key={bi} className='rounded-[4px] border p-2'>
                        {Object.entries(sectionDef(selected.type)!.blockSettings!).map(([name, kind]) => (
                          <SettingField key={name} name={name} kind={kind}
                            value={block[name]}
                            onChange={(v) => patchSection(selected.id, {
                              blocks: (selected.blocks ?? []).map((b, i) =>
                                i === bi ? { ...b, [name]: v } : b),
                            })} />
                        ))}
                        <Button size='sm' variant='ghost' className='h-8 rounded-[4px]'
                          onClick={() => patchSection(selected.id, {
                            blocks: (selected.blocks ?? []).filter((_, i) => i !== bi),
                          })}><Trash2 className='mr-1 h-4 w-4' />Remove</Button>
                      </div>
                    ))}
                    <Button size='sm' variant='outline' className='h-8 rounded-[4px]'
                      disabled={(selected.blocks?.length ?? 0) >= MAX_BLOCKS}
                      onClick={() => patchSection(selected.id, {
                        blocks: [...(selected.blocks ?? []), {}],
                      })}>
                      <Plus className='mr-1 h-3.5 w-3.5' />Add
                    </Button>
                  </div>
                )}
              </>
            ) : (
              <>
                <Label className='text-[13px] font-extrabold'>Colours</Label>
                {(['primary', 'accent', 'text', 'bg'] as const).map((name) => (
                  <SettingField key={name} name={name} kind={{ kind: 'color' }}
                    value={doc.tokens?.[name]}
                    onChange={(v) => update({ ...doc, tokens: { ...doc.tokens, [name]: v } })} />
                ))}
                <SettingField name='density' kind={{ kind: 'enum', values: ['comfortable', 'compact'] }}
                  value={doc.tokens?.density}
                  onChange={(v) => update({ ...doc, tokens: { ...doc.tokens, density: v } })} />
              </>
            )}
            {errors.length > 0 && (
              <ul className='mt-2 space-y-1 text-[13px] text-destructive'>
                {errors.slice(0, 5).map((e) => <li key={e}>{e}</li>)}
              </ul>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  )
}
