import type { PlatformTx } from '../database';
import { Prisma } from '../generated/prisma/client';

/**
 * Drizzle/SQL-first read path for global console search
 * (search.reads closure, P3-A; follows the blog.reads / leads.reads
 * pattern). Pure functions on a PlatformTx the caller minted via
 * withPlatform — this file opens no pool, holds no flag logic, and
 * never falls back to Prisma on error (flag-off is the rollback;
 * SearchService wires the dual-path selection). Parameterized pure
 * SQL only ($1 placeholders, Rust/SQLx-shareable); no raw-SQL
 * escape hatch, no bare pool. The in-memory `job` type has no DB
 * read and is untouched.
 *
 * Shape contract: the wire shape is SearchResultItem, built by
 * SearchService's mapping code — so each function returns exactly
 * the fields that mapping consumes, in the shape the Prisma read
 * produced them (relation selects as nested objects or null,
 * Decimal money as Prisma.Decimal via `::text` so String(total)
 * is byte-identical, dates as Date via AT TIME ZONE 'UTC').
 * Several Prisma reads used `include` (every scalar); the SQL path
 * deliberately selects only consumed columns — in particular
 * TenantDomain.verificationToken, PlatformUser password/MFA
 * columns, PlatformUserInvite.tokenHash and AuditLog before/after
 * are NEVER selected here. Wire output is unchanged; the internal
 * row is narrower than Prisma's.
 *
 * Filter semantics replicate SearchService exactly: case-insensitive
 * contains (ILIKE, wildcards % _ \ escaped, ESCAPE '\') over the
 * same columns including relation name/slug (LEFT JOIN — a missing
 * relation makes the ILIKE null, i.e. no match, as Prisma's
 * relation filter), id contains on the text id columns, a query
 * that exactly equals a status value also matching that status
 * (vocabulary passed in from the service's TYPE_DEFS — single
 * source), the status filter narrowing by equality (isActive for
 * plan/coupon/method, derived in memory for invite), and the
 * system tenant excluded from tenant search. Nullable contains
 * columns (ownerPhone, reference, senderNumber, ip, message,
 * accountNumber, accountName, entityId) behave as Prisma's: null
 * never matches.
 *
 * Ordering: id tiebreakers appended to every createdAt/
 * receivedAt DESC and sortOrder ASC ordering; landing
 * (section, sortOrder) gains locale/key/id tiebreakers. The
 * Prisma legs in SearchService carry the identical orderBy
 * tiebreakers, so tied rows order the same on both legs.
 * SearchService runs all DB types sequentially on ONE
 * read-only tx in the SQL path (one snapshot) where Prisma ran
 * them in parallel on separate connections — results can only
 * differ under concurrent writes mid-search, in the SQL path's
 * favour.
 */

export interface TenantSearchRow {
  id: string;
  name: string;
  slug: string;
  ownerEmail: string;
  status: string;
}

export interface UserSearchRow {
  id: string;
  name: string;
  email: string;
  role: string;
  status: string;
}

export interface PlanSearchRow {
  id: string;
  name: string;
  slug: string;
  isActive: boolean;
  isPublic: boolean;
}

export interface InvoiceSearchRow {
  id: string;
  number: string;
  tenantId: string;
  currency: string;
  total: Prisma.Decimal;
  status: string;
  tenant: { name: string; slug: string } | null;
}

export interface PaymentSearchRow {
  id: string;
  invoiceId: string;
  currency: string;
  amount: Prisma.Decimal;
  receivedAt: Date;
  invoice: { number: string } | null;
  tenant: { name: string } | null;
}

export interface ProofSearchRow {
  id: string;
  invoiceId: string;
  amount: Prisma.Decimal;
  transactionId: string;
  status: string;
  invoice: { number: string; currency: string } | null;
  tenant: { name: string } | null;
}

export interface SubscriptionSearchRow {
  id: string;
  tenantId: string;
  status: string;
  tenant: { name: string; slug: string } | null;
  planVersion: { version: number; plan: { name: string } | null } | null;
}

export interface CouponSearchRow {
  id: string;
  code: string;
  type: string;
  value: Prisma.Decimal;
  duration: string;
  isActive: boolean;
}

export interface CreditNoteSearchRow {
  id: string;
  currency: string;
  amount: Prisma.Decimal;
  reason: string;
  tenant: { name: string } | null;
  appliedInvoice: { number: string } | null;
}

export interface MethodSearchRow {
  id: string;
  name: string;
  type: string;
  accountNumber: string | null;
  isActive: boolean;
}

export interface LeadSearchRow {
  id: string;
  name: string;
  contact: string;
  contactType: string;
  status: string;
}

export interface DomainSearchRow {
  id: string;
  tenantId: string;
  host: string;
  type: string;
  isPrimary: boolean;
  status: string;
  tenant: { name: string; slug: string } | null;
}

export interface AuditSearchRow {
  id: string;
  action: string;
  entity: string;
  entityId: string | null;
  actorType: string;
  createdAt: Date;
  actor: { name: string; email: string } | null;
  tenant: { name: string } | null;
}

export interface InviteSearchRow {
  id: string;
  email: string;
  name: string;
  role: string;
  expiresAt: Date;
  usedAt: Date | null;
}

export interface LandingSearchRow {
  id: string;
  section: string;
  key: string;
  locale: string;
  value: unknown;
  isActive: boolean;
}

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(
    text,
  );
  return new Date(naive ? `${text.replace(' ', 'T')}Z` : text);
}

function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

function toJson(value: unknown): unknown {
  // pg returns Json parsed; a JSON string scalar arrives as a JS
  // string and must stay one ('123' must not become 123). Only
  // object/array text (fake-driver shape) is parsed.
  if (typeof value !== 'string') return value;
  const trimmed = value.trimStart();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** Escape LIKE/ILIKE wildcards so a search term matches literally. */
function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, '\\$&')}%`;
}

/** Parameter collector: bind() returns the $n placeholder. */
class Params {
  readonly values: unknown[] = [];
  bind(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }
}

function contains(column: string, placeholder: string): string {
  return `${column} ILIKE ${placeholder} ESCAPE '\\'`;
}

function orWhere(conditions: string[], extra?: string): string {
  const or = `(${conditions.join(' OR ')})`;
  return extra ? `WHERE ${or} AND ${extra}` : `WHERE ${or}`;
}

/** Status-equality OR branch when the query IS a status value. */
function statusOrBranch(
  params: Params,
  column: string,
  upper: string,
  statusValues: readonly string[],
): string | null {
  return statusValues.includes(upper)
    ? `${column}::text = ${params.bind(upper)}`
    : null;
}

export async function searchTenantRows(
  tx: PlatformTx,
  q: string,
  upper: string,
  status: string | undefined,
  statusValues: readonly string[],
  limit: number,
): Promise<TenantSearchRow[]> {
  const params = new Params();
  const pattern = params.bind(likePattern(q));
  const or = [
    contains('name', pattern),
    contains('slug', pattern),
    contains('"ownerEmail"', pattern),
    contains('"ownerPhone"', pattern),
    contains('id', pattern),
  ];
  const branch = statusOrBranch(params, 'status', upper, statusValues);
  if (branch) or.push(branch);
  const extra = status
    ? `"isSystem" = false AND status::text = ${params.bind(status)}`
    : '"isSystem" = false';
  const rows = await tx.query(
    'SELECT id, name, slug, "ownerEmail", status::text AS status ' +
      `FROM "Tenant" ${orWhere(or, extra)} ` +
      `ORDER BY "createdAt" DESC, id DESC LIMIT ${params.bind(limit)}`,
    params.values,
  );
  return rows as unknown as TenantSearchRow[];
}

export async function searchUserRows(
  tx: PlatformTx,
  q: string,
  upper: string,
  status: string | undefined,
  statusValues: readonly string[],
  limit: number,
): Promise<UserSearchRow[]> {
  const params = new Params();
  const pattern = params.bind(likePattern(q));
  const or = [
    contains('name', pattern),
    contains('email', pattern),
    contains('id', pattern),
  ];
  const branch = statusOrBranch(params, 'status', upper, statusValues);
  if (branch) or.push(branch);
  if (['SUPERADMIN', 'BILLING', 'SUPPORT', 'READONLY'].includes(upper)) {
    or.push(`role::text = ${params.bind(upper)}`);
  }
  const extra = status ? `status::text = ${params.bind(status)}` : undefined;
  const rows = await tx.query(
    'SELECT id, name, email, role::text AS role, status::text AS status ' +
      `FROM "PlatformUser" ${orWhere(or, extra)} ` +
      `ORDER BY "createdAt" DESC, id DESC LIMIT ${params.bind(limit)}`,
    params.values,
  );
  return rows as unknown as UserSearchRow[];
}

export async function searchPlanRows(
  tx: PlatformTx,
  q: string,
  upper: string,
  status: string | undefined,
  limit: number,
): Promise<PlanSearchRow[]> {
  const params = new Params();
  const pattern = params.bind(likePattern(q));
  const or = [
    contains('name', pattern),
    contains('slug', pattern),
    contains('id', pattern),
  ];
  if (upper === 'ACTIVE') or.push('"isActive" = true');
  if (upper === 'INACTIVE') or.push('"isActive" = false');
  const extra = status
    ? `"isActive" = ${status === 'ACTIVE' ? 'true' : 'false'}`
    : undefined;
  const rows = await tx.query(
    'SELECT id, name, slug, "isActive", "isPublic" ' +
      `FROM "Plan" ${orWhere(or, extra)} ` +
      `ORDER BY "sortOrder" ASC, id ASC LIMIT ${params.bind(limit)}`,
    params.values,
  );
  return rows as unknown as PlanSearchRow[];
}

export async function searchInvoiceRows(
  tx: PlatformTx,
  q: string,
  upper: string,
  status: string | undefined,
  statusValues: readonly string[],
  limit: number,
): Promise<InvoiceSearchRow[]> {
  const params = new Params();
  const pattern = params.bind(likePattern(q));
  const or = [
    contains('i.number', pattern),
    contains('i.id', pattern),
    contains('t.name', pattern),
    contains('t.slug', pattern),
  ];
  const branch = statusOrBranch(params, 'i.status', upper, statusValues);
  if (branch) or.push(branch);
  const extra = status ? `i.status::text = ${params.bind(status)}` : undefined;
  const rows = await tx.query(
    'SELECT i.id, i.number, i."tenantId", i.currency, ' +
      'i.total::text AS total, i.status::text AS status, ' +
      't.name AS "tenant_name", t.slug AS "tenant_slug" ' +
      'FROM "Invoice" i LEFT JOIN "Tenant" t ON t.id = i."tenantId" ' +
      `${orWhere(or, extra)} ` +
      `ORDER BY i."createdAt" DESC, i.id DESC LIMIT ${params.bind(limit)}`,
    params.values,
  );
  return rows.map((row) => ({
    id: row.id as string,
    number: row.number as string,
    tenantId: row.tenantId as string,
    currency: row.currency as string,
    total: new Prisma.Decimal(String(row.total)),
    status: row.status as string,
    tenant:
      row.tenant_name === null || row.tenant_name === undefined
        ? null
        : { name: row.tenant_name as string, slug: row.tenant_slug as string },
  }));
}

export async function searchPaymentRows(
  tx: PlatformTx,
  q: string,
  limit: number,
): Promise<PaymentSearchRow[]> {
  const params = new Params();
  const pattern = params.bind(likePattern(q));
  const or = [
    contains('p.reference', pattern),
    contains('p.id', pattern),
    contains('i.number', pattern),
    contains('t.name', pattern),
    contains('t.slug', pattern),
  ];
  const rows = await tx.query(
    'SELECT p.id, p."invoiceId", p.currency, p.amount::text AS amount, ' +
      '(p."receivedAt" AT TIME ZONE \'UTC\') AS "receivedAt", ' +
      'i.number AS "invoice_number", t.name AS "tenant_name" ' +
      'FROM "Payment" p ' +
      'LEFT JOIN "Invoice" i ON i.id = p."invoiceId" ' +
      'LEFT JOIN "Tenant" t ON t.id = p."tenantId" ' +
      `${orWhere(or)} ` +
      `ORDER BY p."receivedAt" DESC, p.id DESC LIMIT ${params.bind(limit)}`,
    params.values,
  );
  return rows.map((row) => ({
    id: row.id as string,
    invoiceId: row.invoiceId as string,
    currency: row.currency as string,
    amount: new Prisma.Decimal(String(row.amount)),
    receivedAt: toDate(row.receivedAt),
    invoice:
      row.invoice_number === null || row.invoice_number === undefined
        ? null
        : { number: row.invoice_number as string },
    tenant:
      row.tenant_name === null || row.tenant_name === undefined
        ? null
        : { name: row.tenant_name as string },
  }));
}

export async function searchProofRows(
  tx: PlatformTx,
  q: string,
  upper: string,
  status: string | undefined,
  statusValues: readonly string[],
  limit: number,
): Promise<ProofSearchRow[]> {
  const params = new Params();
  const pattern = params.bind(likePattern(q));
  const or = [
    contains('pp."transactionId"', pattern),
    contains('pp."senderNumber"', pattern),
    contains('pp.id', pattern),
    contains('i.number', pattern),
    contains('t.name', pattern),
    contains('t.slug', pattern),
  ];
  const branch = statusOrBranch(params, 'pp.status', upper, statusValues);
  if (branch) or.push(branch);
  const extra = status ? `pp.status::text = ${params.bind(status)}` : undefined;
  const rows = await tx.query(
    'SELECT pp.id, pp."invoiceId", pp.amount::text AS amount, ' +
      'pp."transactionId", pp.status::text AS status, ' +
      'i.number AS "invoice_number", i.currency AS "invoice_currency", ' +
      't.name AS "tenant_name" ' +
      'FROM "PaymentProof" pp ' +
      'LEFT JOIN "Invoice" i ON i.id = pp."invoiceId" ' +
      'LEFT JOIN "Tenant" t ON t.id = pp."tenantId" ' +
      `${orWhere(or, extra)} ` +
      `ORDER BY pp."createdAt" DESC, pp.id DESC LIMIT ${params.bind(limit)}`,
    params.values,
  );
  return rows.map((row) => ({
    id: row.id as string,
    invoiceId: row.invoiceId as string,
    amount: new Prisma.Decimal(String(row.amount)),
    transactionId: row.transactionId as string,
    status: row.status as string,
    invoice:
      row.invoice_number === null || row.invoice_number === undefined
        ? null
        : {
            number: row.invoice_number as string,
            currency: row.invoice_currency as string,
          },
    tenant:
      row.tenant_name === null || row.tenant_name === undefined
        ? null
        : { name: row.tenant_name as string },
  }));
}

export async function searchSubscriptionRows(
  tx: PlatformTx,
  q: string,
  upper: string,
  status: string | undefined,
  statusValues: readonly string[],
  limit: number,
): Promise<SubscriptionSearchRow[]> {
  const params = new Params();
  const pattern = params.bind(likePattern(q));
  const or = [
    contains('s.id', pattern),
    contains('t.name', pattern),
    contains('t.slug', pattern),
    contains('pl.name', pattern),
  ];
  const branch = statusOrBranch(params, 's.status', upper, statusValues);
  if (branch) or.push(branch);
  const extra = status ? `s.status::text = ${params.bind(status)}` : undefined;
  const rows = await tx.query(
    'SELECT s.id, s."tenantId", s.status::text AS status, ' +
      't.name AS "tenant_name", t.slug AS "tenant_slug", ' +
      'pv.version AS "planVersion_version", pl.name AS "plan_name" ' +
      'FROM "Subscription" s ' +
      'LEFT JOIN "Tenant" t ON t.id = s."tenantId" ' +
      'LEFT JOIN "PlanVersion" pv ON pv.id = s."planVersionId" ' +
      'LEFT JOIN "Plan" pl ON pl.id = pv."planId" ' +
      `${orWhere(or, extra)} ` +
      `ORDER BY s."createdAt" DESC, s.id DESC LIMIT ${params.bind(limit)}`,
    params.values,
  );
  return rows.map((row) => ({
    id: row.id as string,
    tenantId: row.tenantId as string,
    status: row.status as string,
    tenant:
      row.tenant_name === null || row.tenant_name === undefined
        ? null
        : { name: row.tenant_name as string, slug: row.tenant_slug as string },
    planVersion:
      row.planVersion_version === null ||
      row.planVersion_version === undefined
        ? null
        : {
            version: row.planVersion_version as number,
            plan:
              row.plan_name === null || row.plan_name === undefined
                ? null
                : { name: row.plan_name as string },
          },
  }));
}

export async function searchCouponRows(
  tx: PlatformTx,
  q: string,
  upper: string,
  status: string | undefined,
  limit: number,
): Promise<CouponSearchRow[]> {
  const params = new Params();
  const pattern = params.bind(likePattern(q));
  const or = [contains('code', pattern), contains('id', pattern)];
  if (upper === 'ACTIVE') or.push('"isActive" = true');
  if (upper === 'INACTIVE') or.push('"isActive" = false');
  if (['PERCENT', 'FIXED'].includes(upper)) {
    or.push(`type::text = ${params.bind(upper)}`);
  }
  const extra = status
    ? `"isActive" = ${status === 'ACTIVE' ? 'true' : 'false'}`
    : undefined;
  const rows = await tx.query(
    'SELECT id, code, type::text AS type, value::text AS value, ' +
      'duration::text AS duration, "isActive" ' +
      `FROM "Coupon" ${orWhere(or, extra)} ` +
      `ORDER BY "createdAt" DESC, id DESC LIMIT ${params.bind(limit)}`,
    params.values,
  );
  return rows.map((row) => ({
    id: row.id as string,
    code: row.code as string,
    type: row.type as string,
    value: new Prisma.Decimal(String(row.value)),
    duration: row.duration as string,
    isActive: row.isActive as boolean,
  }));
}

export async function searchCreditNoteRows(
  tx: PlatformTx,
  q: string,
  limit: number,
): Promise<CreditNoteSearchRow[]> {
  const params = new Params();
  const pattern = params.bind(likePattern(q));
  const or = [
    contains('cn.reason', pattern),
    contains('cn.id', pattern),
    contains('t.name', pattern),
    contains('t.slug', pattern),
    contains('i.number', pattern),
  ];
  const rows = await tx.query(
    'SELECT cn.id, cn.currency, cn.amount::text AS amount, cn.reason, ' +
      't.name AS "tenant_name", i.number AS "appliedInvoice_number" ' +
      'FROM "CreditNote" cn ' +
      'LEFT JOIN "Tenant" t ON t.id = cn."tenantId" ' +
      'LEFT JOIN "Invoice" i ON i.id = cn."appliedInvoiceId" ' +
      `${orWhere(or)} ` +
      `ORDER BY cn."createdAt" DESC, cn.id DESC LIMIT ${params.bind(limit)}`,
    params.values,
  );
  return rows.map((row) => ({
    id: row.id as string,
    currency: row.currency as string,
    amount: new Prisma.Decimal(String(row.amount)),
    reason: row.reason as string,
    tenant:
      row.tenant_name === null || row.tenant_name === undefined
        ? null
        : { name: row.tenant_name as string },
    appliedInvoice:
      row.appliedInvoice_number === null ||
      row.appliedInvoice_number === undefined
        ? null
        : { number: row.appliedInvoice_number as string },
  }));
}

export async function searchMethodRows(
  tx: PlatformTx,
  q: string,
  upper: string,
  status: string | undefined,
  limit: number,
): Promise<MethodSearchRow[]> {
  const params = new Params();
  const pattern = params.bind(likePattern(q));
  const or = [
    contains('name', pattern),
    contains('"accountNumber"', pattern),
    contains('"accountName"', pattern),
    contains('id', pattern),
  ];
  if (upper === 'ACTIVE') or.push('"isActive" = true');
  if (upper === 'INACTIVE') or.push('"isActive" = false');
  if (['BKASH', 'NAGAD', 'ROCKET', 'BANK', 'MANUAL'].includes(upper)) {
    or.push(`type::text = ${params.bind(upper)}`);
  }
  const extra = status
    ? `"isActive" = ${status === 'ACTIVE' ? 'true' : 'false'}`
    : undefined;
  const rows = await tx.query(
    'SELECT id, name, type::text AS type, "accountNumber", "isActive" ' +
      `FROM "PaymentMethod" ${orWhere(or, extra)} ` +
      `ORDER BY "sortOrder" ASC, id ASC LIMIT ${params.bind(limit)}`,
    params.values,
  );
  return rows as unknown as MethodSearchRow[];
}

export async function searchLeadRows(
  tx: PlatformTx,
  q: string,
  upper: string,
  status: string | undefined,
  statusValues: readonly string[],
  limit: number,
): Promise<LeadSearchRow[]> {
  const params = new Params();
  const pattern = params.bind(likePattern(q));
  const or = [
    contains('name', pattern),
    contains('contact', pattern),
    contains('message', pattern),
    contains('id', pattern),
  ];
  const branch = statusOrBranch(params, 'status', upper, statusValues);
  if (branch) or.push(branch);
  const extra = status ? `status::text = ${params.bind(status)}` : undefined;
  const rows = await tx.query(
    'SELECT id, name, contact, "contactType"::text AS "contactType", ' +
      'status::text AS status ' +
      `FROM "Lead" ${orWhere(or, extra)} ` +
      `ORDER BY "createdAt" DESC, id DESC LIMIT ${params.bind(limit)}`,
    params.values,
  );
  return rows as unknown as LeadSearchRow[];
}

export async function searchDomainRows(
  tx: PlatformTx,
  q: string,
  upper: string,
  status: string | undefined,
  statusValues: readonly string[],
  limit: number,
): Promise<DomainSearchRow[]> {
  const params = new Params();
  const pattern = params.bind(likePattern(q));
  const or = [
    contains('d.host', pattern),
    contains('d.id', pattern),
    contains('t.name', pattern),
    contains('t.slug', pattern),
  ];
  const branch = statusOrBranch(params, 'd.status', upper, statusValues);
  if (branch) or.push(branch);
  if (['SUBDOMAIN', 'CUSTOM'].includes(upper)) {
    or.push(`d.type::text = ${params.bind(upper)}`);
  }
  const extra = status ? `d.status::text = ${params.bind(status)}` : undefined;
  // verificationToken is never selected (domains.reads precedent).
  const rows = await tx.query(
    'SELECT d.id, d."tenantId", d.host, d.type::text AS type, ' +
      'd."isPrimary", d.status::text AS status, ' +
      't.name AS "tenant_name", t.slug AS "tenant_slug" ' +
      'FROM "TenantDomain" d LEFT JOIN "Tenant" t ON t.id = d."tenantId" ' +
      `${orWhere(or, extra)} ` +
      `ORDER BY d."createdAt" DESC, d.id DESC LIMIT ${params.bind(limit)}`,
    params.values,
  );
  return rows.map((row) => ({
    id: row.id as string,
    tenantId: row.tenantId as string,
    host: row.host as string,
    type: row.type as string,
    isPrimary: row.isPrimary as boolean,
    status: row.status as string,
    tenant:
      row.tenant_name === null || row.tenant_name === undefined
        ? null
        : { name: row.tenant_name as string, slug: row.tenant_slug as string },
  }));
}

export async function searchAuditRows(
  tx: PlatformTx,
  q: string,
  limit: number,
): Promise<AuditSearchRow[]> {
  const params = new Params();
  const pattern = params.bind(likePattern(q));
  const or = [
    contains('a.action', pattern),
    contains('a.entity', pattern),
    contains('a."entityId"', pattern),
    contains('a.id', pattern),
    contains('a.ip', pattern),
    contains('u.name', pattern),
    contains('u.email', pattern),
    contains('t.name', pattern),
    contains('t.slug', pattern),
  ];
  // before/after JSON is never selected — mapping does not use it.
  const rows = await tx.query(
    'SELECT a.id, a.action, a.entity, a."entityId", ' +
      'a."actorType"::text AS "actorType", ' +
      '(a."createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
      'u.name AS "actor_name", u.email AS "actor_email", ' +
      't.name AS "tenant_name" ' +
      'FROM "AuditLog" a ' +
      'LEFT JOIN "PlatformUser" u ON u.id = a."actorId" ' +
      'LEFT JOIN "Tenant" t ON t.id = a."tenantId" ' +
      `${orWhere(or)} ` +
      `ORDER BY a."createdAt" DESC, a.id DESC LIMIT ${params.bind(limit)}`,
    params.values,
  );
  return rows.map((row) => ({
    id: row.id as string,
    action: row.action as string,
    entity: row.entity as string,
    entityId: row.entityId as string | null,
    actorType: row.actorType as string,
    createdAt: toDate(row.createdAt),
    actor:
      row.actor_name === null || row.actor_name === undefined
        ? null
        : { name: row.actor_name as string, email: row.actor_email as string },
    tenant:
      row.tenant_name === null || row.tenant_name === undefined
        ? null
        : { name: row.tenant_name as string },
  }));
}

export async function searchInviteRows(
  tx: PlatformTx,
  q: string,
  limit: number,
): Promise<InviteSearchRow[]> {
  const params = new Params();
  const pattern = params.bind(likePattern(q));
  const or = [
    contains('email', pattern),
    contains('name', pattern),
    contains('id', pattern),
  ];
  // tokenHash is never selected. Over-fetch mirrors the Prisma path:
  // derived status filters in memory in SearchService.
  const rows = await tx.query(
    'SELECT id, email, name, role::text AS role, ' +
      '("expiresAt" AT TIME ZONE \'UTC\') AS "expiresAt", ' +
      '("usedAt" AT TIME ZONE \'UTC\') AS "usedAt" ' +
      `FROM "PlatformUserInvite" ${orWhere(or)} ` +
      `ORDER BY "createdAt" DESC, id DESC LIMIT ${params.bind(limit * 5)}`,
    params.values,
  );
  return rows.map((row) => ({
    id: row.id as string,
    email: row.email as string,
    name: row.name as string,
    role: row.role as string,
    expiresAt: toDate(row.expiresAt),
    usedAt: toDateOrNull(row.usedAt),
  }));
}

export async function searchLandingRows(
  tx: PlatformTx,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _limit: number,
): Promise<LandingSearchRow[]> {
  // Whole-table read + in-memory match, exactly as the Prisma path
  // (small table; the copy lives in the Json value column). The
  // limit applies after filtering in SearchService.
  const rows = await tx.query(
    'SELECT id, section, key, locale, value, "isActive" ' +
      'FROM "LandingContent" ' +
      'ORDER BY section ASC, "sortOrder" ASC, locale ASC, key ASC, id ASC',
    [],
  );
  return rows.map((row) => ({
    id: row.id as string,
    section: row.section as string,
    key: row.key as string,
    locale: row.locale as string,
    value: toJson(row.value),
    isActive: row.isActive as boolean,
  }));
}
