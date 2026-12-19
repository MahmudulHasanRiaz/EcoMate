import { createFileRoute } from '@tanstack/react-router'
import { PhonePage } from '@/features/channels'
export const Route = createFileRoute('/_authenticated/op/channels/phone/')({
  component: PhonePage,
})

