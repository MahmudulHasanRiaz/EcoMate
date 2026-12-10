import { createFileRoute } from '@tanstack/react-router'
import { SmsSettingsPage } from '@/features/settings/sms'

export const Route = createFileRoute('/_authenticated/mon/settings/sms/')({
  component: SmsSettingsPage,
})
