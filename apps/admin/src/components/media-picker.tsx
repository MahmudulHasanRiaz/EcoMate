import { useState, useCallback, useEffect, useRef } from 'react'
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Upload, Check, ImageIcon, Film, Search, Link2, X } from 'lucide-react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { SafeImage } from '@/components/safe-image'
import {
  mediaApi,
  uploadApi,
  mediaUrl,
  type MediaResponse,
  type UploadResult,
} from '@/features/media/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'

type Props = {
  open: boolean
  onOpenChange: (v: boolean) => void
  selected: string[]
  onSelect: (urls: string[]) => void
  multiple?: boolean
  /** Filter library to images only by default; pass 'all' to include videos. */
  accept?: 'image' | 'all'
}

type PendingUpload = {
  id: string
  name: string
  progress: number
  status: 'uploading' | 'done' | 'error'
  error?: string
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

/**
 * Human-readable file label, or '' when the value carries no real name.
 * Filenames arrive as bare names, paths (`uploads/<uuid>.jpg`), URLs, or
 * `<uuid>-photo.jpg`; alt text is sometimes the UUID itself. The previous
 * version only stripped a UUID anchored at the very start and fell back to
 * `alt` unchecked, so path-prefixed names and UUID alt text showed raw.
 */
const cleanName = (value: unknown): string => {
  if (typeof value !== 'string') return ''
  let name = value.trim().split(/[?#]/)[0]
  try { name = decodeURIComponent(name) } catch { /* keep raw */ }
  name = name.split(/[\\/]/).filter(Boolean).pop() ?? ''
  name = name.replace(new RegExp(`^${UUID_RE.source}[-_]?`, 'i'), '')
  if (UUID_RE.test(name)) {
    name = name.replace(new RegExp(UUID_RE.source, 'gi'), '').replace(/^[-_.\s]+/, '').replace(/[-_\s]+(?=\.)/, '')
  }
  if (!name || /^\.[a-z0-9]+$/i.test(name)) return ''
  if (/^[0-9a-f]{16,}(\.[a-z0-9]+)?$/i.test(name)) return '' // bare hash name
  return name
}

const friendlyName = (m: any) =>
  cleanName(m?.filename) || cleanName(m?.alt) || cleanName(m?.url) || 'Image'

/**
 * Derivative manifest values are normally path strings, but legacy rows can
 * carry objects ({ url } / { path } / { src } / { key }). Passing an object
 * to mediaUrl throws (`url.startsWith is not a function`) and takes the tile
 * down, so extract the string first and drop anything unusable.
 */
const manifestUrl = (value: unknown): string | undefined => {
  const raw =
    typeof value === 'string'
      ? value
      : value && typeof value === 'object'
        ? ((value as any).url ?? (value as any).path ?? (value as any).src ?? (value as any).key)
        : undefined
  if (typeof raw !== 'string' || !raw) return undefined
  return raw.startsWith('data:') ? raw : mediaUrl(raw)
}

const normalizeManifest = (manifest: unknown): Record<string, string> | undefined => {
  if (!manifest || typeof manifest !== 'object') return undefined
  const entries = Object.entries(manifest as Record<string, unknown>)
    .map(([k, v]) => [k, manifestUrl(v)] as const)
    .filter((e): e is [string, string] => !!e[1])
  return entries.length ? Object.fromEntries(entries) : undefined
}
export function MediaPicker({
  open,
  onOpenChange,
  selected,
  onSelect,
  multiple = true,
  accept = 'image',
}: Props) {
  const queryClient = useQueryClient()
  const [search, setSearch] = useState('')
  const [localSelected, setLocalSelected] = useState<string[]>(selected)
  const [dragActive, setDragActive] = useState(false)
  const [urlInput, setUrlInput] = useState('')
  const [urlBusy, setUrlBusy] = useState(false)
  const [pending, setPending] = useState<PendingUpload[]>([])
  const dropRef = useRef<HTMLDivElement | null>(null)
  const fileInputId = useRef(`media-picker-input-${Math.random().toString(36).slice(2)}`)

  useEffect(() => {
    if (open) setLocalSelected(selected)
  }, [open, selected])

  const { data, isLoading, fetchNextPage, hasNextPage, isFetchingNextPage } =
    useInfiniteQuery({
      queryKey: ['media', 'picker', accept, search],
      queryFn: ({ pageParam }) =>
        mediaApi
          .list({
            page: pageParam,
            perPage: 60,
            search: search || undefined,
            type: accept === 'image' ? 'image' : undefined,
          })
          .then((r) => r.data),
      initialPageParam: 1,
      getNextPageParam: (lastPage) =>
        lastPage.meta.page < lastPage.meta.totalPages
          ? lastPage.meta.page + 1
          : undefined,
      enabled: open,
    })

  const allMedia = (data?.pages || []).flatMap((p) => p.data)

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['media'] })
  }

  const ingestFiles = useCallback(
    async (files: File[]) => {
      if (!files.length) return
      const valid = files.filter((f) =>
        accept === 'image' ? f.type.startsWith('image/') : f.type.startsWith('image/') || f.type.startsWith('video/'),
      )
      if (!valid.length) {
        toast.error('No supported files in selection')
        return
      }
      const justUploaded: string[] = []
      // Upload sequentially — firing every file at once on a weak/slow
      // connection saturates the pipe, hits proxy timeouts and stalls the UI.
      for (const file of valid) {
        const entry: PendingUpload = {
          id: `${file.name}-${file.size}-${file.lastModified}-${Math.random()}`,
          name: file.name,
          progress: 0,
          status: 'uploading' as const,
        }
        setPending((prev) => [...prev, entry])
        try {
          const res = await uploadApi.file(file, {
            onProgress: (pct) =>
              setPending((prev) =>
                prev.map((p) => (p.id === entry.id ? { ...p, progress: pct } : p)),
              ),
          })
          justUploaded.push(res.data.url)
          setPending((prev) =>
            prev.map((p) =>
              p.id === entry.id ? { ...p, progress: 100, status: 'done' } : p,
            ),
          )
        } catch (err: unknown) {
          const message =
            (err as { response?: { data?: { message?: string } } })?.response?.data?.message ||
            (err as Error)?.message ||
            'Upload failed'
          setPending((prev) =>
            prev.map((p) =>
              p.id === entry.id ? { ...p, progress: 100, status: 'error', error: message } : p,
            ),
          )
          toast.error(`${file.name}: ${message}`)
        }
      }
      invalidate()
      if (justUploaded.length) {
        setLocalSelected((prev) => {
          if (!multiple) return [justUploaded[justUploaded.length - 1]]
          const set = new Set([...prev, ...justUploaded])
          return Array.from(set)
        })
      }
      window.setTimeout(() => {
        setPending((prev) => prev.filter((p) => p.status === 'uploading'))
      }, 1500)
    },
    [accept, multiple, queryClient],
  )

  const handleInputChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files
      if (!files?.length) return
      await ingestFiles(Array.from(files))
      e.target.value = ''
    },
    [ingestFiles],
  )

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setDragActive(true)
  }
  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (e.currentTarget === dropRef.current) setDragActive(false)
  }
  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setDragActive(false)
    const files = Array.from(e.dataTransfer.files || [])
    if (files.length) await ingestFiles(files)
    const url = e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain')
    if (!files.length && url && /^https?:\/\//i.test(url)) {
      setUrlInput(url)
    }
  }

  const handlePaste = useCallback(
    async (e: ClipboardEvent) => {
      if (!open) return
      const items = e.clipboardData?.items
      if (!items) return
      const files: File[] = []
      let text = ''
      for (const it of items) {
        if (it.kind === 'file') {
          const f = it.getAsFile()
          if (f) files.push(f)
        } else if (it.kind === 'string' && it.type === 'text/plain') {
          await new Promise<void>((res) => {
            it.getAsString((s) => {
              text = s
              res()
            })
          })
        }
      }
      if (files.length) {
        await ingestFiles(files)
        return
      }
      if (text && /^https?:\/\/\S+\.(png|jpe?g|webp|gif|svg|avif|mp4|webm)(\?\S*)?$/i.test(text)) {
        setUrlInput(text)
      }
    },
    [open, ingestFiles],
  )

  useEffect(() => {
    if (!open) return
    document.addEventListener('paste', handlePaste)
    return () => document.removeEventListener('paste', handlePaste)
  }, [open, handlePaste])

  const handleUrlImport = async () => {
    const url = urlInput.trim()
    if (!url) return
    setUrlBusy(true)
    try {
      const res: { data: UploadResult } = await uploadApi.fromUrl(url)
      toast.success('Downloaded to library')
      setUrlInput('')
      invalidate()
      setLocalSelected((prev) => {
        if (!multiple) return [res.data.url]
        return Array.from(new Set([...prev, res.data.url]))
      })
    } catch (err: unknown) {
      const message =
        (err as { response?: { data?: { message?: string } } })?.response?.data?.message ||
        (err as Error)?.message ||
        'Failed to fetch URL'
      toast.error(message)
    } finally {
      setUrlBusy(false)
    }
  }

  const toggle = (url: string) => {
    if (multiple) {
      setLocalSelected((prev) =>
        prev.includes(url) ? prev.filter((u) => u !== url) : [...prev, url],
      )
    } else {
      setLocalSelected([url])
    }
  }

  const handleConfirm = () => {
    const unusable = new Set(
      allMedia
        .filter((m: MediaResponse) => m.processingStatus === 'FAILED' || m.processingStatus === 'PROCESSING')
        .map((m: MediaResponse) => m.url),
    )
    onSelect(localSelected.filter((url) => !unusable.has(url)))
    onOpenChange(false)
  }

  const uploadingCount = pending.filter((p) => p.status === 'uploading').length

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='max-w-5xl max-h-[90vh] flex flex-col'>
        <DialogHeader>
          <DialogTitle>Media Library</DialogTitle>
        </DialogHeader>

        <div className='flex flex-wrap items-center gap-2 mb-3'>
          <div className='relative flex-1 min-w-[220px]'>
            <Search className='absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground' />
            <Input
              type='search' name='media-search' autoComplete='off' placeholder='Search files…'
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className='pl-8'
            />
          </div>
          <div className='flex items-center gap-2 min-w-[280px]'>
            <div className='relative flex-1'>
              <Link2 className='absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground' />
              <Input
                type='url' inputMode='url' name='media-import-url' autoComplete='off' placeholder='Paste image URL…'
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    handleUrlImport()
                  }
                }}
                className='pl-8'
                disabled={urlBusy}
              />
            </div>
            <Button
              variant='outline'
              size='sm'
              onClick={handleUrlImport}
              disabled={!urlInput.trim() || urlBusy}
            >
              {urlBusy ? <EcoMateLoader size='sm' /> : 'Fetch'}
            </Button>
          </div>
          <label htmlFor={fileInputId.current} className='cursor-pointer'>
            <Button variant='outline' size='sm' asChild>
              <span>
                <Upload className='h-4 w-4 mr-1' />
                Upload
              </span>
            </Button>
            <input
              id={fileInputId.current}
              type='file'
              accept={accept === 'image' ? 'image/*' : 'image/*,video/*'}
              multiple
              onChange={handleInputChange}
              className='hidden'
            />
          </label>
        </div>

        <div
          ref={dropRef}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={`relative flex-1 overflow-y-auto rounded-lg border-2 border-dashed transition-colors ${
            dragActive ? 'border-primary bg-primary/5' : 'border-transparent'
          }`}
        >
          {dragActive && (
            <div className='pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center bg-primary/10 text-primary'>
              <Upload className='h-10 w-10 mb-2' />
              <p className='font-medium'>Drop to upload to library</p>
            </div>
          )}

          {isLoading ? (
            <div className='flex justify-center py-10'>
              <EcoMateLoader size='md' />
            </div>
          ) : allMedia.length === 0 && !pending.length ? (
            <div className='flex flex-col items-center py-12 text-muted-foreground'>
              <ImageIcon className='h-10 w-10 mb-2' />
              <p>No media yet — drag files here or use Upload / URL import above.</p>
            </div>
          ) : (
            <div className='grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 gap-2 p-1'>
              {pending.map((p) => (
                <div
                  key={p.id}
                  className='relative aspect-square rounded-lg border bg-muted/30 flex flex-col items-center justify-center text-xs gap-1 p-2 text-center'
                >
                  {p.status === 'uploading' ? (
                    <EcoMateLoader size='sm' />
                  ) : p.status === 'error' ? (
                    <X className='h-5 w-5 text-destructive' />
                  ) : (
                    <Check className='h-5 w-5 text-emerald-500' />
                  )}
                  <p className='line-clamp-2 break-all'>{p.name}</p>
                  {p.status === 'uploading' && p.progress > 0 && (
                    <p className='text-[10px] text-primary'>{p.progress}%</p>
                  )}
                  {p.error && <p className='text-destructive text-[10px]'>{p.error}</p>}
                </div>
              ))}
              {allMedia.map((m: MediaResponse) => {
                const isSel = localSelected.includes(m.url)
                const broken = (m as any).processingStatus === 'FAILED'
                const processing = (m as any).processingStatus === 'PROCESSING'
                const unusable = broken || processing
                const label = friendlyName(m)
                return (
                  <div
                    key={m.id}
                    aria-disabled={unusable || undefined}
                    title={unusable ? `${label} — ${broken ? 'broken, cannot be selected' : 'still processing'}` : label}
                    className={`group relative aspect-square rounded-lg border-2 overflow-hidden bg-muted/30 transition-all ${
                      unusable
                        ? 'cursor-not-allowed border-transparent'
                        : isSel
                          ? 'cursor-pointer border-primary ring-2 ring-primary/30'
                          : 'cursor-pointer border-transparent hover:border-primary/50'
                    }`}
                    onClick={() => !unusable && toggle(m.url)}
                  >
                    {m.mimeType.startsWith('image/') ? (
                      <SafeImage
                        src={mediaUrl(m.url)}
                        alt={label}
                        className='w-full h-full object-cover'
                        variant='thumbnail'
                        derivativeManifest={normalizeManifest((m as any).derivativeManifest)}
                        blurUrl={manifestUrl((m as any).blurUrl)}
                      />
                    ) : (
                      <div className='w-full h-full flex items-center justify-center'>
                        <Film className='h-6 w-6 text-muted-foreground' />
                      </div>
                    )}
                    {unusable && <div className={`absolute top-1 left-1 rounded-[2px] px-1.5 py-0.5 text-[10px] font-bold text-white ${broken ? 'bg-destructive' : 'bg-amber-600'}`}>{broken ? 'Broken' : 'Processing'}</div>}
                    {isSel && !unusable && (
                      <div className='absolute top-1 right-1 bg-primary rounded-full p-0.5'>
                        <Check className='h-3 w-3 text-primary-foreground' />
                      </div>
                    )}
                    <div className='absolute bottom-0 inset-x-0 bg-gradient-to-t from-black/70 to-transparent px-1.5 py-1 text-[10px] text-white truncate opacity-100'>
                      {label}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
          {hasNextPage && (
            <div className='flex justify-center py-3'>
              <Button
                variant='outline'
                size='sm'
                onClick={() => fetchNextPage()}
                disabled={isFetchingNextPage}
              >
                {isFetchingNextPage ? (
                  <EcoMateLoader size='sm' className='mr-1' />
                ) : (
                  <ImageIcon className='h-4 w-4 mr-1' />
                )}
                Load more
              </Button>
            </div>
          )}
        </div>

        <div className='flex justify-between items-center pt-3 border-t mt-3'>
          <span className='text-sm text-muted-foreground'>
            {data?.pages?.[0]?.meta.total ?? 0} files · {localSelected.length} selected
            {uploadingCount > 0 && (
              <span className='text-primary ml-2'>{uploadingCount} uploading…</span>
            )}
          </span>
          <div className='flex gap-2'>
            <Button variant='outline' onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button disabled={!localSelected.length} onClick={handleConfirm}>Use selected{multiple ? ` (${localSelected.length})` : ''}</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
