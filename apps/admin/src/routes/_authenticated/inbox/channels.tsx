import { createFileRoute } from '@tanstack/react-router'
import { InboxChannels } from '@/features/inbox/channels'

export const Route = createFileRoute('/_authenticated/inbox/channels')({
  component: InboxChannels,
})
