import { createFileRoute } from '@tanstack/react-router'
import { LandingPages } from '@/features/landing-pages'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/op/landing-pages/')({
  beforeLoad: () => requireFeature('admin_landing_pages'),
  component: LandingPages,
})
