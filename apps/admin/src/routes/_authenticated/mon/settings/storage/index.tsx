import { createFileRoute } from '@tanstack/react-router'
import { requireFeature } from '@/lib/require-feature'
import { StorageSettings } from '@/features/settings/storage'
export const Route = createFileRoute('/_authenticated/mon/settings/storage/')({ beforeLoad: () => requireFeature('s3_storage'),
  component: StorageSettings })
