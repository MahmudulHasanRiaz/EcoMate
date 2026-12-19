import { createFileRoute } from '@tanstack/react-router'
import { SmsSettingsPage } from '@/features/settings/sms'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/mon/settings/sms/')({
  beforeLoad: () => requireFeature('admin_settings'),
  component: SmsSettingsPage,
})
