import { createFileRoute } from '@tanstack/react-router'
import { HelpCenterPage } from '@/features/help-center'

export const Route = createFileRoute('/_authenticated/mon/help-center/')({
  component: HelpCenterPage,
})
