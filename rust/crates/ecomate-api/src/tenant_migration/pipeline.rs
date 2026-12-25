//! Catalog / COPY data plane (Node migration-data-plane.service.ts
//! + tenant-backup/catalog.ts classification, MIGRATION-COVERAGE.md;
//!   SPEC §4/§7.3/§10/§11/§12 where Node evidence is silent).
//!
//! Invariants:
//! - Catalog is derived from pg_catalog (tenant_id uuid tables
//!   under FORCE RLS), never hand-listed; preserve/clear/exclude
//!   classes come from repo classification.
//! - Export reads inside one REPEATABLE READ READ ONLY
//!   transaction on the tenant-role session, COPY text per table.
//! - Import validates manifest <-> segments <-> target catalog
//!   completely (checksums, row counts, field counts via tenant
//!   rewrite, FK orderability) BEFORE any mutation; apply is a
//!   single transaction, so any failure rolls the tenant back
//!   untouched. Replace deletes clear + migration tables
//!   child-first and inserts parent-first (FK topological
//!   order); merge COPYs into a temp staging table and inserts
//!   ON CONFLICT DO NOTHING (Node merge leg).
//! - Media/file segments have no evidenced storage mapping on
//!   this side yet: they conditional-501 before mutation rather
//!   than being silently dropped. Export therefore carries
//!   tables only and says so in the manifest (`files: []`).

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use ecomate_core::error::HttpError;
use ecomate_domain::migration::{
    BundleSegment, DeltaChange, DeltaEntry, DeltaOp, Manifest, ManifestSource, ManifestTable, Mode,
    PROTOCOL_VERSION, SegmentKind, collapse_delta, delta_key, encode_bundle,
    rewrite_copy_body_tenant, rules, sha256_hex,
};
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use super::crypto;
use super::dto::ApiError;
use super::repo;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum TableClass {
    Migration,
    Preserve,
    Clear,
    Exclude,
}

#[derive(Debug, Clone)]
pub(super) struct Column {
    pub name: String,
    pub type_name: String,
    pub not_null: bool,
}

#[derive(Debug, Clone)]
pub(super) struct CatalogTable {
    pub name: String,
    pub class: TableClass,
    pub columns: Vec<Column>,
    pub pk: Vec<String>,
}

impl CatalogTable {
    fn column_names(&self) -> Vec<&str> {
        self.columns.iter().map(|c| c.name.as_str()).collect()
    }
    fn quoted_columns(&self) -> String {
        self.columns
            .iter()
            .map(|c| repo::quote_ident(&c.name))
            .collect::<Vec<_>>()
            .join(", ")
    }
}

#[derive(Debug, Default)]
pub(super) struct Catalog {
    pub tables: Vec<CatalogTable>,
    /// (child, parent) FK edges among tenant tables.
    pub fk_edges: Vec<(String, String)>,
}

impl Catalog {
    pub(super) fn table(&self, name: &str) -> Option<&CatalogTable> {
        self.tables.iter().find(|t| t.name == name)
    }
    fn names(&self, class: TableClass) -> Vec<String> {
        self.tables
            .iter()
            .filter(|t| t.class == class)
            .map(|t| t.name.clone())
            .collect()
    }
    /// SPEC §7.2 fingerprint: sha256 over sorted
    /// (table, column, type, nullable) lines, migration tables.
    pub(super) fn schema_fingerprint(&self) -> String {
        let mut lines: Vec<String> = Vec::new();
        for table in self
            .tables
            .iter()
            .filter(|t| t.class == TableClass::Migration)
        {
            for col in &table.columns {
                lines.push(format!(
                    "{}|{}|{}|{}",
                    table.name,
                    col.name,
                    col.type_name,
                    if col.not_null { "notnull" } else { "nullable" }
                ));
            }
        }
        lines.sort();
        sha256_hex(lines.join("\n").as_bytes())
    }
}

fn classify(name: &str) -> TableClass {
    if repo::is_migration_table(name) {
        TableClass::Migration
    } else if repo::is_preserve_table(name) {
        TableClass::Preserve
    } else if repo::is_clear_table(name) {
        TableClass::Clear
    } else {
        TableClass::Exclude
    }
}

/// Full tenant catalog. Tenant tables without FORCE RLS abort
/// with Node's message (same gate as repo::delta_tables).
pub(super) async fn catalog(conn: &mut PgConnection) -> Result<Catalog, ApiError> {
    let rows: Vec<(String, bool, bool)> = sqlx::query_as(
        r#"SELECT c.relname, c.relforcerowsecurity, c.relrowsecurity
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind = 'r'
             AND EXISTS (SELECT 1 FROM pg_attribute a
                          WHERE a.attrelid = c.oid AND a.attname = 'tenant_id'
                            AND a.atttypid = 'uuid'::regtype
                            AND a.attnum > 0 AND NOT a.attisdropped)
           ORDER BY c.relname"#,
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let mut unsafe_tables: Vec<String> = Vec::new();
    let mut tables: Vec<CatalogTable> = Vec::new();
    for (name, force_rls, rls_enabled) in rows {
        if !rls_enabled || !force_rls {
            unsafe_tables.push(name);
            continue;
        }
        tables.push(CatalogTable {
            class: classify(&name),
            name,
            columns: Vec::new(),
            pk: Vec::new(),
        });
    }
    if !unsafe_tables.is_empty() {
        unsafe_tables.sort();
        return Err(ApiError(HttpError::plain(
            500,
            format!(
                "Tenant backup refused: tenant tables without FORCE ROW LEVEL SECURITY: {}",
                unsafe_tables.join(", ")
            ),
        )));
    }
    // Columns in attnum order; generated columns cannot be COPY
    // targets and are excluded from both directions.
    let col_rows: Vec<(String, String, String, bool)> = sqlx::query_as(
        r#"SELECT c.relname, a.attname,
                  format_type(a.atttypid, a.atttypmod), a.attnotnull
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_attribute a ON a.attrelid = c.oid
           WHERE n.nspname = 'public' AND c.relkind = 'r'
             AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
           ORDER BY c.relname, a.attnum"#,
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let by_name: HashMap<String, usize> = tables
        .iter()
        .enumerate()
        .map(|(i, t)| (t.name.clone(), i))
        .collect();
    for (table, name, type_name, not_null) in col_rows {
        if let Some(&i) = by_name.get(&table) {
            tables[i].columns.push(Column {
                name,
                type_name,
                not_null,
            });
        }
    }
    let pk_rows: Vec<(String, String)> = sqlx::query_as(
        r#"SELECT c.relname, a.attname
           FROM pg_index i
           JOIN pg_class c ON c.oid = i.indrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
           JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
           WHERE n.nspname = 'public' AND i.indisprimary
           ORDER BY c.relname, k.ord"#,
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    for (table, col) in pk_rows {
        if let Some(&i) = by_name.get(&table) {
            tables[i].pk.push(col);
        }
    }
    let fk_edges: Vec<(String, String)> = sqlx::query_as(
        r#"SELECT child.relname, parent.relname
           FROM pg_constraint con
           JOIN pg_class child ON child.oid = con.conrelid
           JOIN pg_class parent ON parent.oid = con.confrelid
           JOIN pg_namespace n ON n.oid = child.relnamespace
           WHERE n.nspname = 'public' AND con.contype = 'f'"#,
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let known: HashSet<&str> = tables.iter().map(|t| t.name.as_str()).collect();
    let fk_edges = fk_edges
        .into_iter()
        .filter(|(child, parent)| {
            child != parent && known.contains(child.as_str()) && known.contains(parent.as_str())
        })
        .collect();
    Ok(Catalog { tables, fk_edges })
}

/// Parent-first topological order over `subset` (alphabetical
/// tiebreak, deterministic). None = FK cycle: caller must
/// conditional-501 before mutating, never guess an order.
pub(super) fn topo_order(catalog: &Catalog, subset: &[String]) -> Option<Vec<String>> {
    let in_set: BTreeSet<&str> = subset.iter().map(String::as_str).collect();
    // deps[child] = parents that must come first.
    let mut deps: BTreeMap<&str, BTreeSet<&str>> =
        in_set.iter().map(|n| (*n, BTreeSet::new())).collect();
    for (child, parent) in &catalog.fk_edges {
        if in_set.contains(parent.as_str())
            && let Some(d) = deps.get_mut(child.as_str())
        {
            d.insert(parent.as_str());
        }
    }
    let mut order: Vec<String> = Vec::with_capacity(subset.len());
    let mut done: BTreeSet<&str> = BTreeSet::new();
    while order.len() < in_set.len() {
        let next = deps
            .iter()
            .find(|(name, d)| !done.contains(*name) && d.iter().all(|p| done.contains(p)))
            .map(|(name, _)| *name);
        let name = next?;
        done.insert(name);
        order.push(name.to_string());
    }
    Some(order)
}

/// Conservative secret-bearing flag for the manifest: any
/// secret-shaped column name marks the table. Node's exact
/// classification list is not in evidence; over-marking is the
/// safe direction (segment is encrypted either way).
fn contains_secrets(table: &CatalogTable) -> bool {
    const MARKERS: [&str; 8] = [
        "secret",
        "password",
        "token",
        "apikey",
        "api_key",
        "credential",
        "privatekey",
        "private_key",
    ];
    table.columns.iter().any(|c| {
        let lower = c.name.to_ascii_lowercase();
        MARKERS.iter().any(|m| lower.contains(m))
    })
}

fn copy_rows(body: &[u8]) -> u64 {
    // COPY text escapes embedded newlines, so raw \n = row ends.
    body.iter().filter(|b| **b == b'\n').count() as u64
}

async fn copy_out(conn: &mut PgConnection, statement: &str) -> Result<Vec<u8>, ApiError> {
    use futures_core::Stream as _;
    let mut stream = conn.copy_out_raw(statement).await.map_err(repo::db_err)?;
    let mut out: Vec<u8> = Vec::new();
    loop {
        let item = std::future::poll_fn(|cx| std::pin::Pin::new(&mut stream).poll_next(cx)).await;
        match item {
            Some(Ok(chunk)) => out.extend_from_slice(&chunk),
            Some(Err(e)) => return Err(repo::db_err(e)),
            None => break,
        }
    }
    Ok(out)
}

async fn exec(conn: &mut PgConnection, sql: &str) -> Result<(), ApiError> {
    sqlx::query(sqlx::AssertSqlSafe(sql))
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    Ok(())
}

/// Export every migration table as COPY segments + manifest
/// table entries, one repeatable-read snapshot. Returns
/// (segments, manifest tables, watermark).
pub(super) async fn export_tables(
    conn: &mut PgConnection,
    t: Uuid,
    catalog: &Catalog,
) -> Result<(Vec<BundleSegment>, Vec<ManifestTable>, String), ApiError> {
    exec(conn, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY").await?;
    let result = export_tables_inner(conn, t, catalog).await;
    // Read-only tx: COMMIT/ROLLBACK either way ends it; a failed
    // export must not leave the session inside a transaction.
    let end = if result.is_ok() { "COMMIT" } else { "ROLLBACK" };
    let _ = exec(conn, end).await;
    result
}

async fn export_tables_inner(
    conn: &mut PgConnection,
    t: Uuid,
    catalog: &Catalog,
) -> Result<(Vec<BundleSegment>, Vec<ManifestTable>, String), ApiError> {
    let wm: (i64,) = sqlx::query_as(
        r#"SELECT COALESCE(MAX(seq), 0)::bigint
           FROM "TenantMigrationChangeLog" WHERE tenant_id = $1"#,
    )
    .bind(t)
    .fetch_one(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let mut segments = Vec::new();
    let mut manifest_tables = Vec::new();
    for table in catalog
        .tables
        .iter()
        .filter(|x| x.class == TableClass::Migration)
    {
        // t is a Uuid (validated type), safe as a literal; COPY
        // statements cannot bind parameters.
        let statement = format!(
            "COPY (SELECT {} FROM public.{} WHERE tenant_id = '{}') TO STDOUT",
            table.quoted_columns(),
            repo::quote_ident(&table.name),
            t
        );
        let body = copy_out(conn, &statement).await?;
        manifest_tables.push(ManifestTable {
            name: table.name.clone(),
            rows: copy_rows(&body),
            bytes: body.len() as u64,
            sha256: sha256_hex(&body),
            contains_secrets: contains_secrets(table),
        });
        segments.push(BundleSegment {
            kind: SegmentKind::Table,
            name: table.name.clone(),
            body,
        });
    }
    Ok((segments, manifest_tables, wm.0.to_string()))
}

fn iso_now_millis() -> String {
    let now = time::OffsetDateTime::now_utc();
    let base = now
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default();
    // Node toISOString(): millis + Z. Rfc3339 here has no
    // fractional part for whole seconds; normalize both shapes.
    match base.strip_suffix('Z') {
        Some(stripped) if !stripped.contains('.') => {
            format!("{stripped}.{:03}Z", now.millisecond())
        }
        _ => base,
    }
}

/// Build + seal a full table package for this tenant (export
/// and pre-import snapshot share this leg; only the passphrase
/// differs — user passphrase vs archive key).
pub(super) async fn build_package(
    conn: &mut PgConnection,
    t: Uuid,
    catalog: &Catalog,
    mode: Mode,
    passphrase: &str,
) -> Result<(Vec<u8>, Manifest), ApiError> {
    let (segments, tables, watermark) = export_tables(conn, t, catalog).await?;
    let manifest = Manifest {
        protocol_version: PROTOCOL_VERSION,
        package_id: Uuid::new_v4().to_string(),
        created_at: iso_now_millis(),
        source: ManifestSource {
            kind: ecomate_domain::migration::SourceKind::Multi,
            store_ref: t.to_string(),
            slug: None,
            name: None,
            schema_fingerprint: catalog.schema_fingerprint(),
            app_version: None,
        },
        mode,
        watermark,
        tables,
        // Media/redirect legs have no evidenced storage mapping
        // yet; the manifest truthfully lists none (see module
        // doc) instead of claiming files that are not inside.
        files: vec![],
        redirects: vec![],
        reconnect_checklist: rules::default_reconnect_checklist(),
        manifest_sha256: String::new(),
        extra: Default::default(),
    };
    let pkg = crypto::pack_package(&manifest, &encode_bundle(&segments), passphrase)?;
    Ok((pkg, manifest))
}

/// One validated table ready to apply (tenant already rewritten).
#[derive(Debug)]
pub(super) struct PreparedTable {
    pub name: String,
    pub rows: u64,
    pub body: Vec<u8>,
}

/// Validate manifest <-> segments <-> target catalog and
/// rewrite tenant_id. Pure: zero mutation. File segments and
/// FK cycles conditional-501 here, before anything is touched.
pub(super) fn validate_segments(
    manifest: &Manifest,
    segments: &[BundleSegment],
    catalog: &Catalog,
    target: Uuid,
) -> Result<Vec<PreparedTable>, ApiError> {
    let mut by_name: HashMap<&str, &BundleSegment> = HashMap::new();
    for segment in segments {
        match segment.kind {
            SegmentKind::File => {
                return Err(ApiError::not_implemented(
                    "tenant-migration media/file segment leg not yet ported: no evidenced storage mapping for package files in ecomate-api",
                ));
            }
            SegmentKind::Table => {
                if by_name.insert(segment.name.as_str(), segment).is_some() {
                    return Err(ApiError::bad(format!(
                        "Migration package has duplicate segment for table {}",
                        segment.name
                    )));
                }
            }
        }
    }
    if by_name.len() != manifest.tables.len() {
        return Err(ApiError::bad(
            "Migration package segments do not match manifest tables",
        ));
    }
    let mut prepared = Vec::with_capacity(manifest.tables.len());
    for entry in &manifest.tables {
        let segment = by_name.get(entry.name.as_str()).ok_or_else(|| {
            ApiError::bad(format!(
                "Migration package is missing segment for table {}",
                entry.name
            ))
        })?;
        let table = catalog
            .table(&entry.name)
            .filter(|x| x.class == TableClass::Migration)
            .ok_or_else(|| {
                ApiError::bad(format!(
                    "Migration package table {} is not a migration table on this tenant",
                    entry.name
                ))
            })?;
        if segment.body.len() as u64 != entry.bytes
            || sha256_hex(&segment.body) != entry.sha256
            || copy_rows(&segment.body) != entry.rows
        {
            return Err(ApiError::bad(format!(
                "Migration package segment {} does not match manifest checksum/count",
                entry.name
            )));
        }
        let (body, rows) =
            rewrite_copy_body_tenant(&segment.body, &table.column_names(), &target.to_string())
                .map_err(|e| ApiError::bad(e.to_string()))?;
        if rows != entry.rows {
            return Err(ApiError::bad(format!(
                "Migration package segment {} row count mismatch",
                entry.name
            )));
        }
        prepared.push(PreparedTable {
            name: entry.name.clone(),
            rows,
            body,
        });
    }
    // FK order must exist before we promise an apply.
    let names: Vec<String> = prepared.iter().map(|p| p.name.clone()).collect();
    if topo_order(catalog, &names).is_none() {
        return Err(ApiError::not_implemented(
            "tenant-migration apply leg not yet ported for FK-cyclic table graphs",
        ));
    }
    Ok(prepared)
}

async fn copy_in(conn: &mut PgConnection, statement: &str, body: &[u8]) -> Result<u64, ApiError> {
    let mut sink = conn.copy_in_raw(statement).await.map_err(repo::db_err)?;
    if !body.is_empty() {
        sink.send(body).await.map_err(repo::db_err)?;
    }
    sink.finish().await.map_err(repo::db_err)
}

/// Apply validated tables in ONE transaction. Replace: clear +
/// migration tables deleted child-first, package inserted
/// parent-first, counts verified before COMMIT. Merge: staging
/// COPY + INSERT ON CONFLICT DO NOTHING, target rows win.
/// Any error rolls back: the tenant is never half-migrated.
pub(super) async fn apply_tables(
    conn: &mut PgConnection,
    t: Uuid,
    catalog: &Catalog,
    prepared: &[PreparedTable],
    mode: Mode,
) -> Result<u64, ApiError> {
    let prepared_names: Vec<String> = prepared.iter().map(|p| p.name.clone()).collect();
    let insert_order = topo_order(catalog, &prepared_names).ok_or_else(|| {
        ApiError::not_implemented(
            "tenant-migration apply leg not yet ported for FK-cyclic table graphs",
        )
    })?;
    let by_name: HashMap<&str, &PreparedTable> =
        prepared.iter().map(|p| (p.name.as_str(), p)).collect();
    exec(conn, "BEGIN").await?;
    let result = apply_inner(conn, t, catalog, &by_name, &insert_order, mode).await;
    match &result {
        Ok(_) => {
            if let Err(e) = exec(conn, "COMMIT").await {
                let _ = exec(conn, "ROLLBACK").await;
                return Err(e);
            }
        }
        Err(_) => {
            let _ = exec(conn, "ROLLBACK").await;
        }
    }
    result
}

async fn apply_inner(
    conn: &mut PgConnection,
    t: Uuid,
    catalog: &Catalog,
    by_name: &HashMap<&str, &PreparedTable>,
    insert_order: &[String],
    mode: Mode,
) -> Result<u64, ApiError> {
    // Serialize against concurrent tenant writes for the apply.
    let mut lock_names = catalog.names(TableClass::Migration);
    if mode == Mode::Replace {
        lock_names.extend(catalog.names(TableClass::Clear));
    }
    lock_names.sort();
    lock_names.dedup();
    if !lock_names.is_empty() {
        let locks = lock_names
            .iter()
            .map(|n| format!("public.{}", repo::quote_ident(n)))
            .collect::<Vec<_>>()
            .join(", ");
        exec(
            conn,
            &format!("LOCK TABLE {locks} IN SHARE ROW EXCLUSIVE MODE"),
        )
        .await?;
    }
    if mode == Mode::Replace {
        // Delete child-first across clear + all migration tables
        // (target-only migration tables are replaced away too;
        // preserve tables are never touched).
        let mut delete_set = catalog.names(TableClass::Migration);
        delete_set.extend(catalog.names(TableClass::Clear));
        delete_set.sort();
        delete_set.dedup();
        let order = topo_order(catalog, &delete_set).ok_or_else(|| {
            ApiError::not_implemented(
                "tenant-migration apply leg not yet ported for FK-cyclic table graphs",
            )
        })?;
        for name in order.iter().rev() {
            sqlx::query(sqlx::AssertSqlSafe(
                format!(
                    "DELETE FROM public.{} WHERE tenant_id = $1",
                    repo::quote_ident(name)
                )
                .as_str(),
            ))
            .bind(t)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
        }
    }
    let mut total_rows: u64 = 0;
    for (i, name) in insert_order.iter().enumerate() {
        let (Some(table), Some(prep)) = (catalog.table(name), by_name.get(name.as_str())) else {
            continue;
        };
        total_rows += prep.rows;
        match mode {
            Mode::Replace => {
                let statement = format!(
                    "COPY public.{} ({}) FROM STDIN",
                    repo::quote_ident(name),
                    table.quoted_columns()
                );
                let copied = copy_in(conn, &statement, &prep.body).await?;
                if copied != prep.rows {
                    return Err(ApiError(HttpError::plain(
                        500,
                        format!("Migration import count mismatch for table {name}"),
                    )));
                }
                let count: (i64,) = sqlx::query_as(sqlx::AssertSqlSafe(
                    format!(
                        "SELECT COUNT(*)::bigint FROM public.{} WHERE tenant_id = $1",
                        repo::quote_ident(name)
                    )
                    .as_str(),
                ))
                .bind(t)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                if count.0 < 0 || count.0 as u64 != prep.rows {
                    return Err(ApiError(HttpError::plain(
                        500,
                        format!("Migration import verification failed for table {name}"),
                    )));
                }
            }
            Mode::Merge => {
                let stage = format!("mig_stage_{i}");
                exec(
                    conn,
                    &format!(
                        "CREATE TEMP TABLE {} (LIKE public.{} INCLUDING DEFAULTS) ON COMMIT DROP",
                        repo::quote_ident(&stage),
                        repo::quote_ident(name)
                    ),
                )
                .await?;
                let statement = format!(
                    "COPY {} ({}) FROM STDIN",
                    repo::quote_ident(&stage),
                    table.quoted_columns()
                );
                copy_in(conn, &statement, &prep.body).await?;
                exec(
                    conn,
                    &format!(
                        "INSERT INTO public.{} ({}) SELECT {} FROM {} ON CONFLICT DO NOTHING",
                        repo::quote_ident(name),
                        table.quoted_columns(),
                        table.quoted_columns(),
                        repo::quote_ident(&stage)
                    ),
                )
                .await?;
                exec(conn, &format!("DROP TABLE {}", repo::quote_ident(&stage))).await?;
            }
        }
    }
    Ok(total_rows)
}

/// Delta fetch read leg: change-log rows after `since`, collapsed
/// latest-wins, current COPY row per surviving non-delete.
/// Returns (changes, new watermark). The delta *package*
/// encoding is not in evidence (bundle kinds are table/file
/// only), so the handler conditional-501s after this real read
/// instead of inventing a wire format Node cannot apply.
pub(super) async fn delta_changes(
    conn: &mut PgConnection,
    t: Uuid,
    catalog: &Catalog,
    since: i64,
) -> Result<(Vec<DeltaChange>, i64), ApiError> {
    let rows: Vec<(i64, String, String, Value)> = sqlx::query_as(
        r#"SELECT seq, "tableName", op, pk
           FROM "TenantMigrationChangeLog"
           WHERE tenant_id = $1 AND seq > $2 ORDER BY seq"#,
    )
    .bind(t)
    .bind(since)
    .fetch_all(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let watermark = rows.last().map(|r| r.0).unwrap_or(since);
    let mut entries: Vec<DeltaEntry> = Vec::with_capacity(rows.len());
    // delta_key -> (table, pk json subset) for current-row fetch.
    let mut pk_json: HashMap<String, (String, Value)> = HashMap::new();
    for (_seq, table_name, op, pk) in &rows {
        let Some(table) = catalog
            .table(table_name)
            .filter(|x| x.class == TableClass::Migration)
        else {
            continue;
        };
        let op = match op.as_str() {
            "I" => DeltaOp::Insert,
            "U" => DeltaOp::Update,
            _ => DeltaOp::Delete,
        };
        let mut pk_fields: Vec<String> = Vec::with_capacity(table.pk.len());
        let mut subset = serde_json::Map::new();
        for col in &table.pk {
            let value = pk.get(col).cloned().unwrap_or(Value::Null);
            pk_fields.push(json_scalar_text(&value));
            subset.insert(col.clone(), value);
        }
        pk_json.insert(
            delta_key(table_name, &pk_fields),
            (table_name.clone(), Value::Object(subset)),
        );
        entries.push(DeltaEntry {
            table: table_name.clone(),
            op,
            pk: pk_fields,
        });
    }
    // Fetch current rows for collapsed survivors only.
    let collapsed_probe = collapse_delta(&entries, &HashMap::new());
    let mut current_rows: HashMap<String, String> = HashMap::new();
    for change in &collapsed_probe {
        if change.op == DeltaOp::Delete {
            continue;
        }
        let key = delta_key(&change.table, &change.pk);
        let Some((table_name, subset)) = pk_json.get(&key) else {
            continue;
        };
        let Some(table) = catalog.table(table_name) else {
            continue;
        };
        let mut conditions: Vec<String> = Vec::new();
        for col in &table.pk {
            let value = subset.get(col).cloned().unwrap_or(Value::Null);
            if value.is_null() {
                conditions.push(format!("{} IS NULL", repo::quote_ident(col)));
            } else {
                conditions.push(format!(
                    "{}::text = '{}'",
                    repo::quote_ident(col),
                    json_scalar_text(&value).replace('\'', "''")
                ));
            }
        }
        if conditions.is_empty() {
            continue;
        }
        let statement = format!(
            "COPY (SELECT {} FROM public.{} WHERE tenant_id = '{}' AND {}) TO STDOUT",
            table.quoted_columns(),
            repo::quote_ident(table_name),
            t,
            conditions.join(" AND ")
        );
        let body = copy_out(conn, &statement).await?;
        let text = String::from_utf8_lossy(&body);
        if let Some(line) = text.lines().next() {
            current_rows.insert(key, line.to_string());
        }
    }
    Ok((collapse_delta(&entries, &current_rows), watermark))
}

fn json_scalar_text(value: &Value) -> String {
    match value {
        Value::Null => "\\N".to_string(),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    fn table(name: &str, class: TableClass, cols: &[&str]) -> CatalogTable {
        CatalogTable {
            name: name.to_string(),
            class,
            columns: cols
                .iter()
                .map(|c| Column {
                    name: c.to_string(),
                    type_name: "text".to_string(),
                    not_null: *c == "id",
                })
                .collect(),
            pk: vec!["id".to_string()],
        }
    }

    fn catalog_fixture() -> Catalog {
        Catalog {
            tables: vec![
                table("Order", TableClass::Migration, &["id", "tenant_id"]),
                table(
                    "OrderItem",
                    TableClass::Migration,
                    &["id", "tenant_id", "orderId"],
                ),
                table(
                    "Product",
                    TableClass::Migration,
                    &["id", "tenant_id", "apiKey"],
                ),
                table("BackupJob", TableClass::Exclude, &["id", "tenant_id"]),
            ],
            fk_edges: vec![("OrderItem".to_string(), "Order".to_string())],
        }
    }

    fn manifest_fixture() -> Manifest {
        let entry = |name: &str, body: &[u8]| ManifestTable {
            name: name.to_string(),
            rows: copy_rows(body),
            bytes: body.len() as u64,
            sha256: sha256_hex(body),
            contains_secrets: false,
        };
        Manifest {
            protocol_version: 1,
            package_id: "pkg-1".to_string(),
            created_at: "2026-12-21T00:00:00.000Z".to_string(),
            source: ManifestSource {
                kind: ecomate_domain::migration::SourceKind::Multi,
                store_ref: "src".to_string(),
                slug: None,
                name: None,
                schema_fingerprint: "fp".to_string(),
                app_version: None,
            },
            mode: Mode::Replace,
            watermark: "0".to_string(),
            tables: vec![
                entry("Order", b"o1\tsrc\n"),
                entry("OrderItem", b"i1\tsrc\to1\n"),
                entry("Product", b"p1\tsrc\tkey\n"),
            ],
            files: vec![],
            redirects: vec![],
            reconnect_checklist: vec![],
            manifest_sha256: String::new(),
            extra: Default::default(),
        }
    }

    fn segments_fixture() -> Vec<BundleSegment> {
        vec![
            BundleSegment {
                kind: SegmentKind::Table,
                name: "Order".to_string(),
                body: b"o1\tsrc\n".to_vec(),
            },
            BundleSegment {
                kind: SegmentKind::Table,
                name: "OrderItem".to_string(),
                body: b"i1\tsrc\to1\n".to_vec(),
            },
            BundleSegment {
                kind: SegmentKind::Table,
                name: "Product".to_string(),
                body: b"p1\tsrc\tkey\n".to_vec(),
            },
        ]
    }

    #[test]
    fn topo_parent_first_and_cycle_none() {
        let catalog = catalog_fixture();
        let order = topo_order(
            &catalog,
            &[
                "OrderItem".to_string(),
                "Order".to_string(),
                "Product".to_string(),
            ],
        )
        .unwrap();
        assert!(
            order.iter().position(|n| n == "Order") < order.iter().position(|n| n == "OrderItem")
        );
        let mut cyclic = catalog_fixture();
        cyclic
            .fk_edges
            .push(("Order".to_string(), "OrderItem".to_string()));
        assert!(topo_order(&cyclic, &["Order".to_string(), "OrderItem".to_string()]).is_none());
    }

    #[test]
    fn validate_rewrites_tenant_and_checks_manifest() {
        let catalog = catalog_fixture();
        let target = Uuid::nil();
        let prepared =
            validate_segments(&manifest_fixture(), &segments_fixture(), &catalog, target).unwrap();
        assert_eq!(prepared.len(), 3);
        assert!(String::from_utf8_lossy(&prepared[0].body).contains(&target.to_string()));
        // Checksum drift vs manifest -> 400, nothing prepared.
        let mut bad = segments_fixture();
        bad[0].body = b"o2\tsrc\n".to_vec();
        let err = validate_segments(&manifest_fixture(), &bad, &catalog, target).unwrap_err();
        assert_eq!(err.0.status, 400);
        // Excluded table in package -> 400.
        let mut manifest = manifest_fixture();
        manifest.tables.push(ManifestTable {
            name: "BackupJob".to_string(),
            rows: 0,
            bytes: 0,
            sha256: sha256_hex(b""),
            contains_secrets: false,
        });
        let mut segments = segments_fixture();
        segments.push(BundleSegment {
            kind: SegmentKind::Table,
            name: "BackupJob".to_string(),
            body: vec![],
        });
        assert_eq!(
            validate_segments(&manifest, &segments, &catalog, target)
                .unwrap_err()
                .0
                .status,
            400
        );
    }

    #[test]
    fn file_segment_is_conditional_501_before_mutation() {
        let catalog = catalog_fixture();
        let mut segments = segments_fixture();
        segments.push(BundleSegment {
            kind: SegmentKind::File,
            name: "tenants/x/a.jpg".to_string(),
            body: vec![1, 2, 3],
        });
        let err =
            validate_segments(&manifest_fixture(), &segments, &catalog, Uuid::nil()).unwrap_err();
        assert_eq!(err.0.status, 501);
        assert!(err.0.message.as_str().unwrap().contains("media/file"));
    }

    #[test]
    fn fingerprint_and_secret_flag() {
        let catalog = catalog_fixture();
        let fp = catalog.schema_fingerprint();
        assert_eq!(fp.len(), 64);
        assert_eq!(fp, catalog_fixture().schema_fingerprint());
        assert!(contains_secrets(catalog.table("Product").unwrap()));
        assert!(!contains_secrets(catalog.table("Order").unwrap()));
        assert_eq!(copy_rows(b""), 0);
        assert_eq!(copy_rows(b"a\nb\n"), 2);
    }
}
