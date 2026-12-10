/**
 * Order SMS templates — pure helpers (no NestJS / Prisma dependencies).
 *
 * BTRC scope: this module exists ONLY for machine-generated transactional
 * order SMS (order confirmed / order status changed), which may be English
 * or Bengali. There is deliberately no broadcast/campaign surface here:
 * promotional SMS must be Bengali Unicode and is a different product with
 * different consent rules — it must never ride this path. The event types
 * below are a closed enum enforced in code, so a tenant template can only
 * ever be attached to a genuine order transition.
 */

export const ORDER_SMS_EVENT_TYPES = [
  'order_confirmed',
  'order_status',
] as const;
export type OrderSmsEventType = (typeof ORDER_SMS_EVENT_TYPES)[number];

/** NotificationSetting channel/type keys (tenant-configurable rows). */
export const ORDER_SMS_CHANNEL = 'sms';

/**
 * Statuses the order_status template fires for unless the tenant overrides
 * the list. 'Confirmed' is intentionally absent: it is owned by the
 * order_confirmed template so an order can never receive two SMS for one
 * confirmation. Internal/workflow statuses (Hold, Recall, Packed, …) are
 * absent by default — customers should not be texted about call-centre
 * retries — but a tenant may opt any of them in explicitly.
 */
export const DEFAULT_ORDER_STATUS_SMS_STATUSES: readonly string[] = [
  'Shipping',
  'Delivered',
  'Cancelled',
];

export const DEFAULT_ORDER_SMS_TEMPLATES: Record<OrderSmsEventType, string> = {
  order_confirmed:
    'Dear {{customer_name}}, your order {{order_id}} is confirmed. Total: BDT {{total}}. Thank you for shopping with {{store_name}}.',
  order_status:
    'Dear {{customer_name}}, your order {{order_id}} is now {{status}}. Total: BDT {{total}}. - {{store_name}}',
};

/**
 * Every canonical order status (orders/order-transitions.ts is the
 * lifecycle source of truth — keep this list in lifecycle order and in
 * sync with it), each with a ready-made customer SMS template. Boss
 * directive 2026-12-10: any status that may need an SMS ships with a
 * template ready; the tenant switches each status on/off and edits its
 * message in Settings → SMS Notifications. Tenant-defined custom
 * statuses (OrderStatus rows) get the generic order_status template.
 */
export const ORDER_SMS_STATUSES = [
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
] as const;

/**
 * Statuses pre-selected (recommended) in the settings UI. This is only
 * a starting suggestion shown before the tenant first saves — nothing
 * sends until the tenant saves, because SMS costs balance per segment.
 * Internal/workflow statuses (Recall, Hold, Packed, …) start off:
 * texting customers about call-centre retries is rarely wanted, but
 * the tenant may switch any of them on.
 */
export const RECOMMENDED_ORDER_SMS_STATUSES: readonly string[] = [
  'Confirmed',
  'Shipping',
  'Delivered',
  'Cancelled',
];

export const DEFAULT_ORDER_SMS_STATUS_TEMPLATES: Record<string, string> = {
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
  Confirmed: DEFAULT_ORDER_SMS_TEMPLATES.order_confirmed,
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
};

/** Ready template for a status; custom statuses get the generic one. */
export function defaultOrderSmsStatusTemplate(status: string): string {
  return (
    DEFAULT_ORDER_SMS_STATUS_TEMPLATES[status] ??
    DEFAULT_ORDER_SMS_TEMPLATES.order_status
  );
}

/** Variables a tenant template may use. Anything else is rejected on save. */
export const ORDER_SMS_TEMPLATE_VARIABLES = [
  'order_id',
  'customer_name',
  'status',
  'total',
  'store_name',
  'tracking_code',
] as const;
export type OrderSmsTemplateVariable =
  (typeof ORDER_SMS_TEMPLATE_VARIABLES)[number];

export type OrderSmsTemplateVars = Partial<
  Record<OrderSmsTemplateVariable, string>
>;

/** Relay DTO caps message at 500 chars (platform-api SaasSmsSendDto). */
export const ORDER_SMS_MAX_MESSAGE_LENGTH = 500;
/** Template cap: leaves headroom for rendered values under the relay cap. */
export const ORDER_SMS_MAX_TEMPLATE_LENGTH = 400;
/**
 * Segment cap per order SMS. Providers bill per segment and the tenant
 * balance is consumed per segment; an unbounded template (e.g. a long
 * Bengali text at 67 chars/segment) could silently burn many units per
 * order. 4 segments = 612 GSM-7 chars / 268 Unicode chars — generous for
 * a transactional notice, bounded for cost.
 */
export const ORDER_SMS_MAX_SEGMENTS = 4;

const VARIABLE_PATTERN = /\{\{\s*([a-z_]+)\s*\}\}/g;

export function templateVariablesUsed(template: string): string[] {
  const used: string[] = [];
  for (const match of template.matchAll(VARIABLE_PATTERN)) {
    if (!used.includes(match[1])) used.push(match[1]);
  }
  return used;
}

/**
 * Validate a tenant-supplied template. Returns an error string, or null
 * when valid. Unknown variables are rejected (never silently rendered
 * empty — a typo'd {{totla}} must fail on save, not text customers a
 * broken message).
 */
export function validateOrderSmsTemplate(template: unknown): string | null {
  if (typeof template !== 'string' || template.trim().length === 0) {
    return 'template must be a non-empty string';
  }
  if (template.length > ORDER_SMS_MAX_TEMPLATE_LENGTH) {
    return `template must be at most ${ORDER_SMS_MAX_TEMPLATE_LENGTH} characters`;
  }
  const unknown = templateVariablesUsed(template).filter(
    (v) => !(ORDER_SMS_TEMPLATE_VARIABLES as readonly string[]).includes(v),
  );
  if (unknown.length > 0) {
    return `unknown template variable(s): ${unknown.join(', ')}. Allowed: ${ORDER_SMS_TEMPLATE_VARIABLES.join(', ')}`;
  }
  // Any remaining {{ }} shape the strict pattern did not consume is a
  // malformed placeholder (e.g. {{Order ID}}) — reject rather than send it.
  const stripped = template.replace(VARIABLE_PATTERN, '');
  if (stripped.includes('{{') || stripped.includes('}}')) {
    return 'template contains a malformed {{variable}} placeholder';
  }
  return null;
}

/** Render {{variables}}; missing values render empty, whitespace collapsed. */
export function renderOrderSmsTemplate(
  template: string,
  vars: OrderSmsTemplateVars,
): string {
  const rendered = template.replace(VARIABLE_PATTERN, (_m, name: string) =>
    (vars[name as OrderSmsTemplateVariable] ?? '').trim(),
  );
  return rendered.replace(/\s+/g, ' ').trim();
}

// ── Segment counting ────────────────────────────────────────────────────
// Same rules as platform-api sms-gateway/sms-segments.ts (the balance is
// consumed there per segment): GSM-7 160 single / 153 concatenated,
// UCS-2 (Bengali) 70 single / 67 concatenated, GSM-7 extension chars
// count double. Duplicated deliberately: backend must not import
// platform-api code, and the estimate shown/stored here must match what
// the relay will consume. If platform rules change, change both.

const GSM7_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ ' +
  '!"#¤%&\'()*+,-./0123456789:;<=>?¡ÄÖÑÜ§¿äöñüà' +
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const GSM7_EXTENDED = new Set(['^', '{', '}', '\\', '[', '~', ']', '|', '€']);

export function isGsm7(message: string): boolean {
  for (const ch of message) {
    if (GSM7_BASIC.includes(ch) || GSM7_EXTENDED.has(ch)) continue;
    return false;
  }
  return true;
}

export function smsSegments(message: string): number {
  if (message.length === 0) return 0;
  if (isGsm7(message)) {
    let length = 0;
    for (const ch of message) length += GSM7_EXTENDED.has(ch) ? 2 : 1;
    if (length <= 160) return 1;
    return Math.ceil(length / 153);
  }
  if (message.length <= 70) return 1;
  return Math.ceil(message.length / 67);
}

/**
 * Normalize a BD mobile to +8801XXXXXXXXX, or null when it is not a
 * Bangladeshi mobile. Mirrors platform-api normalizeBdMobile acceptance
 * (+880… / 880… / 01…, spaces/dashes ignored) so a number accepted here
 * is never rejected by the gateway for format.
 */
export function normalizeBdMobile(
  raw: string | null | undefined,
): string | null {
  if (!raw) return null;
  const digits = raw.replace(/[\s\-()]/g, '');
  let normalized = digits;
  if (normalized.startsWith('+')) normalized = normalized.slice(1);
  if (normalized.startsWith('01')) normalized = `880${normalized.slice(1)}`;
  if (!/^8801[3-9]\d{8}$/.test(normalized)) return null;
  return `+${normalized}`;
}
