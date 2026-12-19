import { createFileRoute } from '@tanstack/react-router'
import { ChannelsOverview } from '@/features/channels'

export const Route = createFileRoute('/_authenticated/op/channels/')({
  // Built-in channel: no admin_stores gate (external-website lock
  // must not hide Sales Channels overview / Phone Call).
  component: ChannelsOverview,
})

