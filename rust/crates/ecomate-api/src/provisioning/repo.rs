//! Provisioning export SQL (Node tenant-data.service.ts).
//! Table names come only from the pg catalog tenant-scoped list and
//! are quote-escaped; values always bound.
use super::dto::{ApiError, topo_order};
use ecomate_core::error::HttpError;
use sqlx::PgConnection;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "provisioning query failed");
    ApiError(HttpError::internal())
}

pub(super) fn quote_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

pub(super) async fn table_order(conn: &mut PgConnection) -> Result<Vec<String>, ApiError> {
    let names: Vec<String> = sqlx::query_scalar(
        r#"SELECT c.relname FROM pg_class c
           JOIN pg_namespace n ON n.oid=c.relnamespace
           WHERE n.nspname='public' AND c.relkind='r'
             AND c.relname <> '_prisma_migrations'
             AND EXISTS (SELECT 1 FROM information_schema.columns col
               WHERE col.table_schema='public' AND col.table_name=c.relname
                 AND col.column_name='tenant_id')"#,
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    if names.is_empty() {
        return Ok(Vec::new());
    }
    let edges: Vec<(String, String)> = sqlx::query_as(
        r#"SELECT child.relname, parent.relname FROM pg_constraint con
           JOIN pg_class child ON child.oid=con.conrelid
           JOIN pg_class parent ON parent.oid=con.confrelid
           JOIN pg_namespace n ON n.oid=child.relnamespace
           WHERE con.contype='f' AND n.nspname='public'
             AND child.relname = ANY($1::text[])
             AND parent.relname = ANY($1::text[])
             AND child.relname <> parent.relname"#,
    )
    .bind(&names)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(topo_order(&names, &edges))
}
