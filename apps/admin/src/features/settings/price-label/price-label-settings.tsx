import { useState, useEffect } from 'react'
import { UnsavedChangesGuard } from '@/components/unsaved-changes-guard'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { systemSettingsApi } from '../storage-api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Separator } from '@/components/ui/separator'
import { Printer, Save } from 'lucide-react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { PageInfo } from '@/components/page-info'

const DEFAULT_WIDTH = 50
const DEFAULT_HEIGHT = 30
const MIN_WIDTH = 20
const MIN_HEIGHT = 15
const MAX_WIDTH = 100
const MAX_HEIGHT = 75

export function PriceLabelSettings() {
  const queryClient = useQueryClient()
  const { data: settings, isLoading, isError, refetch } = useQuery({
    queryKey: ['system-settings'],
    queryFn: () => systemSettingsApi.getAll().then(r => r.data),
  })

  const [parseError, setParseError] = useState(false)
  const [width, setWidth] = useState(DEFAULT_WIDTH)
  const [height, setHeight] = useState(DEFAULT_HEIGHT)

  useEffect(() => {
    if (settings?.price_label) {
      try {
        const parsed = JSON.parse(settings.price_label)
        if (parsed.width) setWidth(parsed.width)
        if (parsed.height) setHeight(parsed.height)
        setParseError(false)
      } catch (err) {
        // Corrupt saved value: defaults shown as real config would
        // overwrite it on save. Surface and block saving instead.
        if (import.meta.env.DEV) console.error('Failed to parse price_label settings', err)
        setParseError(true)
      }
    }
  }, [settings])

  const setMut = useMutation({
    mutationFn: ({ key, value }: { key: string; value: string }) => systemSettingsApi.set(key, value),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['system-settings'] }),
  })

  const handleSave = () => {
    const value = JSON.stringify({ width, height })
    setMut.mutateAsync({ key: 'price_label', value })
      .then(() => toast.success('Price label settings saved'))
      .catch(() => toast.error('Failed to save settings'))
  }

  const savedDims = (() => {
    try {
      const parsed = settings?.price_label ? JSON.parse(settings.price_label) : {}
      return { width: parsed.width || DEFAULT_WIDTH, height: parsed.height || DEFAULT_HEIGHT }
    } catch { return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT } }
  })()
  const isDirty = !!settings && !parseError && (width !== savedDims.width || height !== savedDims.height)

  if (isLoading) return <div className='flex items-center justify-center min-h-[400px]'><EcoMateLoader size='lg' /></div>

  if (isError || parseError) {
    return (
      <div className='flex flex-col items-center justify-center gap-3 min-h-[400px] text-center'>
        <p className='text-sm text-destructive'>Failed to load price label settings.</p>
        <Button variant='outline' size='sm' onClick={() => refetch()}>
          Retry
        </Button>
      </div>
    )
  }

  return (
    <div className='space-y-6 w-full pb-8'>
      <UnsavedChangesGuard isDirty={isDirty} />
      <div className='flex items-center gap-1.5'>
        <h2 className='text-2xl font-bold tracking-tight'>Price Label</h2>
      </div>
      <Separator className='my-6' />
      <Card>
        <CardHeader>
          <div className='flex items-center gap-2 mb-1'>
            <Printer className='h-5 w-5 text-primary' />
            <CardTitle>Sticker Dimensions</CardTitle>
          </div>
          <CardDescription>Set the width and height for price label stickers (thermal printer).</CardDescription>
        </CardHeader>
        <CardContent>
          <div className='grid gap-6 sm:grid-cols-2'>
            <div className='space-y-2'>
              <Label htmlFor='pl-width'>Width (mm)</Label>
              <Input
                id='pl-width'
                type='number'
                min={MIN_WIDTH}
                max={MAX_WIDTH}
                value={width}
                onChange={e => setWidth(Number(e.target.value))}
              />
              <p className='text-[11px] text-muted-foreground'>Min {MIN_WIDTH}mm, Max {MAX_WIDTH}mm</p>
            </div>
            <div className='space-y-2'>
              <Label htmlFor='pl-height'>Height (mm)</Label>
              <Input
                id='pl-height'
                type='number'
                min={MIN_HEIGHT}
                max={MAX_HEIGHT}
                value={height}
                onChange={e => setHeight(Number(e.target.value))}
              />
              <p className='text-[11px] text-muted-foreground'>Min {MIN_HEIGHT}mm, Max {MAX_HEIGHT}mm</p>
            </div>
          </div>
        </CardContent>
      </Card>
      <div className='flex items-center justify-between p-4 bg-muted/40 rounded-lg border border-dashed border-muted-foreground/20'>
        <div className='text-sm text-muted-foreground'>Default: {DEFAULT_WIDTH}mm x {DEFAULT_HEIGHT}mm</div>
        <Button onClick={handleSave} size='lg' className='px-8' disabled={setMut.isPending}>
          {setMut.isPending ? <EcoMateLoader size='sm' className='mr-2 text-white dark:text-white' /> : <Save className='h-4 w-4 mr-2' />}
          Save Changes
        </Button>
      </div>
    </div>
  )
}
