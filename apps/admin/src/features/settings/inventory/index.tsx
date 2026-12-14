import { useState } from 'react'
import { PageInfo } from '@/components/page-info'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { systemSettingsApi } from '@/features/settings/storage-api'
import { useEntitlementsStore } from '@/stores/entitlements-store'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { AlertTriangle, Info } from 'lucide-react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { toast } from 'sonner'

export function InventorySettings() {
  const queryClient = useQueryClient()
  const hasInventory = useEntitlementsStore(s => s.hasFeature('admin_inventory'))

  const { data: settingsData, isLoading } = useQuery({
    queryKey: ['system-settings'],
    queryFn: () => systemSettingsApi.getAll().then(r => r.data),
    staleTime: 30_000,
  })

  const inventoryEnabled = settingsData?.inventory_enabled === 'true'
  const [pending, setPending] = useState(false)

  const handleToggle = async (checked: boolean) => {
    setPending(true)
    try {
      await systemSettingsApi.set('inventory_enabled', String(checked))
      queryClient.invalidateQueries({ queryKey: ['system-settings'] })
      toast.success(checked ? 'Inventory management enabled' : 'Inventory management disabled')
    } catch {
      toast.error('Failed to update setting')
    } finally {
      setPending(false)
    }
  }

  return (
    <div className='space-y-6'>
      <div>
        <h2 className='flex items-center gap-2 text-lg font-semibold'>Inventory Management<PageInfo text='Control inventory tracking, physical stock adjustments, and stock valuation.' /></h2>
      </div>

      {!hasInventory && (
        <Card className='border-warning-border bg-warning-soft'>
          <CardContent className='p-4 flex items-start gap-3'>
            <AlertTriangle className='h-5 w-5 text-warning shrink-0 mt-0.5' />
            <div>
              <p className='text-sm font-medium text-warning-ink'>Inventory management requires a plan upgrade</p>
              <p className='text-xs text-warning-ink mt-1'>
                Your current plan does not include the <code>admin_inventory</code> feature.
                Upgrade your plan to enable inventory management.
              </p>
            </div>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader className='pb-3'>
          <CardTitle className='text-base'>Global Inventory Tracking</CardTitle>
          <CardDescription>
            Enable or disable physical inventory management, stock adjustments, and warehouse tracking across your store.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className='flex items-center justify-between'>
            <div className='space-y-0.5'>
              <Label htmlFor='inventory-toggle' className='text-sm font-medium'>
                Inventory Management
              </Label>
              <p className='text-xs text-muted-foreground'>
                {hasInventory
                  ? inventoryEnabled
                    ? 'Physical inventory, stock adjustments, and warehouse tracking are active.'
                    : 'All inventory features are currently disabled.'
                  : 'Upgrade plan to access inventory features.'}
              </p>
            </div>
            <Switch
              id='inventory-toggle'
              checked={inventoryEnabled}
              onCheckedChange={handleToggle}
              disabled={pending || !hasInventory}
            />
          </div>
          {pending && <EcoMateLoader size='sm' className='mt-2' />}
        </CardContent>
      </Card>

      {inventoryEnabled && hasInventory && (
        <div className='bg-muted/30 rounded-lg p-4 text-sm space-y-2'>
          <div className='flex items-start gap-2'>
            <Info className='h-4 w-4 text-blue-500 shrink-0 mt-0.5' />
            <p className='text-muted-foreground'>
              When enabled, you can use <strong>Physical Stock Adjustment</strong> and <strong>Managed Stock
              Adjustment</strong> tools. Product availability mode <code>INVENTORY_CONTROLLED</code> will
              be available in the product form.
            </p>
          </div>
        </div>
      )}
    </div>
  )
}
