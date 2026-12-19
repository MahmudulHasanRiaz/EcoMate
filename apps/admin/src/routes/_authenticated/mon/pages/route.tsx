import { createFileRoute } from '@tanstack/react-router'
import { AdminSectionLayout } from '@/components/layout/admin-section-layout'
import { requireFeature } from '@/lib/require-feature'

/**
 * Layout for CMS Pages. The feature screen renders content only (and no
 * page padding of its own); this layout guarantees the admin shell —
 * sticky top bar with the mobile menu trigger — plus Main's padding,
 * so the screen never opens as a bare canvas with no way back.
 */
export const Route = createFileRoute('/_authenticated/mon/pages')({
  beforeLoad: () => requireFeature('admin_cms'),
  component: () => <AdminSectionLayout />,
})
