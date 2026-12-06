import { createFileRoute } from '@tanstack/react-router'
import { InboxWorkspace } from '@/features/inbox'

export const Route = createFileRoute('/_authenticated/inbox/')({
  component: InboxWorkspace,
})
