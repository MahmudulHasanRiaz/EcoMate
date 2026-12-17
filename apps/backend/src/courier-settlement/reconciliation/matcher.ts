// ── Row → Order/Dispatch matcher (PRD §9) — pure, index-driven.
//
// Matching is a lookup against pre-built maps (no query per row → no N+1).
// Resolution follows the provider descriptor's identifier order and records an
// explanation so the Reconciliation UI can show *how* a row was matched.
// An unresolved row is `NONE` → the RED `NO_MATCH` rule blocks finalization.
//
// Multiple Courier Accounts: matching itself stays consignment/tracking/
// displayId only (the payout file carries no account key), but when the
// matched dispatch knows its booking account (Dispatch.credentialSetId)
// the match CARRIES it, so the settlement row is tagged by account.
// Order-level fallbacks and legacy dispatches yield credentialSetId
// null = legacy/default account. Never guess an account.

import type { MatchMethod } from '../parsing/types';

export interface MatchIdentifier {
  rowNumber: number;
  consignmentId?: string | null;
  displayId?: string | null;
  trackingCode?: string | null;
}

export interface OrderRef {
  id: string;
}
export interface DispatchRef {
  id: string;
  orderId: string | null;
  /** Booking courier account (Dispatch.credentialSetId); null/absent = legacy. */
  credentialSetId?: string | null;
}

export interface MatchIndexes {
  dispatchByConsignment: Map<string, DispatchRef>;
  dispatchByTracking: Map<string, DispatchRef>;
  orderByDisplayId: Map<string, OrderRef>;
  orderByExternalId: Map<string, OrderRef>;
  orderByConsignment: Map<string, OrderRef>;
  orderByTracking: Map<string, OrderRef>;
}

export interface MatchResult {
  orderId?: string;
  dispatchId?: string;
  /** Booking account of the matched dispatch; absent/null = legacy/default. */
  credentialSetId?: string | null;
  matchMethod: MatchMethod;
  matchContext: Record<string, unknown>;
}

export type IdentifierField = 'consignmentId' | 'displayId' | 'trackingCode' | 'orderId';

export function emptyIndexes(): MatchIndexes {
  return {
    dispatchByConsignment: new Map(),
    dispatchByTracking: new Map(),
    orderByDisplayId: new Map(),
    orderByExternalId: new Map(),
    orderByConsignment: new Map(),
    orderByTracking: new Map(),
  };
}

/**
 * Resolve one row. `identifierOrder` is the descriptor's declared precedence.
 * `dispatchByConsignment` is tried first because a dispatch binds a parcel to a
 * specific order; an order-level fallback is only used when no dispatch exists.
 */
export function matchRow(
  row: MatchIdentifier,
  identifierOrder: IdentifierField[],
  indexes: MatchIndexes,
): MatchResult {
  const order: IdentifierField[] =
    identifierOrder.length > 0 ? identifierOrder : ['consignmentId', 'displayId', 'trackingCode'];

  for (const field of order) {
    if (field === 'consignmentId' && row.consignmentId) {
      const key = norm(row.consignmentId);
      const dispatch = indexes.dispatchByConsignment.get(key);
      if (dispatch) {
        return {
          orderId: dispatch.orderId ?? undefined,
          dispatchId: dispatch.id,
          credentialSetId: dispatch.credentialSetId ?? null,
          matchMethod: 'BY_CONSIGNMENT',
          matchContext: { field: 'consignmentId', value: row.consignmentId, via: 'dispatch', credentialSetId: dispatch.credentialSetId ?? null },
        };
      }
      const byOrder = indexes.orderByConsignment.get(key);
      if (byOrder) {
        return {
          orderId: byOrder.id,
          matchMethod: 'BY_CONSIGNMENT',
          matchContext: { field: 'consignmentId', value: row.consignmentId, via: 'order' },
        };
      }
    }

    if ((field === 'displayId' || field === 'orderId') && row.displayId) {
      const key = norm(row.displayId);
      const byDisplay = indexes.orderByDisplayId.get(key);
      if (byDisplay) {
        return {
          orderId: byDisplay.id,
          matchMethod: 'BY_ORDER_DISPLAYID',
          matchContext: { field: 'displayId', value: row.displayId },
        };
      }
      const byExternal = indexes.orderByExternalId.get(key);
      if (byExternal) {
        return {
          orderId: byExternal.id,
          matchMethod: 'BY_ORDER_EXTERNALID',
          matchContext: { field: 'displayId→externalOrderId', value: row.displayId },
        };
      }
    }

    if (field === 'trackingCode' && row.trackingCode) {
      const key = norm(row.trackingCode);
      const dispatch = indexes.dispatchByTracking.get(key);
      if (dispatch) {
        return {
          orderId: dispatch.orderId ?? undefined,
          dispatchId: dispatch.id,
          credentialSetId: dispatch.credentialSetId ?? null,
          matchMethod: 'BY_TRACKING',
          matchContext: { field: 'trackingCode', value: row.trackingCode, via: 'dispatch', credentialSetId: dispatch.credentialSetId ?? null },
        };
      }
      const byOrder = indexes.orderByTracking.get(key);
      if (byOrder) {
        return {
          orderId: byOrder.id,
          matchMethod: 'BY_TRACKING',
          matchContext: { field: 'trackingCode', value: row.trackingCode, via: 'order' },
        };
      }
    }
  }

  return { matchMethod: 'NONE', matchContext: { attemptedOrder: order } };
}

/** Normalise a candidate identifier for map lookup (trim; case-insensitive).
 * Task 10: tolerate server-cut text — the courier silently truncates long
 * invoice values (Steadfast: 100), so both sides are cut to the field max
 * before compare. Consignment/tracking ids are short in practice; the same
 * cap is harmless for them. */
export function norm(value: string, max = 100): string {
  return String(value).trim().slice(0, max).toLowerCase();
}
/**
 * Multiple Courier Accounts: the invoice-level account is derived only
 * when every account-tagged matched row agrees on ONE credential set.
 * Mixed-account files, legacy-only files, and unmatched files stay
 * null (legacy/default/unknown) — row-level tags remain precise.
 */
export function deriveInvoiceCredentialSetId(
  matches: { credentialSetId?: string | null }[],
): string | null {
  const ids = new Set(
    matches.map((m) => m.credentialSetId).filter((v): v is string => !!v),
  );
  return ids.size === 1 ? [...ids][0] : null;
}
