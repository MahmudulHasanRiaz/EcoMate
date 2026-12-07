import { useEffect, useState } from 'react'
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
import { apiClient } from '@/lib/api-client'

interface ProductOption {
  id: string
  name: string
  salePrice?: number | string
  basePrice?: number | string
  price?: number | string
  effectivePrice?: number | string
}

function money(value: number): string {
  return `৳${Number(value || 0).toLocaleString()}`
}

/**
 * Pick products and send them as one catalog message in the chat.
 * Compact: search, tap to add, tap a chip to remove, send.
 */
export function CatalogPickerDialog({
  onSend,
}: {
  onSend: (productIds: string[]) => void
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [results, setResults] = useState<ProductOption[]>([])
  const [picked, setPicked] = useState<ProductOption[]>([])

  useEffect(() => {
    if (!open) return
    setSearch('')
    setResults([])
  }, [open ])

  useEffect(() => {
    if (!search.trim()) {
      setResults([])
      return
    }
    const timer = setTimeout(() => {
      apiClient
        .get('/products', { params: { search: search.trim(), perPage: 10 } })
        .then((r) => {
          const data = (r.data as { data?: ProductOption[] })?.data ?? r.data
          setResults(Array.isArray(data) ? data : [])
        })
        .catch(() => setResults([]))
    }, 300)
    return () => clearTimeout(timer)
  }, [search])

  const add = (product: ProductOption) => {
    if (picked.some((p) => p.id === product.id) || picked.length >= 20) return
    setPicked((current) => [...current, product])
    setSearch('')
    setResults([])
  }

  const send = () => {
    if (!picked.length) return
    onSend(picked.map((p) => p.id))
    setPicked([])
    setOpen(false)
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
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
          {results.length > 0 && (
            <ul className='max-h-48 overflow-y-auto rounded-md border'>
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
