/**
 * SMS notifications (tenant admin) — pure types, response
 * normalisation and template helpers.
 *
 * Backend contract (apiClient base is `/api`, feature-gated server-side
 * by admin_notifications; the nav entry stays visible like other
 * settings pages):
 *   GET /order-sms/settings
 *     -> [{ eventType: 'order_confirmed'|'order_status', enabled,
 *           template, statuses: string[]|null, isDefaultTemplate }]
 *   PUT /order-sms/settings  (ONE event type per call)
 *     <- { eventType, enabled, template, statuses? }
 *   GET /order-sms/balance
 *     -> { balance, lowBalance, threshold, ... }  (SMS segments left,
 *        proxied from platform-api; counts only, never money)
 *   GET /order-sms/logs?page&perPage&status&eventType&search
 *     -> { data: [{ id, recipient, eventType, status, message,
 *                   segments, error, createdAt }], meta }
 *
 * Templates use {{variable}} placeholders; the allowed variables are
 * fixed by the backend (unknown ones are rejected on save).
 */

export interface SmsTemplateSetting {
  /** 'confirmation' or 'order_status'. */
  key: string
  label: string
  enabled: boolean
  template: string
  /** order_status only: order statuses that trigger the SMS. */
  statuses?: string[]
}

export interface SmsSettings {
  confirmation: SmsTemplateSetting
  statusUpdates: SmsTemplateSetting[]
  variables: string[]
}

export interface SmsBalance {
  /** Spendable SMS segments remaining; null when unknown. */
  balance: number | null
  lowBalance: boolean
  threshold: number | null
}

export interface SmsLog {
  id: string
  recipient: string
  eventType: string
  status: string
  message: string | null
  segments: number | null
  error: string | null
  createdAt: string | null
}

export interface SmsLogsPage {
  data: SmsLog[]
  total: number
  page: number
  perPage: number
  totalPages: number
}

/** Backend-allowed template variables (order-sms-template.ts). */
export const DEFAULT_VARIABLES = [
  'customer_name',
  'order_id',
  'status',
  'total',
  'store_name',
  'tracking_code',
]

/** Statuses the order_status template can fire for ('Confirmed' is owned
 *  by the confirmation template, so it is not offered here). */
export const ORDER_SMS_STATUSES = [
  'Pending',
  'Payment Pending',
  'Payment Verifying',
  'Recall',
  'No Response',
  'Hold',
  'Packed',
  'Packing Hold',
  'Shipping',
  'Delivered',
  'Partial',
  'Return Pending',
  'Returned',
  'Damaged',
  'Cancelled',
]

export const DEFAULT_STATUS_SMS_STATUSES = ['Shipping', 'Delivered', 'Cancelled']

const DEFAULT_CONFIRMATION_TEMPLATE =
  'Dear {{customer_name}}, your order {{order_id}} is confirmed. Total: BDT {{total}}. Thank you for shopping with {{store_name}}.'

const DEFAULT_STATUS_TEMPLATE =
  'Dear {{customer_name}}, your order {{order_id}} is now {{status}}. Total: BDT {{total}}. - {{store_name}}'

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** 'order_confirmation' / 'out-for-delivery' -> 'Order confirmation'. */
export function humanizeKey(key: string): string {
  const words = key.replace(/[_-]+/g, ' ').trim()
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : key
}

function toTemplate(
  raw: Record<string, unknown>,
  fallbackKey: string,
): SmsTemplateSetting {
  const key =
    str(raw.eventType) || str(raw.status) || str(raw.type) || str(raw.key) || fallbackKey
  const statuses = Array.isArray(raw.statuses)
    ? raw.statuses.filter((v): v is string => typeof v === 'string' && v.length > 0)
    : undefined
  return {
    key,
    label: str(raw.label) || str(raw.name) || humanizeKey(key),
    enabled: raw.enabled === true,
    template: str(raw.template) || str(raw.message) || str(raw.content),
    ...(statuses ? { statuses } : {}),
  }
}

export function normalizeSettings(raw: unknown): SmsSettings {
  const root =
    isRecord(raw) && (Array.isArray(raw.data) || isRecord(raw.data))
      ? raw.data
      : raw

  let confirmation: SmsTemplateSetting = {
    key: 'confirmation',
    label: 'Order confirmation',
    enabled: false,
    template: DEFAULT_CONFIRMATION_TEMPLATE,
  }
  let statusUpdate: SmsTemplateSetting = {
    key: 'order_status',
    label: 'Order status updates',
    enabled: false,
    template: DEFAULT_STATUS_TEMPLATE,
    statuses: [...DEFAULT_STATUS_SMS_STATUSES],
  }
  let variables: string[] = []

  const rows: unknown[] = Array.isArray(root)
    ? root
    : isRecord(root)
      ? [
          ...(isRecord(root.confirmation)
            ? [{ ...root.confirmation, eventType: 'order_confirmed' }]
            : []),
          ...(isRecord(root.statusUpdate)
            ? [{ ...root.statusUpdate, eventType: 'order_status' }]
            : []),
        ]
      : []
  if (isRecord(root) && Array.isArray(root.variables)) {
    variables = root.variables.filter(
      (v): v is string => typeof v === 'string' && v.length > 0,
    )
  }

  for (const item of rows) {
    if (!isRecord(item)) continue
    const t = toTemplate(item, '')
    if (t.key === 'order_confirmed' || t.key === 'confirmation' || t.key === 'order_confirmation') {
      confirmation = {
        ...t,
        key: 'confirmation',
        label: 'Order confirmation',
        template: t.template || DEFAULT_CONFIRMATION_TEMPLATE,
        statuses: undefined,
      }
    } else if (t.key === 'order_status') {
      statusUpdate = {
        ...t,
        label: 'Order status updates',
        template: t.template || DEFAULT_STATUS_TEMPLATE,
        statuses:
          t.statuses && t.statuses.length > 0
            ? t.statuses
            : [...DEFAULT_STATUS_SMS_STATUSES],
      }
    }
  }

  return {
    confirmation,
    statusUpdates: [statusUpdate],
    variables: variables.length > 0 ? variables : DEFAULT_VARIABLES,
  }
}

/** The two PUT bodies for /order-sms/settings (one per event type). */
export function settingsPayloads(settings: SmsSettings) {
  const status = settings.statusUpdates[0]
  return [
    {
      eventType: 'order_confirmed',
      enabled: settings.confirmation.enabled,
      template: settings.confirmation.template,
    },
    {
      eventType: 'order_status',
      enabled: status?.enabled ?? false,
      template: status?.template ?? DEFAULT_STATUS_TEMPLATE,
      statuses:
        status?.statuses && status.statuses.length > 0
          ? status.statuses
          : [...DEFAULT_STATUS_SMS_STATUSES],
    },
  ] as const
}

export function normalizeBalance(raw: unknown): SmsBalance {
  const root = isRecord(raw) && isRecord(raw.data) ? raw.data : raw
  if (!isRecord(root)) return { balance: null, lowBalance: false, threshold: null }
  const balance =
    num(root.balance) ?? num(root.smsBalance) ?? num(root.segments) ?? num(root.remaining)
  const threshold = num(root.threshold) ?? num(root.lowBalanceThreshold)
  return {
    balance,
    threshold,
    lowBalance:
      root.lowBalance === true ||
      (balance !== null && threshold !== null && balance <= threshold),
  }
}

export function normalizeLogs(raw: unknown, page: number, perPage: number): SmsLogsPage {
  const root = isRecord(raw) ? raw : {}
  const list = Array.isArray(raw) ? raw : Array.isArray(root.data) ? root.data : []
  const meta = isRecord(root.meta) ? root.meta : {}
  const data: SmsLog[] = list.filter(isRecord).map((item, i) => ({
    id: str(item.id) || `${page}-${i}`,
    recipient: str(item.recipient) || str(item.phone) || str(item.to),
    eventType: str(item.eventType) || str(item.type) || str(item.event) || 'sms',
    status: (str(item.status) || 'pending').toLowerCase(),
    message: str(item.message) || str(item.content) || null,
    segments: num(item.segments) ?? num(item.segmentCount),
    error: str(item.error) || str(item.errorMessage) || null,
    createdAt: str(item.createdAt) || str(item.sentAt) || null,
  }))
  const total = num(meta.total) ?? data.length
  return {
    data,
    total,
    page: num(meta.page) ?? page,
    perPage: num(meta.perPage) ?? perPage,
    totalPages: num(meta.totalPages) ?? Math.max(1, Math.ceil(total / perPage)),
  }
}

/**
 * SMS segment estimate. GSM-7 text fits 160 chars in one segment
 * (153 per segment when concatenated); anything outside GSM-7
 * (e.g. Bengali) is Unicode: 70 / 67. Variables are counted at
 * their literal placeholder length — the sent text varies per order.
 */
const GSM7 =
  /^[@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&'()*+,\-./0-9:;<=>?¡A-ZÄÖÑÜ§¿a-zäöñüà^{}\\[~\]|€]*$/

export function smsSegments(text: string): { chars: number; segments: number; unicode: boolean } {
  const chars = [...text].length
  if (chars === 0) return { chars: 0, segments: 0, unicode: false }
  const unicode = !GSM7.test(text)
  const single = unicode ? 70 : 160
  const multi = unicode ? 67 : 153
  return {
    chars,
    unicode,
    segments: chars <= single ? 1 : Math.ceil(chars / multi),
  }
}

/** Insert `{{variable}}` at the caret, returning the new value + caret. */
export function insertVariable(
  text: string,
  variable: string,
  start: number,
  end: number,
): { value: string; caret: number } {
  const bare = variable.replace(/^\{+|\}+$/g, '')
  const token = `{{${bare}}}`
  const value = text.slice(0, start) + token + text.slice(end)
  return { value, caret: start + token.length }
}

export function errorMessage(err: unknown, fallback: string): string {
  const message = (err as { response?: { data?: { message?: unknown } } })
    ?.response?.data?.message
  if (typeof message === 'string' && message) return message
  if (Array.isArray(message) && message.length > 0) return message.join(', ')
  return fallback
}
