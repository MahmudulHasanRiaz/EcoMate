/**
 * SMS notifications (tenant admin) — pure types, response
 * normalisation and template helpers.
 *
 * Backend contract (apiClient base is `/api`, feature-gated server-side
 * by admin_notifications; the nav entry stays visible like other
 * settings pages):
 *   GET /order-sms/settings/statuses
 *     -> [{ status, enabled, template, defaultTemplate,
 *           isDefaultTemplate, recommended }]  (every order status)
 *   PUT /order-sms/settings/statuses  (full list, one save)
 *     <- { settings: [{ status, enabled, template }] }
 *   Legacy GET/PUT /order-sms/settings (two templates) still served
 *   by the backend; used here only as a fallback.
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
  /** Per-status on/off + message (every order status). */
  statuses: SmsStatusSetting[]
  variables: string[]
}

export interface SmsStatusSetting {
  status: string
  enabled: boolean
  template: string
  defaultTemplate: string
  isDefaultTemplate: boolean
  recommended: boolean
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

/**
 * Every canonical order status, lifecycle order — each has its own
 * on/off + ready template (backend order-sms-template.ts is the
 * source of truth; tenant custom statuses arrive from the API).
 */
export const ORDER_SMS_ALL_STATUSES = [
  'Pending',
  'Payment Pending',
  'Payment Verifying',
  'Recall',
  'No Response',
  'Hold',
  'Confirmed',
  'Packed',
  'Packing Hold',
  'Shipping',
  'Delivered',
  'Partial',
  'Return Pending',
  'Returned',
  'Cancelled',
  'Damaged',
]

export const RECOMMENDED_SMS_STATUSES = [
  'Confirmed',
  'Shipping',
  'Delivered',
  'Cancelled',
]

/** Legacy status-chip list (order_status template, Confirmed excluded). */
export const ORDER_SMS_STATUSES = ORDER_SMS_ALL_STATUSES.filter(
  (s) => s !== 'Confirmed',
)

export const DEFAULT_STATUS_SMS_STATUSES = [
  'Shipping',
  'Delivered',
  'Cancelled',
]

const DEFAULT_CONFIRMATION_TEMPLATE =
  'Dear {{customer_name}}, your order {{order_id}} is confirmed. Total: BDT {{total}}. Thank you for shopping with {{store_name}}.'

const DEFAULT_STATUS_TEMPLATE =
  'Dear {{customer_name}}, your order {{order_id}} is now {{status}}. Total: BDT {{total}}. - {{store_name}}'

/** Ready default message per status (mirrors backend defaults). */
export const DEFAULT_STATUS_TEMPLATES: Record<string, string> = {
  Pending:
    'Dear {{customer_name}}, we have received your order {{order_id}}. Total: BDT {{total}}. We will confirm it shortly. - {{store_name}}',
  'Payment Pending':
    'Dear {{customer_name}}, payment for your order {{order_id}} (BDT {{total}}) is pending. Please complete the payment so we can confirm it. - {{store_name}}',
  'Payment Verifying':
    'Dear {{customer_name}}, we are verifying the payment for your order {{order_id}}. We will update you shortly. - {{store_name}}',
  Recall:
    'Dear {{customer_name}}, we tried to reach you about your order {{order_id}}. Please contact {{store_name}} to confirm it.',
  'No Response':
    'Dear {{customer_name}}, we could not reach you about your order {{order_id}}. Please contact {{store_name}} so we can proceed.',
  Hold: 'Dear {{customer_name}}, your order {{order_id}} is on hold. Please contact {{store_name}} for details.',
  Confirmed: DEFAULT_CONFIRMATION_TEMPLATE,
  Packed:
    'Dear {{customer_name}}, your order {{order_id}} is packed and ready to ship. Total: BDT {{total}}. - {{store_name}}',
  'Packing Hold':
    'Dear {{customer_name}}, packing of your order {{order_id}} is temporarily on hold. We will update you shortly. - {{store_name}}',
  Shipping:
    'Dear {{customer_name}}, your order {{order_id}} has been shipped. Tracking code: {{tracking_code}}. Total: BDT {{total}}. - {{store_name}}',
  Delivered:
    'Dear {{customer_name}}, your order {{order_id}} has been delivered. Thank you for shopping with {{store_name}}.',
  Partial:
    'Dear {{customer_name}}, your order {{order_id}} was partially delivered. Our team will contact you about the rest. - {{store_name}}',
  'Return Pending':
    'Dear {{customer_name}}, the return for your order {{order_id}} is in process. We will update you once it is received. - {{store_name}}',
  Returned:
    'Dear {{customer_name}}, we have received the return for your order {{order_id}}. Thank you. - {{store_name}}',
  Cancelled:
    'Dear {{customer_name}}, your order {{order_id}} has been cancelled. Please contact {{store_name}} if you need any help.',
  Damaged:
    'Dear {{customer_name}}, we are sorry — your order {{order_id}} was reported damaged. Our team will contact you shortly. - {{store_name}}',
}

export function defaultStatusTemplate(status: string): string {
  return DEFAULT_STATUS_TEMPLATES[status] ?? DEFAULT_STATUS_TEMPLATE
}

/** All statuses with ready templates; recommended ones pre-selected. */
export function defaultStatusSettings(): SmsStatusSetting[] {
  return ORDER_SMS_ALL_STATUSES.map((status) => ({
    status,
    enabled: RECOMMENDED_SMS_STATUSES.includes(status),
    template: defaultStatusTemplate(status),
    defaultTemplate: defaultStatusTemplate(status),
    isDefaultTemplate: true,
    recommended: RECOMMENDED_SMS_STATUSES.includes(status),
  }))
}

/** Normalise GET /order-sms/settings/statuses (array, maybe wrapped). */
export function normalizeStatusSettings(raw: unknown): SmsStatusSetting[] {
  const root = isRecord(raw) && Array.isArray(raw.data) ? raw.data : raw
  if (!Array.isArray(root) || root.length === 0) return defaultStatusSettings()
  const rows: SmsStatusSetting[] = []
  for (const item of root) {
    if (!isRecord(item)) continue
    const status = str(item.status) || str(item.name)
    if (!status) continue
    const fallback = defaultStatusTemplate(status)
    const template = str(item.template) || fallback
    rows.push({
      status,
      enabled: item.enabled === true,
      template,
      defaultTemplate: str(item.defaultTemplate) || fallback,
      isDefaultTemplate:
        typeof item.isDefaultTemplate === 'boolean'
          ? item.isDefaultTemplate
          : template === fallback,
      recommended:
        typeof item.recommended === 'boolean'
          ? item.recommended
          : RECOMMENDED_SMS_STATUSES.includes(status),
    })
  }
  return rows.length > 0 ? rows : defaultStatusSettings()
}

/** PUT body for /order-sms/settings/statuses (full list, one save). */
export function statusSettingsPayload(statuses: SmsStatusSetting[]) {
  return {
    settings: statuses.map((s) => ({
      status: s.status,
      enabled: s.enabled,
      template: s.template,
    })),
  }
}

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
    str(raw.eventType) ||
    str(raw.status) ||
    str(raw.type) ||
    str(raw.key) ||
    fallbackKey
  const statuses = Array.isArray(raw.statuses)
    ? raw.statuses.filter(
        (v): v is string => typeof v === 'string' && v.length > 0,
      )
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
    if (
      t.key === 'order_confirmed' ||
      t.key === 'confirmation' ||
      t.key === 'order_confirmation'
    ) {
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

  const statuses = defaultStatusSettings().map((row) => {
    if (row.status === 'Confirmed') {
      return {
        ...row,
        enabled: confirmation.enabled,
        template: confirmation.template,
        isDefaultTemplate: confirmation.template === row.defaultTemplate,
      }
    }
    const legacyOn =
      statusUpdate.enabled && (statusUpdate.statuses ?? []).includes(row.status)
    return {
      ...row,
      enabled: legacyOn,
      template:
        statusUpdate.template === DEFAULT_STATUS_TEMPLATE
          ? row.template
          : statusUpdate.template,
      isDefaultTemplate:
        statusUpdate.template === DEFAULT_STATUS_TEMPLATE ||
        statusUpdate.template === row.defaultTemplate,
    }
  })
  return {
    confirmation,
    statusUpdates: [statusUpdate],
    statuses,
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
  if (!isRecord(root))
    return { balance: null, lowBalance: false, threshold: null }
  const balance =
    num(root.balance) ??
    num(root.smsBalance) ??
    num(root.segments) ??
    num(root.remaining)
  const threshold = num(root.threshold) ?? num(root.lowBalanceThreshold)
  return {
    balance,
    threshold,
    lowBalance:
      root.lowBalance === true ||
      (balance !== null && threshold !== null && balance <= threshold),
  }
}

export function normalizeLogs(
  raw: unknown,
  page: number,
  perPage: number,
): SmsLogsPage {
  const root = isRecord(raw) ? raw : {}
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(root.data)
      ? root.data
      : []
  const meta = isRecord(root.meta) ? root.meta : {}
  const data: SmsLog[] = list.filter(isRecord).map((item, i) => ({
    id: str(item.id) || `${page}-${i}`,
    recipient: str(item.recipient) || str(item.phone) || str(item.to),
    eventType:
      str(item.eventType) || str(item.type) || str(item.event) || 'sms',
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

export function smsSegments(text: string): {
  chars: number
  segments: number
  unicode: boolean
} {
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
