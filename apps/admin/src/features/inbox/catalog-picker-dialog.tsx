import { useState } from 'react'
import { LayoutGrid, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import {
  useProductSearch,
  type ProductOption,
} from './product-search'

function money(value: number): string {
  return `৳${Number(value || 0).toLocaleString()}`
}

/**
 * Pick products and send them as one catalog message in the chat.
 * Compact: search, tap to add, tap a chip to remove, send.
 *
 * Uncontrolled by default (renders its own trigger button). Pass
 * `open`/`onOpenChange` to open it from elsewhere — e.g. the composer
 * attach (+) menu — in which case no trigger button is rendered.
 */
export function CatalogPickerDialog({
  onSend,
  open: controlledOpen,
  onOpenChange,
}: {
  onSend: (productIds: string[]) => void
  open?: boolean
  onOpenChange?: (open: boolean) => void
}) {
  const [internalOpen, setInternalOpen] = useState(false)
  const open = controlledOpen ?? internalOpen
  const setOpen = (next: boolean) => {
    setInternalOpen(next)
    onOpenChange?.(next)
  }
  const { search, setSearch, results, status } = useProductSearch(10, open)
  const [picked, setPicked] = useState<ProductOption[]>([])

  const add = (product: ProductOption) => {
    if (picked.some((p) => p.id === product.id) || picked.length >= 20) return
    setPicked((current) => [...current, product])
    setSearch('')
  }

  const send = () => {
    if (!picked.length) return
    onSend(picked.map((p) => p.id))
    setPicked([])
    setOpen(false)
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {controlledOpen === undefined && (
        <DialogTrigger asChild>
          <Button
            size='sm'
            variant='outline'
            className='h-7 px-2 text-xs'
            aria-label='Send catalog'
            title='Send catalog'
          >
            <LayoutGrid className='size-3.5' aria-hidden />
            Catalog
          </Button>
        </DialogTrigger>
      )}
      <DialogContent className='max-h-[90dvh] overflow-y-auto sm:max-w-md'>
        <DialogHeader>
          <DialogTitle>Send catalog</DialogTitle>
        </DialogHeader>
        <div className='flex flex-col gap-3'>
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder='Search products…'
            aria-label='Search products'
            className='h-8 text-sm'
          />
          {status === 'loading' && (
            <p className='text-xs text-muted-foreground' role='status'>
              Loading products…
            </p>
          )}
          {status === 'error' && (
            <p className='text-xs text-destructive' role='alert'>
              Could not load products. Check your connection and try again.
            </p>
          )}
          {status === 'ready' && results.length === 0 && (
            <p className='text-xs text-muted-foreground'>
              {search.trim()
                ? `No products match "${search.trim()}".`
                : 'No products yet.'}
            </p>
          )}
          {results.length > 0 && (
            <ul className='max-h-48 overflow-y-auto rounded-[4px] border'>
              {results.map((product) => (
                <li key={product.id}>
                  <button
                    type='button'
                    className='flex w-full items-center justify-between gap-2 px-2.5 py-2 text-left text-sm hover:bg-muted disabled:opacity-50'
                    disabled={picked.some((p) => p.id === product.id)}
                    onClick={() => add(product)}
                  >
                    <span className='min-w-0 truncate'>{product.name}</span>
                    <span className='shrink-0 text-xs text-muted-foreground'>
                      {money(Number(product.salePrice ?? product.effectivePrice ?? product.basePrice ?? product.price ?? 0))}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {picked.length > 0 && (
            <div className='flex flex-wrap gap-1.5'>
              {picked.map((product) => (
                <span
                  key={product.id}
                  className='inline-flex items-center gap-1 rounded-full bg-muted px-2 py-1 text-xs font-medium'
                >
                  <span className='max-w-40 truncate'>{product.name}</span>
                  <button
                    type='button'
                    aria-label={`Remove ${product.name}`}
                    onClick={() => setPicked((c) => c.filter((p) => p.id !== product.id))}
                  >
                    <X className='size-3' aria-hidden />
                  </button>
                </span>
              ))}
            </div>
          )}
          <Button disabled={!picked.length} onClick={send}>
            Send catalog ({picked.length})
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
