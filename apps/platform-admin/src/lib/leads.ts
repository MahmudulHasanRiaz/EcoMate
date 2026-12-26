import type { AdDispatch, Lead, LeadAssignee, LeadClaimState, LeadStatus, Page } from '../types';
import {
  asArray,
  asBoolean,
  asNullableString,
  asOptionalString,
  asRecord,
  asString,
  humanizeKey,
  asNumber,
  listFrom,
  normalizePage,
  pick,
  type RawRecord,
} from './lane-a-guards';

export const LEAD_STATUSES: LeadStatus[] = [
  'NEW',
  'CONTACTED',
  'QUALIFIED',
  'DEMO_SCHEDULED',
  'WON',
  'LOST',
  'CLOSED',
];

export const LEAD_STATUS_LABELS: Record<LeadStatus, string> = {
  NEW: 'New',
  CONTACTED: 'Contacted',
  QUALIFIED: 'Qualified',
  DEMO_SCHEDULED: 'Demo scheduled',
  WON: 'Won',
  LOST: 'Lost',
  CLOSED: 'Closed',
};

/** Statuses an operator can set from the lead detail (all but NEW). */
export const LEAD_TRIAGE_STATUSES: LeadStatus[] = [
  'CONTACTED',
  'QUALIFIED',
  'DEMO_SCHEDULED',
  'WON',
  'LOST',
  'CLOSED',
];

/** Terminal statuses: a lead in one of these is never overdue, however
 * old its follow-up date is (audit §4 item 12). Must match
 * LEAD_TERMINAL_STATUSES in platform-api src/leads/leads.service.ts. */
export const LEAD_TERMINAL_STATUSES: LeadStatus[] = ['WON', 'LOST', 'CLOSED'];

/**
 * The overdue rule, client-side mirror of the API (isLeadOverdue in
 * leads.service.ts): a follow-up date in the past on a lead that is
 * NOT in a terminal status. `now` is injectable for tests.
 */
export function isLeadOverdue(
  lead: { status: string; followUpAt?: string | null },
  now: Date = new Date(),
): boolean {
  if (!lead.followUpAt) return false;
  if ((LEAD_TERMINAL_STATUSES as string[]).includes(lead.status)) {
    return false;
  }
  const due = new Date(lead.followUpAt);
  return !Number.isNaN(due.getTime()) && due.getTime() < now.getTime();
}

/**
 * Claim lock (D5), client mirror of the API rule: a claim is live
 * only while unexpired (90s window, heartbeat-extended). The server
 * already presents expired claims as null, but a list row can age
 * past expiry on screen — this check keeps the holder chip honest.
 * `now` is injectable for tests.
 */
export function isLeadClaimActive(
  lead: { claimedById?: string | null; claimExpiresAt?: string | null },
  now: Date = new Date(),
): boolean {
  if (!lead.claimedById || !lead.claimExpiresAt) return false;
  const expires = new Date(lead.claimExpiresAt);
  return !Number.isNaN(expires.getTime()) && expires.getTime() > now.getTime();
}

/** Holder initials for the claim avatar tile (name only, D5). */
export function leadHolderInitials(name: string): string {
  const parts = asString(name, '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  return parts
    .slice(0, 2)
    .map((part) => part[0]!.toUpperCase())
    .join('');
}

export function leadStatusLabel(status: string): string {
  return (
    (LEAD_STATUS_LABELS as Record<string, string>)[status] ??
    humanizeKey(status, 'Unknown')
  );
}

export function leadContactLabel(contactType: string): string {
  return contactType === 'phone' ? 'Phone' : 'Email';
}

/** Build the leads list query string from the filter form state. */
export function leadsQueryString(filters: {
  status?: string;
  search?: string;
  page?: number;
  limit?: number;
  overdue?: boolean;
}): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value === undefined || value === '' || value === false) continue;
    params.set(key, String(value));
  }
  const query = params.toString();
  return query ? `?${query}` : '';
}

/* ------------------------------------------------------------------ */
/* Data-boundary normalisation (Lane A P0, 2026-12-26).                */
/* Leads black-screened because the page cast GET /leads to           */
/* Page<Lead> and rendered data.meta.total / data.data.map /          */
/* StatusBadge(lead.status) unchecked — a missing meta, a bare-array  */
/* or {items} envelope, or a null status threw in render.             */
/* ------------------------------------------------------------------ */

function personRef(value: unknown): { id: string; name: string; email: string } | null {
  const raw = asRecord(value);
  const id = asOptionalString(raw.id);
  const name = asOptionalString(raw.name);
  if (!id && !name) return null;
  return { id: id ?? '', name: name ?? 'Unknown operator', email: asString(raw.email, '') };
}

export function normalizeLead(rowInput: unknown): Lead {
  const row: RawRecord = asRecord(rowInput);
  const statusRaw = asString(row.status, 'NEW').toUpperCase();
  const converted = personRef(row.convertedTenant);
  const assigned = personRef(row.assignedTo);
  const claimed = personRef(row.claimedBy);
  return {
    ...(row as Partial<Lead>),
    id: asString(row.id, ''),
    name: asString(pick(row, ['name', 'fullName']), '').trim() || 'Unnamed lead',
    contact: asString(pick(row, ['contact', 'email', 'phone']), ''),
    contactType: row.contactType === 'phone' ? 'phone' : 'email',
    message: asNullableString(row.message),
    monthlyOrders: asNullableString(row.monthlyOrders),
    source: humanizeKey(asString(row.source, ''), 'Unknown source'),
    status: ((LEAD_STATUSES as string[]).includes(statusRaw)
      ? statusRaw
      : 'NEW') as LeadStatus,
    consentGiven: asBoolean(row.consentGiven),
    consentText: asNullableString(row.consentText),
    utmSource: asNullableString(row.utmSource),
    utmCampaign: asNullableString(row.utmCampaign),
    convertedTenantId: asNullableString(row.convertedTenantId),
    convertedTenant: converted
      ? { id: converted.id, name: converted.name, slug: asString(asRecord(row.convertedTenant).slug, '') }
      : null,
    assignedToId: asNullableString(row.assignedToId),
    assignedTo: assigned,
    followUpAt: asNullableString(row.followUpAt),
    internalNotes: asNullableString(row.internalNotes),
    claimedById: asNullableString(row.claimedById),
    claimedBy: claimed ? { id: claimed.id, name: claimed.name } : null,
    claimedAt: asNullableString(row.claimedAt),
    claimExpiresAt: asNullableString(row.claimExpiresAt),
    createdAt: asString(row.createdAt, ''),
    updatedAt: asString(row.updatedAt, ''),
  } as Lead;
}

export function normalizeLeadsPage(payload: unknown): Page<Lead> {
  return normalizePage(payload, (row) => normalizeLead(row), ['leads']);
}

export function normalizeLeadAssignees(payload: unknown): LeadAssignee[] {
  return listFrom(payload, ['assignees', 'users', 'operators'])
    .map((row) => ({
      id: asString(row.id, ''),
      name: asString(row.name, '').trim() || 'Unknown operator',
      email: asString(row.email, ''),
      role: asString(row.role, ''),
    }))
    .filter((row) => row.id.length > 0);
}

export function normalizeLeadClaimState(payload: unknown): LeadClaimState {
  const raw = asRecord(asRecord(payload).claim ?? payload);
  return {
    claimedById: asNullableString(raw.claimedById),
    holderName: asNullableString(pick(raw, ['holderName', 'claimedByName'])),
    claimedAt: asNullableString(raw.claimedAt),
    claimExpiresAt: asNullableString(raw.claimExpiresAt),
    isHolder: asBoolean(raw.isHolder),
    pendingRequests: asArray(raw.pendingRequests)
      .map((entry) => {
        const request = asRecord(entry);
        return {
          id: asString(request.id, ''),
          requestedById: asString(request.requestedById, ''),
          requestedByName:
            asString(request.requestedByName, '').trim() || 'Another operator',
          createdAt: asString(request.createdAt, ''),
        };
      })
      .filter((request) => request.id.length > 0 || request.requestedById.length > 0),
  };
}

export function normalizeAdDispatches(payload: unknown): AdDispatch[] {
  return listFrom(payload, ['dispatches'])
    .map((row) => ({
      id: asString(row.id, ''),
      leadId: asString(row.leadId, ''),
      platform: asString(row.platform, ''),
      eventName: humanizeKey(asString(row.eventName, ''), 'Lead event'),
      status: (['pending', 'sent', 'failed'].includes(asString(row.status, ''))
        ? asString(row.status, 'pending')
        : 'pending') as AdDispatch['status'],
      attempts: asNumber(row.attempts),
      lastError: asNullableString(row.lastError),
      nextRetryAt: asNullableString(row.nextRetryAt),
      sentAt: asNullableString(row.sentAt),
      createdAt: asString(row.createdAt, ''),
      updatedAt: asString(row.updatedAt, ''),
    }))
    .filter((row) => row.id.length > 0);
}
