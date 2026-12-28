import { useQuery } from '@tanstack/react-query'
import { apiClient } from '@/lib/api-client'
import { useEntitlementsStore } from '@/stores/entitlements-store'
import { Label } from '@/components/ui/label'
import { SelectDropdown } from '@/components/select-dropdown'
import { useAdminLanguage } from '@/lib/language'

export interface SteadfastSetMeta {
  id: string
  label: string
  isDefault: boolean
  hasApiKey: boolean
  hasSecret: boolean
  hasWebhook: boolean
}

export function useSteadfastSets() {
  // /couriers/credential-sets needs admin_courier. Gate here, in the hook,
  // so every caller (Orders bulk dispatch, courier settings) is safe:
  // tenants without the feature never fire the call and never see a 403
  // toast. hasFeature() is cache-hydrated and flips reactively when
  // entitlements land, so entitled tenants are not stuck disabled.
  const hasCourierFeature = useEntitlementsStore((s) => s.hasFeature('admin_courier'))
  return useQuery({
    queryKey: ['steadfast-credential-sets'],
    queryFn: async (): Promise<SteadfastSetMeta[]> => {
      const res = await apiClient.get('/couriers/credential-sets')
      const body = (res as any)?.data
      return (Array.isArray(body) ? body : body?.data ?? []) as SteadfastSetMeta[]
    },
    enabled: hasCourierFeature,
  })
}

// Task 8: order-level account picker. Renders NOTHING unless >1 set is
// configured (zero friction for single-business). Labels only — the list
// endpoint never sends keys, so they cannot leak into the DOM.
export function SteadfastSetPicker({
  value,
  onChange,
}: {
  value: string
  onChange: (id: string) => void
}) {
  const bn = useAdminLanguage().language === 'bn'
  const { data: sets = [], isLoading } = useSteadfastSets()

  if (isLoading || sets.length <= 1) return null

  return (
    <div className='space-y-1'>
      <Label>{bn ? 'Steadfast অ্যাকাউন্ট' : 'Steadfast Account'}</Label>
      <SelectDropdown
        defaultValue={value}
        onValueChange={onChange}
        placeholder={bn ? 'ডিফল্ট অ্যাকাউন্ট' : 'Default account'}
        items={sets.map((s) => ({
          label: `${s.label}${s.isDefault ? (bn ? ' (ডিফল্ট)' : ' (default)') : ''}`,
          value: s.id,
        }))}
      />
    </div>
  )
}
