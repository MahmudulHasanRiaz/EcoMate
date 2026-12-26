import { useState, useEffect } from 'react'
import { Save } from 'lucide-react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { useBlockSettings, useUpdateBlockSettings } from './hooks'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ThemeSwitch } from '@/components/theme-switch'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { toast } from 'sonner'

export function BlockSettingsPage() {
  const { data: settings, isLoading } = useBlockSettings()
  const updateMut = useUpdateBlockSettings()
  const [form, setForm] = useState<any>(null)
  const [initialForm, setInitialForm] = useState<string | null>(null)
  useEffect(() => {
    if (form && initialForm === null) setInitialForm(JSON.stringify(form))
  }, [form, initialForm])

  useEffect(() => {
    if (settings && !form) {
      const copy = JSON.parse(JSON.stringify(settings))
      copy.wordpressCompanion = copy.wordpressCompanion || {
        orderRestriction: { enabled: false, mode: 'global', maxOrders: 1, timeWindowMinutes: 1440, message: '', supportPhone: '' },
        incompleteCapture: { enabled: true },
        phoneValidation: { enabled: true },
        codCeiling: { enabled: false, maxAmount: 0 },
      }
      setForm(copy)
    }
  }, [settings])

  if (isLoading || !form) {
    return (
      <>
        <Header fixed>
          <div className='me-auto' />
          <ThemeSwitch /><ProfileDropdown />
        </Header>
        <Main><div className='flex justify-center py-12'><EcoMateLoader size='lg' /></div></Main>
      </>
    )
  }

  const updateNested = (path: string, value: any) => {
    const copy = JSON.parse(JSON.stringify(form))
    const keys = path.split('.')
    let obj = copy
    for (let i = 0; i < keys.length - 1; i++) obj = obj[keys[i]]
    obj[keys[keys.length - 1]] = value
    setForm(copy)
  }

  const isDirty = initialForm !== null && JSON.stringify(form) !== initialForm
  const numericError = (() => {
    const checks: [string, unknown][] = [
      ['Phone max orders', form.phoneOrderRestriction?.maxOrders],
      ['Phone time window', form.phoneOrderRestriction?.timeWindowMinutes],
      ['IP max orders', form.ipOrderRestriction?.maxOrders],
      ['IP time window', form.ipOrderRestriction?.timeWindowMinutes],
      ['Failed login threshold', form.autoBlock?.failedLoginThreshold],
    ]
    const bad = checks.find(([, v]) => typeof v !== 'number' || !Number.isFinite(v) || v < 1)
    return bad ? `${bad[0]} must be at least 1.` : null
  })()

  const handleSave = () => {
    if (!isDirty || numericError) return
    updateMut.mutate(form, {
      onSuccess: () => {
        setInitialForm(JSON.stringify(form))
        toast.success('Settings saved')
      },
      onError: () => toast.error('Failed to save settings'),
    })
  }

  const msgKeys = Object.keys(form.blockMessages || {})

  return (
    <>
      <Header fixed>
        <div className='me-auto'><h1 className='text-lg font-semibold'>Blocking Settings</h1></div>
        <Button size='sm' onClick={handleSave} disabled={updateMut.isPending || !isDirty || !!numericError}>
          {updateMut.isPending ? <EcoMateLoader size='sm' className='mr-1 text-white dark:text-white' /> : <Save className='h-4 w-4 mr-1' />}
          Save
        </Button>
        <ThemeSwitch /><ProfileDropdown />
      </Header>

      <Main className='flex flex-1 flex-col gap-4 sm:gap-6'>
        {numericError && (
          <p className='text-sm text-destructive' role='alert'>{numericError}</p>
        )}
        <Card>
          <CardHeader><CardTitle className='text-sm font-medium'>Phone Order Restriction</CardTitle></CardHeader>
          <CardContent className='grid grid-cols-3 gap-4'>
            <div>
              <Label>Max Orders</Label>
              <Input type='number' value={form.phoneOrderRestriction.maxOrders} onChange={(e) => updateNested('phoneOrderRestriction.maxOrders', parseInt(e.target.value) || 0)} />
            </div>
            <div>
              <Label>Time Window (minutes)</Label>
              <Input type='number' value={form.phoneOrderRestriction.timeWindowMinutes} onChange={(e) => updateNested('phoneOrderRestriction.timeWindowMinutes', parseInt(e.target.value) || 0)} />
            </div>
            <div>
              <Label>Block Duration (minutes)</Label>
              <Input type='number' value={form.phoneOrderRestriction.blockDurationMinutes} onChange={(e) => updateNested('phoneOrderRestriction.blockDurationMinutes', parseInt(e.target.value) || 0)} />
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle className='text-sm font-medium'>IP Order Restriction</CardTitle></CardHeader>
          <CardContent className='grid grid-cols-3 gap-4'>
            <div>
              <Label>Max Orders</Label>
              <Input type='number' value={form.ipOrderRestriction.maxOrders} onChange={(e) => updateNested('ipOrderRestriction.maxOrders', parseInt(e.target.value) || 0)} />
            </div>
            <div>
              <Label>Time Window (minutes)</Label>
              <Input type='number' value={form.ipOrderRestriction.timeWindowMinutes} onChange={(e) => updateNested('ipOrderRestriction.timeWindowMinutes', parseInt(e.target.value) || 0)} />
            </div>
            <div>
              <Label>Block Duration (minutes)</Label>
              <Input type='number' value={form.ipOrderRestriction.blockDurationMinutes} onChange={(e) => updateNested('ipOrderRestriction.blockDurationMinutes', parseInt(e.target.value) || 0)} />
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle className='text-sm font-medium'>Auto-Block Configuration</CardTitle></CardHeader>
          <CardContent className='grid grid-cols-2 gap-4'>
            <div>
              <Label>Failed Login Threshold</Label>
              <Input type='number' value={form.autoBlock.failedLoginThreshold} onChange={(e) => updateNested('autoBlock.failedLoginThreshold', parseInt(e.target.value) || 0)} />
            </div>
            <div>
              <Label>Failed Login Window (minutes)</Label>
              <Input type='number' value={form.autoBlock.failedLoginWindowMinutes} onChange={(e) => updateNested('autoBlock.failedLoginWindowMinutes', parseInt(e.target.value) || 0)} />
            </div>
            <div className='flex items-center gap-3'>
              <Switch checked={form.autoBlock.autoFullBlockIp} onCheckedChange={(v) => updateNested('autoBlock.autoFullBlockIp', v)} />
              <Label>Auto Full-Block IP on failed login</Label>
            </div>
            <div className='flex items-center gap-3'>
              <Switch checked={form.autoBlock.autoOrderBlockIp} onCheckedChange={(v) => updateNested('autoBlock.autoOrderBlockIp', v)} />
              <Label>Auto Order-Block IP on order frequency</Label>
            </div>
            <div className='flex items-center gap-3'>
              <Switch checked={form.autoBlock.autoOrderBlockPhone} onCheckedChange={(v) => updateNested('autoBlock.autoOrderBlockPhone', v)} />
              <Label>Auto Order-Block Phone on order frequency</Label>
            </div>
          </CardContent>
        </Card>


        <Card>
          <CardHeader><CardTitle className='text-sm font-medium'>WordPress Companion Plugin</CardTitle></CardHeader>
          <CardContent className='grid grid-cols-2 gap-4'>
            <div className='flex items-center gap-3'>
              <Switch checked={form.wordpressCompanion.orderRestriction.enabled} onCheckedChange={(v) => updateNested('wordpressCompanion.orderRestriction.enabled', v)} />
              <Label>Order restriction on connected WordPress site</Label>
            </div>
            <div>
              <Label>Restriction mode</Label>
              <select
                className='flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm'
                value={form.wordpressCompanion.orderRestriction.mode}
                onChange={(e) => updateNested('wordpressCompanion.orderRestriction.mode', e.target.value)}
              >
                <option value='global'>Global — judged against all EcoMate orders</option>
                <option value='site_only'>Site-only — judged against that WordPress site's orders</option>
              </select>
            </div>
            <div>
              <Label>Max Orders in Window</Label>
              <Input type='number' value={form.wordpressCompanion.orderRestriction.maxOrders} onChange={(e) => updateNested('wordpressCompanion.orderRestriction.maxOrders', parseInt(e.target.value) || 1)} />
            </div>
            <div>
              <Label>Time Window (minutes)</Label>
              <Input type='number' value={form.wordpressCompanion.orderRestriction.timeWindowMinutes} onChange={(e) => updateNested('wordpressCompanion.orderRestriction.timeWindowMinutes', parseInt(e.target.value) || 60)} />
            </div>
            <div>
              <Label>Restriction Message (blank = default)</Label>
              <Input value={form.wordpressCompanion.orderRestriction.message} onChange={(e) => updateNested('wordpressCompanion.orderRestriction.message', e.target.value)} />
            </div>
            <div>
              <Label>Support Phone (shown with message)</Label>
              <Input value={form.wordpressCompanion.orderRestriction.supportPhone} onChange={(e) => updateNested('wordpressCompanion.orderRestriction.supportPhone', e.target.value)} />
            </div>
            <div className='flex items-center gap-3'>
              <Switch checked={form.wordpressCompanion.incompleteCapture.enabled} onCheckedChange={(v) => updateNested('wordpressCompanion.incompleteCapture.enabled', v)} />
              <Label>Capture incomplete WordPress checkouts</Label>
            </div>
            <div className='flex items-center gap-3'>
              <Switch checked={form.wordpressCompanion.phoneValidation.enabled} onCheckedChange={(v) => updateNested('wordpressCompanion.phoneValidation.enabled', v)} />
              <Label>BD phone validation at WordPress checkout</Label>
            </div>
            <div className='flex items-center gap-3'>
              <Switch checked={form.wordpressCompanion.codCeiling.enabled} onCheckedChange={(v) => updateNested('wordpressCompanion.codCeiling.enabled', v)} />
              <Label>COD ceiling on WordPress site</Label>
            </div>
            <div>
              <Label>COD Maximum Amount</Label>
              <Input type='number' value={form.wordpressCompanion.codCeiling.maxAmount} onChange={(e) => updateNested('wordpressCompanion.codCeiling.maxAmount', parseFloat(e.target.value) || 0)} />
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle className='text-sm font-medium'>Block Messages</CardTitle></CardHeader>
          <CardContent className='space-y-6'>
            {msgKeys.map((key) => (
              <div key={key} className='space-y-3 rounded-md border p-4'>
                <h4 className='text-sm font-semibold capitalize'>{key.replace(/([A-Z])/g, ' $1').trim()}</h4>
                <div className='grid grid-cols-2 gap-3'>
                  <div>
                    <Label>Title</Label>
                    <Input value={form.blockMessages[key].title} onChange={(e) => updateNested(`blockMessages.${key}.title`, e.target.value)} />
                  </div>
                  <div>
                    <Label>Message</Label>
                    <Input value={form.blockMessages[key].message} onChange={(e) => updateNested(`blockMessages.${key}.message`, e.target.value)} />
                  </div>
                  <div>
                    <Label>CTA Label</Label>
                    <Input value={form.blockMessages[key].ctaLabel} onChange={(e) => updateNested(`blockMessages.${key}.ctaLabel`, e.target.value)} />
                  </div>
                  <div>
                    <Label>CTA Action</Label>
                    <Input value={form.blockMessages[key].ctaAction} onChange={(e) => updateNested(`blockMessages.${key}.ctaAction`, e.target.value)} />
                  </div>
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      </Main>
    </>
  )
}
