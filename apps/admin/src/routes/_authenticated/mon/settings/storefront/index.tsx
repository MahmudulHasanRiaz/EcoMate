import { createFileRoute, redirect } from '@tanstack/react-router'

// Moved to Sales Channels -> EcoMate Website (Phase 3 settings
// reorganize). Old URL keeps working and lands on the website list
// / settings section.
export const Route = createFileRoute('/_authenticated/mon/settings/storefront/')({
  beforeLoad: () => {
    throw redirect({ to: '/op/channels/website', search: { section: 'branding' } })
  },
})
