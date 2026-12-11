/**
 * Sync-issue message hygiene: strip internal identifiers (UUIDs, long
 * hex hashes) that leak into operator-facing messages, and dedupe
 * exact-duplicate issue rows in list responses.
 *
 * Duplicates arise because issue uniqueness is (storeId, code,
 * objectKey) — the same failure against many objects (or re-keyed
 * objects) yields many rows with identical code+message. The response
 * collapses exact duplicates (same store/code/message/product/field/
 * status), summing occurrences and keeping the most recent row.
 */
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HASH_RE = /\b[0-9a-f]{32,}\b/gi;

export function sanitizeIssueMessage(message: unknown): string {
  const text = String(message ?? '')
    .replace(UUID_RE, '')
    .replace(HASH_RE, '')
    // Tidy punctuation/spacing left behind by a stripped identifier:
    // "product  failed", "( )", "id: ," etc.
    .replace(/\(\s*\)/g, '')
    .replace(/\[\s*\]/g, '')
    .replace(/\s+([,.;:])/g, '$1')
    .replace(/:\s*:/g, ':')
    .replace(/=\s*=/g, '=')
    .replace(/([:=(])\s*([,.;)])/g, '$2')
    // "product: failed" / "order: sync failed" — the identifier after the
    // colon was stripped, so the dangling label colon goes too.
    .replace(/\b(product|order|store|variant|category|id|key):\s+/gi, '')
    .replace(/[:=]\s*$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return text || 'Sync issue';
}

/** Identity of one operator-facing issue: rows sharing it are duplicates
 * of the same failure (uniqueness in the DB is per objectKey, so one
 * failure fans out to many rows). Every count surface MUST use this key
 * (via dedupeIssues / dedupedIssueCountsByStore) — raw row counts are
 * what made the Issues badge read 21 while aggregates read 24. */
export function issueDedupeKey(row: Record<string, any>): string {
  return [
    row.storeId ?? '', row.code ?? '', sanitizeIssueMessage(row.message),
    row.productId ?? '', row.field ?? '', row.status ?? '',
  ].join('\u0000');
}

/** Deduped OPEN-issue count per store, matching the issues list length. */
export function dedupedIssueCountsByStore(rows: Record<string, any>[]): Map<string, number> {
  const seen = new Set<string>();
  const counts = new Map<string, number>();
  for (const row of rows ?? []) {
    const key = issueDedupeKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    if (row.storeId) counts.set(row.storeId, (counts.get(row.storeId) ?? 0) + 1);
  }
  return counts;
}

export function dedupeIssues<T extends Record<string, any>>(rows: T[]): T[] {
  const byKey = new Map<string, T>();
  for (const row of rows ?? []) {
    const message = sanitizeIssueMessage(row.message);
    const key = issueDedupeKey(row);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...row, message });
      continue;
    }
    const existingSeen = new Date(existing.lastSeenAt ?? existing.updatedAt ?? 0).getTime();
    const rowSeen = new Date(row.lastSeenAt ?? row.updatedAt ?? 0).getTime();
    const newest = rowSeen > existingSeen ? row : existing;
    byKey.set(key, {
      ...newest,
      message,
      occurrences: (existing.occurrences ?? 1) + (row.occurrences ?? 1),
      firstSeenAt: [existing.firstSeenAt, row.firstSeenAt].filter(Boolean)
        .sort((a: any, b: any) => new Date(a).getTime() - new Date(b).getTime())[0] ?? newest.firstSeenAt,
      lastSeenAt: [existing.lastSeenAt, row.lastSeenAt].filter(Boolean)
        .sort((a: any, b: any) => new Date(b).getTime() - new Date(a).getTime())[0] ?? newest.lastSeenAt,
    });
  }
  return [...byKey.values()];
}
