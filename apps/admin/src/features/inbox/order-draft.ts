/**
 * Persistent create-order draft, one per conversation.
 *
 * Staff leave the dialog mid-order (customer replies, another chat
 * needs them) and come back: the cart and checkout fields must be
 * exactly where they left them. The draft lives in localStorage
 * keyed by conversation, so it also survives a page reload.
 *
 * Smart discard: a draft that matches the untouched prefill is not
 * kept at all, a stale draft (older than a week) is dropped instead
 * of resurrecting a forgotten cart, and staff can discard manually.
 * A successful order clears it.
 */

export interface OrderDraftLine {
  productId: string
  variantId?: string
  name: string
  quantity: number
  price: number
}

export interface OrderDraft {
  version: 1
  savedAt: number
  step: 1 | 2
  lines: OrderDraftLine[]
  name: string
  phone: string
  address: string
  addressId?: string
  shippingCharge: string
  deliverToOther: boolean
  recipientName: string
  recipientPhone: string
  recipientAddress: string
  recipientAddressId?: string
}

export const ORDER_DRAFT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

export function orderDraftKey(conversationId: string): string {
  return `ecomate-order-draft:${conversationId}`
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

function defaultStorage(): StorageLike | null {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

/** The untouched-prefill shape a fresh dialog starts from. */
export function emptyOrderDraft(prefill: {
  name: string
  phone: string
  address: string
  addressId?: string
}): OrderDraft {
  return {
    version: 1,
    savedAt: 0,
    step: 1,
    lines: [],
    name: prefill.name,
    phone: prefill.phone,
    address: prefill.address,
    addressId: prefill.addressId,
    shippingCharge: '0',
    deliverToOther: false,
    recipientName: '',
    recipientPhone: '',
    recipientAddress: '',
  }
}

/** True when staff actually changed something worth keeping. */
export function isDraftMeaningful(
  draft: OrderDraft,
  prefill: OrderDraft,
): boolean {
  if (draft.lines.length > 0) return true
  const fields: Array<keyof OrderDraft> = [
    'name',
    'phone',
    'address',
    'shippingCharge',
    'recipientName',
    'recipientPhone',
    'recipientAddress',
  ]
  if (fields.some((f) => String(draft[f] ?? '') !== String(prefill[f] ?? '')))
    return true
  return draft.deliverToOther !== prefill.deliverToOther
}

export function loadOrderDraft(
  conversationId: string,
  now: number = Date.now(),
  storage: StorageLike | null = defaultStorage(),
): OrderDraft | null {
  if (!storage) return null
  try {
    const raw = storage.getItem(orderDraftKey(conversationId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<OrderDraft>
    if (parsed.version !== 1 || !Array.isArray(parsed.lines)) {
      storage.removeItem(orderDraftKey(conversationId))
      return null
    }
    if (!parsed.savedAt || now - parsed.savedAt > ORDER_DRAFT_MAX_AGE_MS) {
      // Stale: a week-old cart is forgotten, not resumed.
      storage.removeItem(orderDraftKey(conversationId))
      return null
    }
    return {
      version: 1,
      savedAt: parsed.savedAt,
      step: parsed.step === 2 ? 2 : 1,
      lines: parsed.lines.filter(
        (l): l is OrderDraftLine =>
          !!l && typeof l.productId === 'string' && l.quantity > 0,
      ),
      name: parsed.name ?? '',
      phone: parsed.phone ?? '',
      address: parsed.address ?? '',
      addressId: parsed.addressId,
      shippingCharge: parsed.shippingCharge ?? '0',
      deliverToOther: parsed.deliverToOther === true,
      recipientName: parsed.recipientName ?? '',
      recipientPhone: parsed.recipientPhone ?? '',
      recipientAddress: parsed.recipientAddress ?? '',
      recipientAddressId: parsed.recipientAddressId,
    }
  } catch {
    return null
  }
}

/**
 * Persist, or smart-discard when the draft is back to the untouched
 * prefill (staff removed everything — nothing to resume).
 */
export function saveOrderDraft(
  conversationId: string,
  draft: OrderDraft,
  prefill: OrderDraft,
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!storage) return
  try {
    if (!isDraftMeaningful(draft, prefill)) {
      storage.removeItem(orderDraftKey(conversationId))
      return
    }
    storage.setItem(
      orderDraftKey(conversationId),
      JSON.stringify({ ...draft, savedAt: Date.now() }),
    )
  } catch {
    // Storage full/blocked: the in-memory dialog state still works.
  }
}

export function clearOrderDraft(
  conversationId: string,
  storage: StorageLike | null = defaultStorage(),
): void {
  try {
    storage?.removeItem(orderDraftKey(conversationId))
  } catch {
    // ignore
  }
}
