/**
 * Centralized type labels for inventory movement types.
 * Covers both Physical Inventory (PI) and Managed Stock Ledger types.
 */
export const MOVEMENT_TYPE_LABELS: Record<string, string> = {
  // Physical Inventory types
  PHYSICAL_ADJUSTMENT: 'Physical Adjustment',
  TRANSFER_OUT: 'Transfer Out',
  TRANSFER_IN: 'Transfer In',
  DEDUCTION: 'Deduction',

  // Managed Stock Ledger types
  INITIAL: 'Initial Balance',
  ORDER_DEDUCTION: 'Order Deduction',
  MANUAL_ADD: 'Manual Add',
  MANUAL_REMOVE: 'Manual Remove',
  ADJUSTMENT: 'Adjustment',
  RETURN: 'Return',
  CANCEL_RELEASE: 'Cancel Release',
  RESERVE: 'Reserve',
  RELEASE: 'Release',

  // Inventory Log types (legacy)
  manual_adjustment: 'Adjustment',
  refund_restock: 'Refund Restock',
  cancellation_restock: 'Cancellation Restock',
  transfer: 'Transfer',
  purchase_receive: 'Purchase Receive',
  order_fulfilled: 'Order Fulfilled',
}

/**
 * Badge color variant for movement types.
 */
export function getMovementTypeBadgeVariant(
  type: string,
): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (type.includes('OUT') || type.includes('DEDUCTION') || type === 'ORDER_DEDUCTION' || type === 'MANUAL_REMOVE') {
    return 'destructive'
  }
  if (type.includes('IN') || type === 'MANUAL_ADD' || type === 'INITIAL' || type === 'RETURN') {
    return 'default'
  }
  if (type === 'TRANSFER' || type === 'transfer' || type === 'RELEASE') {
    return 'secondary'
  }
  if (type === 'RESERVE') {
    return 'outline'
  }
  return 'outline'
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
/** Notes embed raw ids (order/transfer UUIDs) — never show them. */
export function cleanMovementNote(note?: string | null): string {
  if (!note) return '—'
  const cleaned = note.replace(UUID_RE, '').replace(/\s{2,}/g, ' ').replace(/^[\s:—-]+|[\s:—-]+$/g, '').trim()
  return cleaned || '—'
}
export function movementTypeLabel(type: string): string {
  return MOVEMENT_TYPE_LABELS[type] ?? MOVEMENT_TYPE_LABELS[type.toUpperCase()] ??
    type.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}
