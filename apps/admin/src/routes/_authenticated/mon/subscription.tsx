import { createFileRoute, redirect } from '@tanstack/react-router'
import {
  SubscriptionSettings,
  isSubscriptionTab,
  type SubscriptionTab,
} from '@/features/settings/subscription'
import { canViewSubscription } from '@/features/settings/subscription/lib'
import { useAuthStore } from '@/stores/auth-store'

// C6: Subscription hub lives at /mon/subscription (moved out of Settings).
// Billing & Plan is admin/preset-gated: hiding the sidebar item is not
// access control, so a typed URL without view_billing/manage_billing
// bounces home. The effective permission list already encodes role
// defaults (admin/superadmin hold both keys) and preset supremacy (a
// preset without them strips an admin too); the billing/subscription
// APIs enforce the same keys server-side.
export const Route = createFileRoute('/_authenticated/mon/subscription')({
  beforeLoad: () => {
    const user = useAuthStore.getState().auth.user
    if (!canViewSubscription(user?.permissions)) {
      throw redirect({ to: '/' })
    }
  },
  component: SubscriptionRoute,
  validateSearch: (search: Record<string, unknown>): { tab?: SubscriptionTab } => ({
    tab: isSubscriptionTab(search.tab) ? search.tab : undefined,
  }),
})

function SubscriptionRoute() {
  const { tab } = Route.useSearch()
  return <SubscriptionSettings initialTab={tab} />
}
