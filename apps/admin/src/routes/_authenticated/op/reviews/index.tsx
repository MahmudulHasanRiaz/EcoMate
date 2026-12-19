import { createFileRoute } from '@tanstack/react-router'
import { Reviews } from '@/features/reviews'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/reviews/')({
  beforeLoad: () => requireFeature('storefront_reviews'), component: Reviews })
