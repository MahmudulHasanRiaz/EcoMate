import { createFileRoute } from '@tanstack/react-router'
import { InboxPerformance } from '@/features/inbox/performance'

export const Route = createFileRoute('/_authenticated/inbox/performance')({
  component: InboxPerformance,
})
