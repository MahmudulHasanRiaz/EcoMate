import { createFileRoute } from '@tanstack/react-router'
import { Tasks } from '@/features/tasks'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/tasks/')({
  beforeLoad: () => requireFeature('admin_tasks'), component: Tasks })
