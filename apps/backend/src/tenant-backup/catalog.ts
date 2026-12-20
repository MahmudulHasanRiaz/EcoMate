import { createHash } from 'crypto';
import type { Client } from 'pg';

/**
 * Tenant-backup table catalog — derived live from pg_catalog, never from a
 * hardcoded table list, so a new tenant table is backed up automatically
 * and a global (platform) table can never leak into a tenant archive.
 *
 * A table is tenant-owned iff it has a `tenant_id uuid` column. Tenant
 * tables MUST also have FORCE ROW LEVEL SECURITY: the export/restore
 * session runs as the non-bypass tenant role with `app.tenant_id` set,
 * and FORCE is what makes the policy bind even the table owner. A tenant
 * table without FORCE RLS aborts the backup (fail closed) instead of
 * silently exporting rows the policy would not have filtered.
 */

export type TableClass = 'export' | 'preserve' | 'clear';

export interface CatalogColumn {
  name: string;
  /** format_type() output, e.g. `text`, `timestamp(3) without time zone`. */
  type: string;
  notNull: boolean;
  generated: boolean;
  /** Single-column unique index/PK covers this column. */
  unique: boolean;
}

export interface CatalogForeignKey {
  name: string;
  columns: string[];
  refTable: string;
  refColumns: string[];
  /** Every FK column is nullable — the edge can be deferred to phase 2. */
  nullable: boolean;
}

export interface CatalogTable {
  name: string;
  columns: CatalogColumn[];
  primaryKey: string[];
  foreignKeys: CatalogForeignKey[];
  classification: TableClass;
  /** Columns whose values must never leave the platform (see below). */
  secretColumns: string[];
}

export interface TenantCatalog {
  /** Export tables in FK topological order (parents first). */
  exportTables: CatalogTable[];
  preserveTables: CatalogTable[];
  clearTables: CatalogTable[];
  /**
   * Nullable FK edges deferred during restore: rows are inserted with
   * these columns NULL, then fixed up from the staging copy once every
   * table is loaded. Covers self-references and FK cycles.
   */
  deferredEdges: Array<{ table: string; fk: CatalogForeignKey }>;
  fingerprint: string;
}

/**
 * Preserve: platform/audit/billing state that a restore must NOT rewind.
 * BackupJob itself (the restore would erase its own history + the safety
 * snapshot row), entitlement/usage metering, and append-only audit logs.
 * `SecurityEvent*` is prefix-matched (event + hourly/daily aggregates).
 */
export const PRESERVE_TABLES: ReadonlySet<string> = new Set([
  'BackupJob',
  'TenantEntitlementCache',
  'UsageCounter',
  'StorageDailyGauge',
  'SwuDailyCounter',
  'InboxAuditLog',
  'MarketingAuditLog',
  'AdminActivityLog',
]);
export const PRESERVE_PREFIXES = ['SecurityEvent'] as const;

/**
 * Clear-on-restore: ephemeral/derived state that must be wiped, not
 * restored — locks, outbox/dispatch queues (replaying them would re-fire
 * webhooks/conversions), caches, rollups (rebuilt), and live auth tokens.
 */
export const CLEAR_TABLES: ReadonlySet<string> = new Set([
  'PackingLock',
  'OrderEditLock',
  'TrackingOutbox',
  'TrackingDispatch',
  'CourierReportCache',
  'AnalyticsDailyRollup',
  'CourierAuthToken',
  'VerificationToken',
]);

/**
 * Secret columns, redacted on export. Nullable secrets export as NULL.
 * NOT NULL secrets export as a sentinel (unique ones get a per-row
 * sentinel so unique indexes still hold after restore); the tenant
 * re-enters credentials after a restore. `*Enc`/`*Encrypted` columns on
 * the listed tables are matched by suffix as well as by name so a newly
 * added encrypted column is redacted by default.
 */
export const SECRET_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  CourierCredentials: [
    'apiKey',
    'secretKey',
    'password',
    'clientSecret',
    'webhookSecret',
    'pathaoIntegrationSecret',
    'credentials',
  ],
  PaymentGateway: ['credentials'],
  CourierCredentialSet: [
    'credentialsEnc',
    'apiKeyEnc',
    'secretKeyEnc',
    'webhookSecretEnc',
  ],
  StoreCredential: ['credentialsEnc'],
  SmtpConfig: ['passwordEncrypted'],
  MarketingConnection: ['accessTokenEnc', 'refreshTokenEnc'],
  InboxChannelConnection: ['accessTokenEnc', 'refreshTokenEnc'],
  AttendanceDevice: ['credentialsEncrypted'],
  AuthSettings: ['clientSecret'],
  // Capability tokens: restoring them would resurrect old public links.
  Order: ['viewToken'],
  ProductFeedConfig: ['secureToken'],
  MarketingSession: ['sessionToken'],
};

const SECRET_SUFFIX_TABLES = new Set([
  'CourierCredentialSet',
  'StoreCredential',
  'SmtpConfig',
  'MarketingConnection',
  'InboxChannelConnection',
  'AttendanceDevice',
]);

export const REDACTED_SENTINEL_PREFIX = 'ecobak-redacted:';

export function secretColumnsFor(
  table: string,
  columns: CatalogColumn[],
): string[] {
  const named = new Set(SECRET_COLUMNS[table] ?? []);
  return columns
    .map((c) => c.name)
    .filter(
      (name) =>
        named.has(name) ||
        (SECRET_SUFFIX_TABLES.has(table) &&
          (name.endsWith('Enc') || name.endsWith('Encrypted'))),
    );
}

export function classifyTable(name: string): TableClass {
  if (
    PRESERVE_TABLES.has(name) ||
    PRESERVE_PREFIXES.some((p) => name.startsWith(p))
  ) {
    return 'preserve';
  }
  if (CLEAR_TABLES.has(name)) return 'clear';
  return 'export';
}

/** Columns that travel in the archive (generated columns recompute). */
export function exportColumns(table: CatalogTable): CatalogColumn[] {
  return table.columns.filter((c) => !c.generated);
}

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * SELECT expression for one exported column. Secrets become NULL when
 * nullable; NOT NULL secrets become '' (or a per-row unique sentinel
 * when the column is unique, derived from the PK so it is stable and
 * collision-free within the archive).
 */
export function exportExpression(
  table: CatalogTable,
  column: CatalogColumn,
): string {
  const ident = quoteIdent(column.name);
  if (!table.secretColumns.includes(column.name)) return ident;
  if (!column.notNull) return `NULL::${column.type} AS ${ident}`;
  if (column.unique) {
    const pk = table.primaryKey.length
      ? table.primaryKey.map((c) => `${quoteIdent(c)}::text`).join(` || '|' || `)
      : 'ctid::text';
    return `('${REDACTED_SENTINEL_PREFIX}' || md5(${pk}))::${column.type} AS ${ident}`;
  }
  const empty = /json/.test(column.type) ? `'{}'::${column.type}` : `''::${column.type}`;
  return `${empty} AS ${ident}`;
}

/**
 * COPY (SELECT …) for one table. The explicit tenant_id predicate is
 * defence-in-depth on top of RLS: even if a policy were misconfigured,
 * the export query itself can only select the one tenant's rows.
 */
export function exportCopySql(table: CatalogTable, tenantId: string): string {
  const cols = exportColumns(table)
    .map((c) => exportExpression(table, c))
    .join(', ');
  return (
    `COPY (SELECT ${cols} FROM public.${quoteIdent(table.name)} ` +
    `WHERE tenant_id = '${tenantId}'::uuid) TO STDOUT`
  );
}

/**
 * Split one COPY text-format line into raw fields. COPY escapes tab,
 * newline, carriage return and backslash inside values, so a raw tab is
 * always a separator and a raw newline always ends the row. `\N` is NULL.
 */
export function splitCopyLine(line: string): string[] {
  return line.split('\t');
}

export interface CopyValidationContext {
  table: CatalogTable;
  tenantId: string;
}

/**
 * Validate one exported COPY line before it is allowed into a restore:
 * exact column count, tenant_id must be the restoring tenant (a segment
 * smuggled from another tenant's archive is rejected row by row), and
 * secret columns must carry only NULL / empty / redacted-sentinel values
 * (a restore must never inject credentials).
 */
export function validateCopyLine(
  line: string,
  ctx: CopyValidationContext,
): void {
  const cols = exportColumns(ctx.table);
  const fields = splitCopyLine(line);
  if (fields.length !== cols.length) {
    throw new Error(
      `Restore validation: ${ctx.table.name} row has ${fields.length} fields, expected ${cols.length}`,
    );
  }
  for (let i = 0; i < cols.length; i++) {
    const col = cols[i];
    const value = fields[i];
    if (col.name === 'tenant_id') {
      if (value.toLowerCase() !== ctx.tenantId.toLowerCase()) {
        throw new Error(
          `Restore validation: ${ctx.table.name} row belongs to a different tenant`,
        );
      }
    } else if (ctx.table.secretColumns.includes(col.name)) {
      const ok =
        value === '\\N' ||
        value === '' ||
        value.startsWith(REDACTED_SENTINEL_PREFIX);
      if (!ok) {
        throw new Error(
          `Restore validation: ${ctx.table.name}.${col.name} carries a non-redacted secret`,
        );
      }
    }
  }
}

/**
 * Topological order (referenced tables first). Nullable FK edges that
 * participate in a cycle (or self-reference) are deferred instead of
 * blocking the sort; a cycle of only NOT NULL edges cannot be restored
 * without deferrable constraints and fails closed here, before any data
 * is touched.
 */
export function topoSort(tables: CatalogTable[]): {
  ordered: CatalogTable[];
  deferredEdges: TenantCatalog['deferredEdges'];
} {
  const byName = new Map(tables.map((t) => [t.name, t]));
  const deferredEdges: TenantCatalog['deferredEdges'] = [];
  const deferredKey = new Set<string>();

  // Self-referencing nullable FKs always defer (parent row may come later
  // in the same COPY stream).
  for (const table of tables) {
    for (const fk of table.foreignKeys) {
      if (fk.refTable === table.name && fk.nullable) {
        deferredEdges.push({ table: table.name, fk });
        deferredKey.add(`${table.name}:${fk.name}`);
      }
    }
  }

  const ordered: CatalogTable[] = [];
  const placed = new Set<string>();
  const remaining = new Map(tables.map((t) => [t.name, t]));

  const blockers = (table: CatalogTable): CatalogForeignKey[] =>
    table.foreignKeys.filter(
      (fk) =>
        fk.refTable !== table.name &&
        byName.has(fk.refTable) &&
        !placed.has(fk.refTable) &&
        !deferredKey.has(`${table.name}:${fk.name}`),
    );

  while (remaining.size > 0) {
    let progressed = false;
    for (const table of [...remaining.values()]) {
      if (blockers(table).length === 0) {
        ordered.push(table);
        placed.add(table.name);
        remaining.delete(table.name);
        progressed = true;
      }
    }
    if (progressed) continue;
    // Cycle: defer one nullable edge inside the remaining set and retry.
    let deferred = false;
    for (const table of remaining.values()) {
      const edge = blockers(table).find((fk) => fk.nullable);
      if (edge) {
        deferredEdges.push({ table: table.name, fk: edge });
        deferredKey.add(`${table.name}:${edge.name}`);
        deferred = true;
        break;
      }
    }
    if (!deferred) {
      throw new Error(
        `Tenant backup: non-nullable FK cycle among tables: ${[...remaining.keys()].join(', ')}`,
      );
    }
  }
  return { ordered, deferredEdges };
}

/** Stable hash of the catalog shape; restore refuses a mismatched schema. */
export function schemaFingerprint(tables: CatalogTable[]): string {
  const canonical = [...tables]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((t) => ({
      name: t.name,
      classification: t.classification,
      columns: exportColumns(t).map((c) => [c.name, c.type, c.notNull]),
      primaryKey: t.primaryKey,
      foreignKeys: t.foreignKeys
        .map((fk) => [fk.columns, fk.refTable, fk.refColumns])
        .sort(),
      secretColumns: [...t.secretColumns].sort(),
    }));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

interface RawTableRow {
  name: string;
  forceRls: boolean;
  rlsEnabled: boolean;
}
interface RawColumnRow {
  table_name: string;
  column_name: string;
  type: string;
  not_null: boolean;
  generated: boolean;
  is_tenant_id_uuid: boolean;
}
interface RawFkRow {
  table_name: string;
  constraint_name: string;
  columns: string[];
  ref_table: string;
  ref_columns: string[];
}
interface RawPkRow {
  table_name: string;
  columns: string[];
}
interface RawUniqueRow {
  table_name: string;
  column_name: string;
}

/**
 * Read the tenant catalog from pg_catalog on an already-connected client.
 * Global tables (no tenant_id uuid) are never returned. Tenant tables
 * without FORCE RLS abort with the offending names.
 */
export async function fetchCatalog(client: Client): Promise<TenantCatalog> {
  const tablesRes = await client.query<RawTableRow>(
    `SELECT c.relname AS name,
            c.relforcerowsecurity AS "forceRls",
            c.relrowsecurity AS "rlsEnabled"
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'`,
  );
  const colsRes = await client.query<RawColumnRow>(
    `SELECT c.relname AS table_name,
            a.attname AS column_name,
            format_type(a.atttypid, a.atttypmod) AS type,
            a.attnotnull AS not_null,
            (a.attgenerated <> '') AS generated,
            (a.attname = 'tenant_id' AND a.atttypid = 'uuid'::regtype) AS is_tenant_id_uuid
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE n.nspname = 'public' AND c.relkind = 'r'
        AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY c.relname, a.attnum`,
  );
  const fkRes = await client.query<RawFkRow>(
    `SELECT src.relname AS table_name,
            con.conname AS constraint_name,
            ARRAY(SELECT att.attname::text FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
                    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = k.attnum
                   ORDER BY k.ord) AS columns,
            ref.relname AS ref_table,
            ARRAY(SELECT att.attname::text FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
                    JOIN pg_attribute att ON att.attrelid = con.confrelid AND att.attnum = k.attnum
                   ORDER BY k.ord) AS ref_columns
       FROM pg_constraint con
       JOIN pg_class src ON src.oid = con.conrelid
       JOIN pg_class ref ON ref.oid = con.confrelid
       JOIN pg_namespace n ON n.oid = src.relnamespace
      WHERE con.contype = 'f' AND n.nspname = 'public'`,
  );
  const pkRes = await client.query<RawPkRow>(
    `SELECT c.relname AS table_name,
            ARRAY(SELECT att.attname::text FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
                    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = k.attnum
                   ORDER BY k.ord) AS columns
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE con.contype = 'p' AND n.nspname = 'public'`,
  );
  const uniqueRes = await client.query<RawUniqueRow>(
    `SELECT c.relname AS table_name, a.attname AS column_name
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = i.indkey[0]
      WHERE n.nspname = 'public' AND i.indisunique AND i.indnatts = 1
        AND i.indpred IS NULL`,
  );

  const colsByTable = new Map<string, RawColumnRow[]>();
  for (const row of colsRes.rows) {
    const list = colsByTable.get(row.table_name) ?? [];
    list.push(row);
    colsByTable.set(row.table_name, list);
  }
  const uniqueByTable = new Map<string, Set<string>>();
  for (const row of uniqueRes.rows) {
    const set = uniqueByTable.get(row.table_name) ?? new Set();
    set.add(row.column_name);
    uniqueByTable.set(row.table_name, set);
  }
  const pkByTable = new Map<string, string[]>(pkRes.rows.map((r) => [r.table_name, r.columns as string[]]));

  const tenantTables: CatalogTable[] = [];
  const unsafe: string[] = [];
  for (const raw of tablesRes.rows) {
    const rawCols = colsByTable.get(raw.name) ?? [];
    if (!rawCols.some((c) => c.is_tenant_id_uuid)) continue; // global table
    if (!raw.rlsEnabled || !raw.forceRls) {
      unsafe.push(raw.name);
      continue;
    }
    const columns: CatalogColumn[] = rawCols.map((c) => ({
      name: c.column_name,
      type: c.type,
      notNull: c.not_null,
      generated: c.generated,
      unique: uniqueByTable.get(raw.name)?.has(c.column_name) ?? false,
    }));
    tenantTables.push({
      name: raw.name,
      columns,
      primaryKey: pkByTable.get(raw.name) ?? [],
      foreignKeys: [],
      classification: classifyTable(raw.name),
      secretColumns: secretColumnsFor(raw.name, columns),
    });
  }
  if (unsafe.length > 0) {
    throw new Error(
      `Tenant backup refused: tenant tables without FORCE ROW LEVEL SECURITY: ${unsafe.sort().join(', ')}`,
    );
  }

  const byName = new Map(tenantTables.map((t) => [t.name, t]));
  for (const fk of fkRes.rows) {
    const table = byName.get(fk.table_name);
    if (!table) continue;
    const notNullByCol = new Map(table.columns.map((c) => [c.name, c.notNull]));
    table.foreignKeys.push({
      name: fk.constraint_name,
      columns: fk.columns,
      refTable: fk.ref_table,
      refColumns: fk.ref_columns,
      nullable: fk.columns.every((c) => notNullByCol.get(c) === false),
    });
  }

  const exportTablesAll = tenantTables.filter(
    (t) => t.classification === 'export',
  );
  const { ordered, deferredEdges } = topoSort(exportTablesAll);
  return {
    exportTables: ordered,
    preserveTables: tenantTables.filter((t) => t.classification === 'preserve'),
    clearTables: tenantTables.filter((t) => t.classification === 'clear'),
    deferredEdges,
    fingerprint: schemaFingerprint(tenantTables),
  };
}

/**
 * Sequence counters whose value must never move backwards on restore
 * (order/return/PO numbering, commission thresholds): the pre-restore
 * value is captured and merged back with GREATEST after the load.
 */
export const COUNTER_TABLES: ReadonlyArray<{
  table: string;
  valueColumn: string;
}> = [
  { table: 'OrderCounter', valueColumn: 'seq' },
  { table: 'ReturnCounter', valueColumn: 'seq' },
  { table: 'PurchaseCounter', valueColumn: 'seq' },
  { table: 'CommissionThresholdCounter', valueColumn: 'count' },
];

/**
 * Post-restore neutralisation: pending webhook/outbox work from the
 * backup era must not fire after restore. Statements are generated only
 * for tables/columns present in the live catalog.
 */
export function neutraliseStatements(catalog: TenantCatalog): string[] {
  const all = [
    ...catalog.exportTables,
    ...catalog.preserveTables,
    ...catalog.clearTables,
  ];
  const has = (table: string, column: string) =>
    all.some(
      (t) => t.name === table && t.columns.some((c) => c.name === column),
    );
  const statements: string[] = [];
  if (has('CourierWebhookEvent', 'status')) {
    statements.push(
      `UPDATE public."CourierWebhookEvent" SET status = 'DEAD', "lockedAt" = NULL, "lockedBy" = NULL ` +
        `WHERE tenant_id = current_setting('app.tenant_id')::uuid AND status IN ('PENDING', 'PROCESSING')`,
    );
  }
  if (has('StoreWebhookFailure', 'status')) {
    statements.push(
      `UPDATE public."StoreWebhookFailure" SET status = 'IGNORED' ` +
        `WHERE tenant_id = current_setting('app.tenant_id')::uuid AND status = 'OPEN'`,
    );
  }
  if (has('InboxWebhookEvent', 'processedAt')) {
    statements.push(
      `UPDATE public."InboxWebhookEvent" SET "processedAt" = now() ` +
        `WHERE tenant_id = current_setting('app.tenant_id')::uuid AND "processedAt" IS NULL`,
    );
  }
  return statements;
}
