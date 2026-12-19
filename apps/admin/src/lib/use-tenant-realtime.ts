import { useEffect, useRef } from 'react'
import { useQueryClient, type QueryKey } from '@tanstack/react-query'
import { io, type Socket } from 'socket.io-client'
import { apiClient } from '@/lib/api-client'

/**
 * Tenant realtime (ADR-010, packet 3 — admin slice).
 *
 * ONE authenticated Socket.IO connection for the whole tenant admin,
 * mirroring the proven Unified Inbox pattern (features/inbox/api.ts):
 * namespace `/tenant` beside `/inbox`, same `/api/socket.io` path,
 * websocket-only transport, a fresh short-lived ticket minted over the
 * guarded HTTP API on every connect/reconnect via the auth callback —
 * no long-lived credential in a URL.
 *
 * The server pushes INVALIDATION only; REST stays authoritative. On a
 * topic event we invalidate the TanStack Query keys below and the
 * existing queries refetch. If the socket is down, nothing breaks:
 * every surface keeps a slow safety poll (SAFETY_POLL_MS) and a
 * reconnect invalidates everything once to heal missed events.
 *
 * Wire contract expected from the backend gateway (packet 1):
 * - POST /realtime/ticket -> { ticket } (same guard chain and
 *   60s signed-ticket shape as POST /inbox/realtime-ticket).
 * - Client emits `topic:subscribe` { topics } on connect; the server
 *   joins the tenant room's topics the user may use (feature-gated at
 *   join). A server that auto-joins the tenant room may ignore it.
 * - Server emits `tenant.invalidate` { topic } and/or `<topic>.updated`
 *   per topic. Both shapes are accepted; payload beyond `topic` is
 *   ignored on purpose (never a second data API).
 */

export const SAFETY_POLL_MS = 300_000

export const TENANT_TOPICS = [
  'orders',
  'packing',
  'payments',
  'dispatch',
  'inventory',
  'dashboard',
  'entitlements',
] as const

export type TenantTopic = (typeof TENANT_TOPICS)[number]

const DASHBOARD_KEYS: QueryKey[] = [
  ['dashboard-activity'],
  ['dashboard-low-stock'],
  ['dashboard-pending-orders'],
  ['dashboard-recent-orders-list'],
  ['dashboard-pending-payments-alerts'],
  ['dashboard-pending-refunds-alerts'],
  ['dashboard-stats-kpi'],
  ['operational-kpis'],
  // Expenses publish on the dashboard topic (no topic of their own):
  // the expenses list/summary and the expense analytics aggregates
  // move with every expense create/update/delete.
  ['expenses'],
  ['expenses-summary'],
  ['expense-categories'],
  ['business-analytics-overview'],
  ['business-analytics-expenses-summary'],
  ['business-analytics-expenses-trend'],
  ['business-analytics-expenses-categories'],
  ['business-analytics-expenses-list'],
]

/** Prefix keys: invalidateQueries matches by prefix by default. */
export const TOPIC_QUERY_KEYS: Record<TenantTopic, QueryKey[]> = {
  dashboard: DASHBOARD_KEYS,
  // A new/changed order moves the dashboard and the packing queue —
  // and the orders surfaces themselves: the list key is
  // ['orders', page, ...] (features/orders/index.tsx, no poll of its
  // own) and the detail key is ['order', id]
  // (features/orders/order-detail-page.tsx); prefix matching covers
  // both. There are no products/customers topics on the server
  // (backend TENANT_TOPICS), so nothing to add for those here.
  orders: [
    ...DASHBOARD_KEYS,
    ['orders'],
    ['order'],
    ['packing', 'queue'],
    ['packing', 'stats'],
    // Business analytics move with orders (sales/customers/products/
    // marketing attribution); invalidate instead of 60s polling.
    ['business-analytics-products'],
    ['business-analytics-products-uncosted'],
    ['business-analytics-sales-summary'],
    ['business-analytics-sales-settlement'],
    ['business-analytics-customers-summary'],
    ['business-analytics-customers-cohorts'],
    ['business-analytics-customers-list'],
    ['business-analytics-marketing-summary'],
    ['business-analytics-marketing-campaigns'],
    ['business-analytics-marketing-undated'],
  ],
  packing: [['packing']],
  payments: [
    ['orders-payment-verifying'],
    ['payments-pending-count'],
    ['payments-all'],
    ['dashboard-pending-payments-alerts'],
    ['dashboard-pending-refunds-alerts'],
  ],
  dispatch: [['dispatches'], ['dispatch-metrics'], ['dispatches-flagged']],
  // Stock writes anywhere (order deduct, POS, purchases, returns,
  // inventory adjustments) publish here; refresh the inventory
  // surfaces themselves, not only the dashboard low-stock widget.
  // First key elements are enumerated because prefix matching does
  // not span the hyphenated variants.
  inventory: [
    ['dashboard-low-stock'],
    ['inventory'],
    ['inventory-stock-overview'],
    ['inventory-physical-list'],
    ['inventory-history-logs'],
    ['inventory-adjustment-logs'],
    ['inventory-valuation-physical'],
    ['inventory-valuation-managed'],
    ['inventory-reports'],
    ['inventory-stock-detail'],
    ['inventory-physical-detail'],
    ['inventory-reservations-detail'],
    ['inventory-ledger'],
    ['inventory-physical'],
    ['inventory-reservations'],
    ['inventory-transfers'],
    ['inventory-transfer-requests'],
    ['inventory-logs'],
    ['business-analytics-inventory-value'],
    ['business-analytics-inventory-movement'],
    ['business-analytics-inventory-stockouts'],
    ['business-analytics-inventory-ledger'],
  ],
  entitlements: [['entitlements', 'me']],
}

export function tenantSocketTarget(): { url: string; path: string } {
  const base = String(import.meta.env.VITE_API_URL || '/api').replace(/\/+$/, '')
  if (/^https?:\/\//.test(base)) {
    const parsed = new URL(base)
    return { url: `${parsed.origin}/tenant`, path: `${parsed.pathname}/socket.io` }
  }
  return { url: '/tenant', path: `${base}/socket.io` }
}

let tenantSocket: Socket | null = null
let tenantSocketUsers = 0

function getTenantSocket(): Socket {
  if (tenantSocket) return tenantSocket
  const { url, path } = tenantSocketTarget()
  tenantSocket = io(url, {
    path,
    transports: ['websocket'],
    withCredentials: true,
    reconnectionDelay: 500,
    reconnectionDelayMax: 5000,
    randomizationFactor: 0.5,
    timeout: 10000,
    auth: (callback) => {
      apiClient
        .post('/realtime/ticket')
        .then((res) => {
          const ticket =
            res.data && typeof res.data === 'object'
              ? (res.data as { ticket?: unknown }).ticket
              : undefined
          callback({ ticket: typeof ticket === 'string' ? ticket : '' })
        })
        // Gateway not deployed yet / transient failure: connect attempt
        // fails, socket.io backs off, safety polls keep surfaces fresh.
        .catch(() => callback({ ticket: '' }))
    },
  })
  return tenantSocket
}

function releaseTenantSocket() {
  tenantSocketUsers = Math.max(0, tenantSocketUsers - 1)
  if (tenantSocketUsers === 0 && tenantSocket) {
    tenantSocket.disconnect()
    tenantSocket = null
  }
}

function asTopic(value: unknown): TenantTopic | null {
  return typeof value === 'string' &&
    (TENANT_TOPICS as readonly string[]).includes(value)
    ? (value as TenantTopic)
    : null
}

/**
 * Mount ONCE in the authenticated layout. `onEntitlements` lets the
 * layout re-read /entitlements/me into its store (payment-pending gate
 * lifts on push, not on the old 30s poll).
 */
export function useTenantRealtime(opts: {
  enabled: boolean
  onEntitlements?: () => void
}) {
  const queryClient = useQueryClient()
  const onEntitlementsRef = useRef(opts.onEntitlements)
  onEntitlementsRef.current = opts.onEntitlements
  const { enabled } = opts

  useEffect(() => {
    if (!enabled) return
    const socket = getTenantSocket()
    tenantSocketUsers += 1

    // Coalesce bursts (e.g. bulk dispatch) into one invalidation pass.
    const pending = new Set<TenantTopic>()
    let timer: ReturnType<typeof setTimeout> | null = null
    const flush = () => {
      timer = null
      const topics = [...pending]
      pending.clear()
      for (const topic of topics) {
        for (const queryKey of TOPIC_QUERY_KEYS[topic]) {
          void queryClient.invalidateQueries({ queryKey })
        }
        if (topic === 'entitlements') onEntitlementsRef.current?.()
      }
    }
    const schedule = (topic: TenantTopic) => {
      pending.add(topic)
      if (!timer) timer = setTimeout(flush, 250)
    }

    const onInvalidate = (raw: unknown) => {
      const topic =
        raw && typeof raw === 'object'
          ? asTopic((raw as { topic?: unknown }).topic)
          : null
      if (topic) schedule(topic)
    }
    const topicHandlers = TENANT_TOPICS.map((topic) => {
      const handler = () => schedule(topic)
      socket.on(`${topic}.updated`, handler)
      return { topic, handler }
    })
    socket.on('tenant.invalidate', onInvalidate)

    let firstConnect = true
    const onConnect = () => {
      // Heal anything missed while disconnected. The first connect
      // needs no heal — queries just fetched on mount.
      if (!firstConnect) {
        for (const topic of TENANT_TOPICS) schedule(topic)
      }
      firstConnect = false
    }
    socket.on('connect', onConnect)
    if (socket.connected) onConnect()

    return () => {
      if (timer) clearTimeout(timer)
      socket.off('connect', onConnect)
      socket.off('tenant.invalidate', onInvalidate)
      for (const { topic, handler } of topicHandlers) {
        socket.off(`${topic}.updated`, handler)
      }
      releaseTenantSocket()
    }
  }, [enabled, queryClient])
}
