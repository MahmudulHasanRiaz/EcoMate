import { z } from 'zod'
import { createFileRoute } from '@tanstack/react-router'
import { ChannelsStores } from '@/features/channels'
import { requireAnyFeature } from '@/lib/require-feature'

const searchSchema = z.object({
  /** EcoMate Website id: opens that website's settings. */
  website: z.string().optional(),
  section: z.string().optional(),
  view: z.string().optional(),
})

export const Route = createFileRoute('/_authenticated/op/channels/website/')({
  // EcoMate Website channel exists when the tenant has the internal
  // website OR external-store integration; hidden only when neither.
  beforeLoad: () => requireAnyFeature(['storefront', 'admin_stores']),
  validateSearch: searchSchema,
  component: ChannelsStores,
})
