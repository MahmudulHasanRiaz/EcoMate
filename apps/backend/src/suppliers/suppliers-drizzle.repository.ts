import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for suppliers (packet3, dual-path flag-off,
 * brands/employees pattern). Covers findAll + findOne; packet14-E
 * adds getPayments + getPayment (same payment/invoice Decimal
 * passthrough findOne already serves — no money computation, no
 * settlement). Writes (packet17-D): 'suppliers.writes' covers
 * create/update/remove ONLY — each ONE read-write withTenant tx
 * folding slug/existence/_count pre-checks into the write tx.
 * createPayment is MONEY (balance/totalPaid increment/decrement,
 * invoice sequence, journal) and stays pinned on Prisma; the
 * Decimal columns totalPurchases/totalPaid/balance are never SET
 * here (DTO carries no money field; INSERT relies on DB defaults,
 * RETURNING maps them through the same Prisma.Decimal passthrough
 * as reads). 23505 -> P2002 raw (no service catch); 23503
 * (payments FK RESTRICT on delete) -> P2003 raw; missing/
 * other-tenant update/remove -> P2025, service maps to NotFound.
 * id app-generated; createdAt=updatedAt=(now() AT TIME ZONE
 * 'UTC'); updatedAt bumped on update incl. empty-data; undefined
 * stripped, explicit null binds NULL.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle query
 * builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3 §1.5) —
 * $1-placeholder SQL is the shared truth a future Rust/SQLx service
 * reuses verbatim, and it gives exact control over the shape traps
 * in these tables: the tenant_id -> tenantId alias, TIMESTAMP(3)
 * without time zone (pg would otherwise parse in the process time
 * zone; `AT TIME ZONE 'UTC'` reproduces Prisma's wall-time-as-UTC
 * reading on any host TZ), the Decimal money columns declared AFTER
 * the timestamps in the Prisma model (key order), _count.purchases,
 * and findOne's nested payments (take 10) with their invoices.
 * There is no database/schema/supplier.ts pgTable yet, so the row
 * types below are declared locally in exact Prisma model order;
 * when the coordinator adds the pgTable, re-point them at its
 * $inferSelect so this file cannot drift from it silently.
 *
 * DECIMAL / MONEY — prep-only, NOT finalised, golden proof owed
 * (employees precedent): Supplier.totalPurchases/totalPaid/balance
 * and SupplierPayment.amount are DECIMAL(14,2). node-pg returns
 * numeric as a scale-preserving string ("1250.50"); returning that
 * string would change the API (Prisma serialises its Decimal as
 * "1250.5"), and Number() would route money through a float. So each
 * numeric is pinned with ::text in SQL and mapped through
 * `new Prisma.Decimal(value)` — the identical class Prisma itself
 * returns, with identical JSON (scale normalised), toString and
 * arithmetic surface, built from the exact decimal string, never a
 * float. Unit tests prove that mapping/JSON equivalence locally;
 * they do NOT prove wire equivalence against a real DB. That
 * golden/equivalence proof (DEC-22) must pass on staging before
 * 'suppliers.reads' is enabled anywhere. Flag-off is the containment
 * until then; flipping it off is the rollback.
 *
 * _count.purchases is a correlated count subquery over "Purchase"
 * in the same statement as the parent row (brands/categories
 * precedent), never a LEFT JOIN + GROUP BY. The subquery carries
 * its own tenant_id = $1 predicate: Prisma's _count runs under RLS
 * on "Purchase", so a (corrupt) cross-tenant purchase pointing at
 * this supplier is already invisible there — the explicit predicate
 * only narrows to the same rows, defence-in-depth.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the tx-local
 * app.tenant_id GUC (RLS FORCE + tenant_isolation policy on
 * "Supplier", "Purchase", "SupplierPayment",
 * "SupplierPaymentInvoice") AND every query carries an explicit
 * tenant_id = $1 predicate, so a cross-tenant FK target can never
 * surface through the payments/invoices include. The tenantId
 * argument must come from requireTenantId() (validated request
 * context), never from request input. Note the Prisma path has NO
 * tenant filter in the query itself — it relies on RLS alone; the
 * explicit predicate here only narrows to the same rows.
 *
 * Failure contract: errors surface to the caller. There is no silent
 * fallback to Prisma on a Drizzle error — flipping the
 * 'suppliers.reads' closure flag off is the rollback. Selection
 * lives in SuppliersService via ClosureFlagsService; this
 * repository is flag-agnostic.
 */

/** Supplier scalars in Prisma model order (Decimals after timestamps). */
export interface SupplierRow {
  tenantId: string;
  id: string;
  name: string;
  slug: string;
  contactPerson: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  city: string | null;
  country: string;
  taxId: string | null;
  paymentTerms: string | null;
  notes: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
  totalPurchases: Prisma.Decimal;
  totalPaid: Prisma.Decimal;
  balance: Prisma.Decimal;
}

/** findAll row: Prisma include { _count: { select: { purchases } } }. */
export type SupplierWithCountRow = SupplierRow & {
  _count: { purchases: number };
};

/** SupplierPaymentInvoice scalars in Prisma model order. */
export interface SupplierPaymentInvoiceRow {
  tenantId: string;
  id: string;
  paymentId: string;
  invoiceNo: string;
}

/** SupplierPayment scalars in Prisma model order + invoices include. */
export interface SupplierPaymentRow {
  tenantId: string;
  id: string;
  supplierId: string;
  amount: Prisma.Decimal;
  paidAt: Date;
  paymentMethod: string | null;
  accountId: string | null;
  reference: string | null;
  notes: string | null;
  journalEntryId: string | null;
  reversalJournalEntryId: string | null;
  createdAt: Date;
  invoices: SupplierPaymentInvoiceRow[];
}

/**
 * findOne row: Prisma include { _count: { select: { purchases } },
 * payments: { take: 10, orderBy: createdAt desc,
 * include: { invoices: true } } } — include key order preserved.
 */
export type SupplierDetailRow = SupplierRow & {
  _count: { purchases: number };
  payments: SupplierPaymentRow[];
};

/**
 * Column list in Prisma model order, aliased to Prisma field names so
 * the mapped object (and its JSON key order) matches a Prisma row
 * exactly. Only tenant_id needs an alias; the rest are already the
 * quoted camelCase column names from the baseline migration.
 * Decimals pinned ::text so the wire type is the exact decimal
 * string regardless of driver numeric parsing.
 */
const SUPPLIER_COLUMNS = [
  's.tenant_id AS "tenantId"',
  's.id',
  's.name',
  's.slug',
  's."contactPerson"',
  's.email',
  's.phone',
  's.address',
  's.city',
  's.country',
  's."taxId"',
  's."paymentTerms"',
  's.notes',
  's."isActive"',
  `(s."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(s."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
  's."totalPurchases"::text AS "totalPurchases"',
  's."totalPaid"::text AS "totalPaid"',
  's.balance::text AS balance',
].join(', ');

/**
 * _count.purchases as a correlated subquery. count(*) is bigint;
 * ::text pins the wire type and Number() restores the JS number
 * Prisma's _count returns (exact to 2^53, far beyond any purchase
 * count). $1 is the tenant id in both queries below.
 */
const PURCHASES_COUNT =
  `(SELECT count(*)::text FROM "Purchase" p ` +
  `WHERE p.tenant_id = $1 AND p."supplierId" = s.id) ` +
  `AS "purchasesCount"`;

const PAYMENT_COLUMNS = [
  'tenant_id AS "tenantId"',
  'id',
  '"supplierId"',
  'amount::text AS amount',
  `("paidAt" AT TIME ZONE 'UTC') AS "paidAt"`,
  '"paymentMethod"',
  '"accountId"',
  'reference',
  'notes',
  '"journalEntryId"',
  '"reversalJournalEntryId"',
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
].join(', ');

const INVOICE_COLUMNS = [
  'tenant_id AS "tenantId"',
  'id',
  '"paymentId"',
  '"invoiceNo"',
].join(', ');

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from a
  // fake or a future driver change — normalise so callers always get
  // the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

/**
 * Exact decimal string -> Prisma.Decimal (see money note in the
 * header). A value that is already a Prisma.Decimal passes through;
 * anything else (number included) is a contract breach and throws
 * rather than silently routing money through a float.
 */
export function toPrismaDecimal(value: unknown): Prisma.Decimal {
  if (value instanceof Prisma.Decimal) return value;
  if (typeof value !== 'string') {
    throw new Error(
      `Expected DECIMAL wire value as string, got ${typeof value}; ` +
        'refusing to map money through a non-string value',
    );
  }
  return new Prisma.Decimal(value);
}

/** Map one raw tx.query row to the exact Prisma Supplier row shape. */
export function mapSupplierRow(row: Record<string, unknown>): SupplierRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    name: row.name as string,
    slug: row.slug as string,
    contactPerson: row.contactPerson as string | null,
    email: row.email as string | null,
    phone: row.phone as string | null,
    address: row.address as string | null,
    city: row.city as string | null,
    country: row.country as string,
    taxId: row.taxId as string | null,
    paymentTerms: row.paymentTerms as string | null,
    notes: row.notes as string | null,
    isActive: row.isActive as boolean,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
    totalPurchases: toPrismaDecimal(row.totalPurchases),
    totalPaid: toPrismaDecimal(row.totalPaid),
    balance: toPrismaDecimal(row.balance),
  };
}

function mapSupplierWithCountRow(
  row: Record<string, unknown>,
): SupplierWithCountRow {
  return {
    ...mapSupplierRow(row),
    _count: { purchases: Number(row.purchasesCount ?? 0) },
  };
}

/** Map one raw row to the exact Prisma SupplierPaymentInvoice shape. */
export function mapSupplierPaymentInvoiceRow(
  row: Record<string, unknown>,
): SupplierPaymentInvoiceRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    paymentId: row.paymentId as string,
    invoiceNo: row.invoiceNo as string,
  };
}

/** Map one raw row + its invoices to the Prisma SupplierPayment shape. */
export function mapSupplierPaymentRow(
  row: Record<string, unknown>,
  invoices: SupplierPaymentInvoiceRow[],
): SupplierPaymentRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    supplierId: row.supplierId as string,
    amount: toPrismaDecimal(row.amount),
    paidAt: toDate(row.paidAt),
    paymentMethod: row.paymentMethod as string | null,
    accountId: row.accountId as string | null,
    reference: row.reference as string | null,
    notes: row.notes as string | null,
    journalEntryId: row.journalEntryId as string | null,
    reversalJournalEntryId: row.reversalJournalEntryId as string | null,
    createdAt: toDate(row.createdAt),
    invoices,
  };
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505') {
    throw codedError(
      'P2002',
      'Unique constraint failed (Supplier tenant/slug)',
      err,
    );
  }
  if (code === '23503') {
    throw codedError('P2003', 'Foreign key constraint failed (Supplier)', err);
  }
  throw err;
}

/** CRUD fields only — money columns deliberately absent (header). */
export interface SupplierWriteInput {
  name?: string;
  slug?: string;
  contactPerson?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  city?: string | null;
  country?: string;
  taxId?: string | null;
  paymentTerms?: string | null;
  notes?: string | null;
  isActive?: boolean;
}

export type CreateSupplierInput = SupplierWriteInput & {
  name: string;
  slug: string;
};

export class SuppliersDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Paginated list in one read-only tenant transaction. Mirrors the
   * Prisma findAll exactly: optional isActive filter (activeOnly),
   * _count.purchases, createdAt desc, same { data, meta } shape
   * (page/perPage already normalised by the service, identically on
   * both paths). Data + count run in one transaction (Prisma runs
   * them as two pooled queries; one snapshot can only be more
   * consistent). One deliberate deviation: `s.id DESC` tiebreaker
   * (skill: every list ordering gets a unique tiebreaker; brands
   * list shape) — it only orders rows whose createdAt ties, where
   * Prisma's order is unspecified, and keeps pagination stable
   * across pages.
   */
  async findAll(
    tenantId: string,
    activeOnly: boolean,
    page: number,
    perPage: number,
  ): Promise<{
    data: SupplierWithCountRow[];
    meta: { total: number; page: number; perPage: number; totalPages: number };
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['s.tenant_id = $1'];
        if (activeOnly) {
          params.push(true);
          where.push(`s."isActive" = $${params.length}`);
        }
        const whereSql = where.join(' AND ');

        const rows = await tx.query(
          `SELECT ${SUPPLIER_COLUMNS}, ${PURCHASES_COUNT} ` +
            `FROM "Supplier" s WHERE ${whereSql} ` +
            `ORDER BY s."createdAt" DESC, s.id DESC ` +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, perPage, (page - 1) * perPage],
        );

        // count(*) is bigint; ::text pins the wire type and Number()
        // restores the JS number Prisma's count returns (exact to
        // 2^53, far beyond any supplier count).
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "Supplier" s ` +
            `WHERE ${whereSql}`,
          params,
        );
        const total = Number(countRows[0]?.total ?? 0);

        return {
          data: rows.map(mapSupplierWithCountRow),
          meta: {
            total,
            page,
            perPage,
            totalPages: Math.ceil(total / perPage),
          },
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * Single supplier by id within the tenant, with _count.purchases
   * and the latest 10 payments (createdAt desc, `id DESC` tiebreaker
   * inside previously-unspecified tie order — brands deviation),
   * each with its invoices (Prisma specifies no invoice order;
   * `id ASC` pins a deterministic one, employees nested precedent),
   * or null (service throws the identical 404). Wrong-tenant id =
   * null, never an existence leak. Nested queries run only when the
   * supplier exists, all in one read-only transaction; invoices for
   * the (<=10) payments load in one bound-array query, grouped in
   * memory preserving payment order — never one query per payment.
   */
  async findOne(
    tenantId: string,
    id: string,
  ): Promise<SupplierDetailRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${SUPPLIER_COLUMNS}, ${PURCHASES_COUNT} ` +
            `FROM "Supplier" s ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (rows.length === 0) return null;

        const paymentRows = await tx.query(
          `SELECT ${PAYMENT_COLUMNS} FROM "SupplierPayment" ` +
            `WHERE tenant_id = $1 AND "supplierId" = $2 ` +
            `ORDER BY "createdAt" DESC, id DESC LIMIT 10`,
          [tenantId, id],
        );

        const invoicesByPayment = new Map<
          string,
          SupplierPaymentInvoiceRow[]
        >();
        if (paymentRows.length > 0) {
          const invoiceRows = await tx.query(
            `SELECT ${INVOICE_COLUMNS} FROM "SupplierPaymentInvoice" ` +
              `WHERE tenant_id = $1 AND "paymentId" = ANY($2) ` +
              `ORDER BY id ASC`,
            [tenantId, paymentRows.map((row) => row.id as string)],
          );
          for (const invoiceRow of invoiceRows) {
            const invoice = mapSupplierPaymentInvoiceRow(invoiceRow);
            const list = invoicesByPayment.get(invoice.paymentId);
            if (list) {
              list.push(invoice);
            } else {
              invoicesByPayment.set(invoice.paymentId, [invoice]);
            }
          }
        }

        return {
          ...mapSupplierWithCountRow(rows[0]),
          payments: paymentRows.map((row) =>
            mapSupplierPaymentRow(
              row,
              invoicesByPayment.get(row.id as string) ?? [],
            ),
          ),
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * getPayments (packet14-E): supplier existence + paginated payments
   * with invoices + count, one read-only tx. Null = supplier missing
   * (service throws identical 404). Payment order createdAt desc +
   * id DESC tiebreaker; invoices id ASC (findOne precedent).
   */
  async getPayments(
    tenantId: string,
    supplierId: string,
    page: number,
    perPage: number,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const supplierRows = await tx.query(
          `SELECT id FROM "Supplier" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, supplierId],
        );
        if (supplierRows.length === 0) return null;
        const paymentRows = await tx.query(
          `SELECT ${PAYMENT_COLUMNS} FROM "SupplierPayment" ` +
            `WHERE tenant_id = $1 AND "supplierId" = $2 ` +
            `ORDER BY "createdAt" DESC, id DESC LIMIT $3 OFFSET $4`,
          [tenantId, supplierId, perPage, (page - 1) * perPage],
        );
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "SupplierPayment" ` +
            `WHERE tenant_id = $1 AND "supplierId" = $2`,
          [tenantId, supplierId],
        );
        const total = Number(countRows[0]?.total ?? 0);
        const invoicesByPayment = new Map<
          string,
          SupplierPaymentInvoiceRow[]
        >();
        if (paymentRows.length > 0) {
          const invoiceRows = await tx.query(
            `SELECT ${INVOICE_COLUMNS} FROM "SupplierPaymentInvoice" ` +
              `WHERE tenant_id = $1 AND "paymentId" = ANY($2) ORDER BY id ASC`,
            [tenantId, paymentRows.map((row) => row.id as string)],
          );
          for (const invoiceRow of invoiceRows) {
            const invoice = mapSupplierPaymentInvoiceRow(invoiceRow);
            const list = invoicesByPayment.get(invoice.paymentId);
            if (list) list.push(invoice);
            else invoicesByPayment.set(invoice.paymentId, [invoice]);
          }
        }
        return {
          data: paymentRows.map((row) =>
            mapSupplierPaymentRow(
              row,
              invoicesByPayment.get(row.id as string) ?? [],
            ),
          ),
          meta: {
            total,
            page,
            perPage,
            totalPages: Math.ceil(total / perPage),
          },
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * getPayment (packet14-E): payment + invoices + supplier
   * {id,name,slug}, or null (identical 404). Include key order
   * invoices then supplier, as Prisma returns.
   */
  async getPayment(tenantId: string, paymentId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT p.tenant_id AS "tenantId", p.id, p."supplierId", ` +
            `p.amount::text AS amount, ` +
            `(p."paidAt" AT TIME ZONE 'UTC') AS "paidAt", ` +
            `p."paymentMethod", p."accountId", p.reference, p.notes, ` +
            `p."journalEntryId", p."reversalJournalEntryId", ` +
            `(p."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `s.id AS "supplier__id", s.name AS "supplier__name", ` +
            `s.slug AS "supplier__slug" ` +
            `FROM "SupplierPayment" p ` +
            `JOIN "Supplier" s ON s.id = p."supplierId" AND s.tenant_id = $1 ` +
            `WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
          [tenantId, paymentId],
        );
        if (rows.length === 0) return null;
        const invoiceRows = await tx.query(
          `SELECT ${INVOICE_COLUMNS} FROM "SupplierPaymentInvoice" ` +
            `WHERE tenant_id = $1 AND "paymentId" = $2 ORDER BY id ASC`,
          [tenantId, paymentId],
        );
        const row = rows[0];
        return {
          ...mapSupplierPaymentRow(
            row,
            invoiceRows.map(mapSupplierPaymentInvoiceRow),
          ),
          supplier: {
            id: row['supplier__id'] as string,
            name: row['supplier__name'] as string,
            slug: row['supplier__slug'] as string,
          },
        };
      },
      READ_OPTIONS,
    );
  }

  /** create leg: slug pre-check + INSERT (money defaults), one tx. */
  async create(
    tenantId: string,
    input: CreateSupplierInput,
  ): Promise<SupplierRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const existing = await tx.query(
          `SELECT s.id FROM "Supplier" s ` +
            `WHERE s.tenant_id = $1 AND s.slug = $2 LIMIT 1`,
          [tenantId, input.slug],
        );
        if (existing.length > 0) {
          throw new ConflictException('Supplier with this slug already exists');
        }
        try {
          const rows = await tx.query(
            `INSERT INTO "Supplier" AS s ` +
              `(tenant_id, id, name, slug, "contactPerson", email, ` +
              `phone, address, city, country, "taxId", ` +
              `"paymentTerms", notes, "isActive", "createdAt", ` +
              `"updatedAt") ` +
              `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, ` +
              `$11, $12, $13, $14, ${NOW_UTC}, ${NOW_UTC}) ` +
              `RETURNING ${SUPPLIER_COLUMNS}`,
            [
              tenantId,
              randomUUID(),
              input.name,
              input.slug,
              input.contactPerson ?? null,
              input.email ?? null,
              input.phone ?? null,
              input.address ?? null,
              input.city ?? null,
              input.country ?? 'Bangladesh',
              input.taxId ?? null,
              input.paymentTerms ?? null,
              input.notes ?? null,
              input.isActive ?? true,
            ],
          );
          return mapSupplierRow(rows[0]);
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** update leg: existence (P2025) -> slug conflict -> UPDATE. */
  async update(
    tenantId: string,
    id: string,
    input: SupplierWriteInput,
  ): Promise<SupplierRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT s.id FROM "Supplier" s ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0) {
          throw codedError('P2025', 'Record to update not found (Supplier)');
        }
        if (input.slug) {
          const existing = await tx.query(
            `SELECT s.id FROM "Supplier" s ` +
              `WHERE s.tenant_id = $1 AND s.slug = $2 LIMIT 1`,
            [tenantId, input.slug],
          );
          if (existing.length > 0 && existing[0].id !== id) {
            throw new ConflictException(
              'Supplier with this slug already exists',
            );
          }
        }
        const sets: string[] = [];
        const params: unknown[] = [tenantId, id];
        const fields: Array<[keyof SupplierWriteInput, string]> = [
          ['name', 'name'],
          ['slug', 'slug'],
          ['contactPerson', '"contactPerson"'],
          ['email', 'email'],
          ['phone', 'phone'],
          ['address', 'address'],
          ['city', 'city'],
          ['country', 'country'],
          ['taxId', '"taxId"'],
          ['paymentTerms', '"paymentTerms"'],
          ['notes', 'notes'],
          ['isActive', '"isActive"'],
        ];
        for (const [key, column] of fields) {
          if (input[key] !== undefined) {
            params.push(input[key]);
            sets.push(`${column} = $${params.length}`);
          }
        }
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        try {
          const rows = await tx.query(
            `UPDATE "Supplier" AS s SET ${sets.join(', ')} ` +
              `WHERE s.tenant_id = $1 AND s.id = $2 ` +
              `RETURNING ${SUPPLIER_COLUMNS}`,
            params,
          );
          if (rows.length === 0) {
            throw codedError('P2025', 'Record to update not found (Supplier)');
          }
          return mapSupplierRow(rows[0]);
        } catch (err) {
          if ((err as { code?: string })?.code === 'P2025') throw err;
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * remove leg: existence (P2025) -> purchase count guard (exact
   * message) -> DELETE ... RETURNING row, one tx. A supplier with
   * payments but no purchases hits the FK RESTRICT -> P2003 raw,
   * as on Prisma.
   */
  async remove(tenantId: string, id: string): Promise<SupplierRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT s.id FROM "Supplier" s ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0) {
          throw codedError('P2025', 'Record to delete not found (Supplier)');
        }
        const counts = await tx.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM "Purchase" p ` +
            `WHERE p.tenant_id = $1 AND p."supplierId" = $2`,
          [tenantId, id],
        );
        if (counts[0].count > 0) {
          throw new ConflictException(
            `Cannot delete supplier with ${counts[0].count} associated ` +
              `purchase(s). Remove purchase associations first.`,
          );
        }
        try {
          const rows = await tx.query(
            `DELETE FROM "Supplier" AS s ` +
              `WHERE s.tenant_id = $1 AND s.id = $2 ` +
              `RETURNING ${SUPPLIER_COLUMNS}`,
            [tenantId, id],
          );
          if (rows.length === 0) {
            throw codedError('P2025', 'Record to delete not found (Supplier)');
          }
          return mapSupplierRow(rows[0]);
        } catch (err) {
          if ((err as { code?: string })?.code === 'P2025') throw err;
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }
}
