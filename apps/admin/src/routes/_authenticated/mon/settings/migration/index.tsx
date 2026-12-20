import { createFileRoute } from '@tanstack/react-router'
import { MigrationSettings } from '@/features/settings/migration/migration-settings'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute(
  '/_authenticated/mon/settings/migration/',
)({
  // Default locked in every plan; per-subscription unlock only.
  // Super Admin is enforced again on every API route.
  beforeLoad: () => requireFeature('store_migration'),
  component: MigrationSettings,
})
