/**
 * Header bell badge text from a REAL unread count (inbox
 * overview). Unknown/zero/error = null: no badge is ever faked.
 */
export function unreadBadgeText(
  count: number | null | undefined,
): string | null {
  if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) {
    return null;
  }
  const n = Math.floor(count);
  return n > 99 ? '99+' : String(n);
}
