import { z } from 'zod'
import { createFileRoute, redirect } from '@tanstack/react-router'

/**
 * `/login` is the URL people type, bookmark, and get sent from outside
 * the app, but the canonical sign-in route is `/sign-in` — without this
 * alias `/admin/login` fell through to the SPA 404, signed in or not
 * (Boss, 2026-12-16). Same pattern as the retired `/sign-in-2`: the
 * route file exists only so the redirect exists. Search params are
 * carried over untouched so a deep-link `?redirect=` (and the
 * expired/customer/registered/error banners) survive; the sign-in
 * page's own boot session check then sends an already-authenticated
 * operator to that target or the default panel, and shows the form to
 * everyone else.
 */
const searchSchema = z.object({
  redirect: z.string().optional(),
  expired: z.coerce.string().optional(),
  customer: z.coerce.string().optional(),
  registered: z.coerce.string().optional(),
  error: z.string().optional(),
})

export const Route = createFileRoute('/(auth)/login')({
  validateSearch: searchSchema,
  beforeLoad: ({ search }) => {
    throw redirect({ to: '/sign-in', search, replace: true })
  },
})
