// Shared overview query shapes (extracted so the Drizzle read
// repository can use them without an import cycle).

/** Analyzed-but-not-imported: resumable drafts, invisible to the normal list. */
export const DRAFT_INVOICE_STATES = ['UPLOADED', 'ANALYZED', 'MAPPING_REQUIRED'];

export interface InvoiceListQuery {
  page?: number;
  limit?: number;
  state?: string;
  draft?: boolean;
  courier?: string;
  /**
   * Multiple Courier Accounts filter: a CourierCredentialSet id, or
   * 'legacy' for the untagged legacy/default account (null). Absent =
   * all accounts (pre-multi-account behaviour).
   */
  credentialSetId?: string;
  search?: string;
  from?: string;
  to?: string;
}

export interface BalanceQuery {
  from?: string;
  to?: string;
  courier?: string;
  /** Same semantics as InvoiceListQuery.credentialSetId. */
  credentialSetId?: string;
}

/** 'legacy' sentinel -> null (legacy/default); id -> id; absent -> undefined. */
export function accountFilter(
  credentialSetId?: string,
): string | null | undefined {
  if (!credentialSetId) return undefined;
  return credentialSetId === 'legacy' ? null : credentialSetId;
}

