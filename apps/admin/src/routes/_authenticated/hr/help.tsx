import { createFileRoute } from '@tanstack/react-router'
import { HelpPage } from '@/features/hr-help'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/hr/help')({
  beforeLoad: () => requireFeature('admin_hr'),
  component: HelpPage,
})