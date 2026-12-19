import { createFileRoute } from '@tanstack/react-router'
import { SpendSnapshots } from '@/features/marketing/spend-snapshots'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/marketing/spend-snapshots/')({
  beforeLoad: () => requireFeature('marketing_attribution'), component: SpendSnapshots })