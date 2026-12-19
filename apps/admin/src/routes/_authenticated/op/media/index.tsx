import { createFileRoute } from '@tanstack/react-router'
import { Media } from '@/features/media'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/media/')({
  beforeLoad: () => requireFeature('admin_media'), component: Media })
