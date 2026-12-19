import { createFileRoute } from '@tanstack/react-router'
import { Combos } from '@/features/combos'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/combos/')({
  beforeLoad: () => requireFeature('admin_combos'), component: Combos })
