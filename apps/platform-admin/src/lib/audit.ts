import type { AuditLogEntry, Page } from '../types';
import {
  actorLabel,
  asNullableString,
  asRecord,
  asString,
  humanizeKey,
  normalizePage,
  pick,
  shortId,
} from './lane-a-guards';

/** Build the audit query string from the filter form state. */
export function auditQueryString(filters: {
  action?: string;
  entity?: string;
  actorId?: string;
  tenantId?: string;
  from?: string;
  to?: string;
  search?: string;
  page?: number;
  limit?: number;
  format?: string;
}): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value === undefined || value === '') continue;
    params.set(key, String(value));
  }
  const query = params.toString();
  return query ? `?${query}` : '';
}

/** Pretty-print a before/after payload for the detail view. */
export function auditPayloadText(value: unknown): string {
  if (value === null || value === undefined) return '—';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/* ------------------------------------------------------------------ */
/* Data-boundary normalisation + human labels (Lane A, 2026-12-26).    */
/* Audit black-screened on the same unchecked Page cast as Leads,     */
/* and rendered raw action keys + full actor UUIDs.                   */
/* ------------------------------------------------------------------ */

export function auditActionLabel(action: unknown): string {
  return humanizeKey(action, 'Unknown action');
}

export function auditEntityLabel(entity: unknown): string {
  return humanizeKey(entity, 'Unknown entity');
}

export function auditActorLabel(entry: {
  actor?: { name?: unknown; email?: unknown; id?: unknown } | null;
  actorId?: unknown;
  actorType?: unknown;
}): string {
  return actorLabel({
    name: entry.actor?.name,
    email: entry.actor?.email,
    id: entry.actor?.id ?? entry.actorId,
    actorType: entry.actorType,
  });
}

export { shortId as auditShortId };

export function normalizeAuditEntry(rowInput: unknown): AuditLogEntry {
  const row = asRecord(rowInput);
  const actor = asRecord(row.actor);
  const tenant = asRecord(row.tenant);
  const actorName = asString(pick(actor, ['name', 'fullName']), '');
  const actorEmail = asString(actor.email, '');
  const tenantName = asString(tenant.name, '');
  const tenantSlug = asString(tenant.slug, '');
  return {
    id: asString(row.id, ''),
    actorType: asString(row.actorType, 'user'),
    actorId: asNullableString(pick(row, ['actorId', 'userId'])),
    actor:
      actorName || actorEmail
        ? {
            id: asString(actor.id, ''),
            email: actorEmail,
            name: actorName || actorEmail,
          }
        : null,
    tenantId: asNullableString(row.tenantId),
    tenant:
      tenantName || tenantSlug
        ? {
            id: asString(tenant.id, ''),
            slug: tenantSlug || tenantName,
            name: tenantName || tenantSlug,
          }
        : null,
    action: asString(row.action, ''),
    entity: asString(row.entity, ''),
    entityId: asNullableString(row.entityId),
    before: row.before,
    after: row.after,
    ip: asNullableString(row.ip),
    userAgent: asNullableString(row.userAgent),
    createdAt: asString(pick(row, ['createdAt', 'timestamp']), ''),
  };
}

export function normalizeAuditPage(payload: unknown): Page<AuditLogEntry> {
  return normalizePage(payload, (row) => normalizeAuditEntry(row), [
    'entries',
    'logs',
  ]);
}

/** Client filter so search actually filters even if API ignores `search`. */
export function filterAuditEntries<T extends { action?: string; entity?: string; actorId?: string | null; tenantId?: string | null; actor?: { name?: string; email?: string } | null; tenant?: { name?: string; slug?: string } | null }>(
  entries: T[],
  f: { action?: string; entity?: string; actorId?: string; tenantId?: string; search?: string },
): T[] {
  const q = (f.search ?? '').trim().toLowerCase();
  return entries.filter((e) => {
    if (f.action && !(e.action ?? '').toLowerCase().includes(f.action.trim().toLowerCase())) return false;
    if (f.entity && !(e.entity ?? '').toLowerCase().includes(f.entity.trim().toLowerCase())) return false;
    if (f.actorId && e.actorId !== f.actorId.trim()) return false;
    if (f.tenantId && e.tenantId !== f.tenantId.trim()) return false;
    if (!q) return true;
    const hay = [e.action, e.entity, e.actor?.name, e.actor?.email, e.tenant?.name, e.tenant?.slug]
      .filter(Boolean).join(' ').toLowerCase();
    return q.split(/\s+/).every((w) => hay.includes(w));
  });
}
