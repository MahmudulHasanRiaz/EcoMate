//! Warehouse/bin/zone/rack/shelf handlers (Node warehouses
//! controller+service+drizzle repo, wave 21). Guards/messages
//! verbatim where Node pins them.
use super::dto::{ApiError, HandlerResult, WarehousesState};
use super::repo::{self, Col};
use crate::tenant_middleware::TenantContext;
use axum::{
    Json,
    extract::{Extension, Path, Query, State},
};
use ecomate_db::{AccessMode, TxOptions, with_tenant};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use uuid::Uuid;

pub(super) fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError::bad("Tenant context required"))
}
pub(super) fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}
pub(super) fn body(v: Value) -> Map<String, Value> {
    match v {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}
fn req(b: &Map<String, Value>, k: &str) -> Result<String, ApiError> {
    b.get(k)
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| ApiError::bad(format!("{k} should not be empty")))
}

const WH_COLS: &[Col] = &[
    ("name", "name", ""),
    ("slug", "slug", ""),
    ("type", "type", "::\"WarehouseType\""),
    ("address", "address", ""),
    ("city", "city", ""),
    ("country", "country", ""),
    ("phone", "phone", ""),
    ("email", "email", ""),
    ("logoUrl", "logoUrl", ""),
    ("hours", "hours", ""),
    ("isActive", "isActive", "::boolean"),
];
const BIN_COLS: &[Col] = &[
    ("warehouseId", "warehouseId", ""),
    ("code", "code", ""),
    ("zoneId", "zoneId", ""),
    ("rackId", "rackId", ""),
    ("shelfId", "shelfId", ""),
    ("isActive", "isActive", "::boolean"),
];
const ZONE_COLS: &[Col] = &[
    ("warehouseId", "warehouseId", ""),
    ("name", "name", ""),
    ("isActive", "isActive", "::boolean"),
];
const RACK_COLS: &[Col] = &[
    ("zoneId", "zoneId", ""),
    ("name", "name", ""),
    ("isActive", "isActive", "::boolean"),
];
const SHELF_COLS: &[Col] = &[
    ("rackId", "rackId", ""),
    ("name", "name", ""),
    ("isActive", "isActive", "::boolean"),
];

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListQuery {
    pub r#type: Option<String>,
    pub warehouse_id: Option<String>,
    pub search: Option<String>,
    pub is_active: Option<String>,
    pub zone_id: Option<String>,
    pub rack_id: Option<String>,
    pub shelf_id: Option<String>,
}

pub async fn list_wh(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let ty = q.r#type.clone();
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            // Node: type filter also forces isActive=true.
            let sql = format!(
                "SELECT {}||jsonb_build_object('_count',jsonb_build_object('binLocations',(SELECT count(*) FROM \"BinLocation\" b WHERE b.tenant_id=$1::uuid AND b.\"warehouseId\"=x.id))) AS j FROM \"Warehouse\" x WHERE x.tenant_id=$1::uuid AND ($2::text IS NULL OR (x.\"type\"=$2::\"WarehouseType\" AND x.\"isActive\"=true)) ORDER BY x.name ASC,x.id ASC",
                repo::j("x")
            );
            let v = repo::rows(conn, &sql, &[ty], t).await?;
            Ok::<_, ApiError>(Value::Array(v))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn get_wh(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT {}||jsonb_build_object('binLocations',COALESCE((SELECT jsonb_agg({} ORDER BY b.code,b.id) FROM \"BinLocation\" b WHERE b.tenant_id=$1::uuid AND b.\"warehouseId\"=x.id),'[]'::jsonb)) AS j FROM \"Warehouse\" x WHERE x.tenant_id=$1::uuid AND x.id=$2",
                repo::j("x"),
                repo::j("b")
            );
            repo::one(conn, &sql, &[Some(id)], t)
                .await?
                .ok_or_else(|| ApiError::not_found("Warehouse not found"))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn create_wh(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Json(v): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let mut b = body(v);
    let name = req(&b, "name")?;
    if b.get("slug")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .is_empty()
    {
        b.insert("slug".into(), json!(repo::slugify(&name)));
    }
    let slug = b["slug"].as_str().unwrap_or_default().to_string();
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            if repo::exists(
                conn,
                "SELECT id FROM \"Warehouse\" WHERE tenant_id=$1::uuid AND slug=$2",
                &[Some(slug)],
                t,
            )
            .await?
            {
                return Err(ApiError::conflict("Warehouse slug already exists"));
            }
            repo::insert(conn, "Warehouse", WH_COLS, &b, t, true).await
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn update_wh(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(v): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let b = body(v);
    let slug = b.get("slug").and_then(|x| x.as_str()).map(str::to_string);
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            if let Some(slug) = slug
                && repo::exists(
                    conn,
                    "SELECT id FROM \"Warehouse\" WHERE tenant_id=$1::uuid AND slug=$2 AND id<>$3",
                    &[Some(slug), Some(id.clone())],
                    t,
                )
                .await?
            {
                return Err(ApiError::conflict("Warehouse slug already exists"));
            }
            repo::update(conn, "Warehouse", WH_COLS, &b, t, &id, true)
                .await?
                .ok_or_else(|| ApiError::not_found("Warehouse not found"))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn delete_wh(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::delete(conn, "Warehouse", t, &id)
                .await?
                .ok_or_else(|| ApiError::not_found("Warehouse not found"))
        })
    })
    .await?;
    Ok(Json(out))
}

fn bin_json(extra: &str) -> String {
    format!(
        "{}||jsonb_build_object('warehouse',CASE WHEN w.id IS NULL THEN NULL ELSE jsonb_build_object('id',w.id,'name',w.name) END,'zone',CASE WHEN z.id IS NULL THEN NULL ELSE jsonb_build_object('id',z.id,'name',z.name) END,'rack',CASE WHEN r.id IS NULL THEN NULL ELSE jsonb_build_object('id',r.id,'name',r.name) END,'shelf',CASE WHEN sh.id IS NULL THEN NULL ELSE jsonb_build_object('id',sh.id,'name',sh.name) END{extra})",
        repo::j("b")
    )
}
const BIN_JOINS: &str = "FROM \"BinLocation\" b JOIN \"Warehouse\" w ON w.id=b.\"warehouseId\" AND w.tenant_id=$1::uuid LEFT JOIN \"Zone\" z ON z.id=b.\"zoneId\" AND z.tenant_id=$1::uuid LEFT JOIN \"Rack\" r ON r.id=b.\"rackId\" AND r.tenant_id=$1::uuid LEFT JOIN \"Shelf\" sh ON sh.id=b.\"shelfId\" AND sh.tenant_id=$1::uuid";

pub async fn list_bins_all(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let binds = vec![
        q.warehouse_id.clone(),
        q.search.as_ref().map(|x| format!("%{x}%")),
        q.is_active.as_ref().map(|x| (x == "true").to_string()),
        q.zone_id.clone(),
        q.rack_id.clone(),
        q.shelf_id.clone(),
    ];
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT {} AS j {BIN_JOINS} WHERE b.tenant_id=$1::uuid AND ($2::text IS NULL OR b.\"warehouseId\"=$2) AND ($3::text IS NULL OR b.code ILIKE $3) AND ($4::text IS NULL OR b.\"isActive\"=$4::boolean) AND ($5::text IS NULL OR b.\"zoneId\"=$5) AND ($6::text IS NULL OR b.\"rackId\"=$6) AND ($7::text IS NULL OR b.\"shelfId\"=$7) ORDER BY b.code,b.id",
                bin_json("")
            );
            Ok::<_, ApiError>(Value::Array(repo::rows(conn, &sql, &binds, t).await?))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn list_bins(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT {} AS j {BIN_JOINS} WHERE b.tenant_id=$1::uuid AND b.\"warehouseId\"=$2 ORDER BY b.code,b.id",
                bin_json("")
            );
            Ok::<_, ApiError>(Value::Array(
                repo::rows(conn, &sql, &[Some(id)], t).await?,
            ))
        })
    })
    .await?;
    Ok(Json(out))
}

fn bin_hierarchy(b: &Map<String, Value>) -> Result<(), ApiError> {
    let has = |k: &str| b.get(k).map(|v| !v.is_null()).unwrap_or(false);
    if has("shelfId") && !has("rackId") {
        return Err(ApiError::conflict("shelfId requires rackId"));
    }
    if has("rackId") && !has("zoneId") {
        return Err(ApiError::conflict("rackId requires zoneId"));
    }
    Ok(())
}

pub async fn create_bin(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(v): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let mut b = body(v);
    req(&b, "code")?;
    bin_hierarchy(&b)?;
    b.insert("warehouseId".into(), json!(id));
    let code = b["code"].as_str().unwrap_or_default().to_string();
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            if !repo::exists(
                conn,
                "SELECT id FROM \"Warehouse\" WHERE tenant_id=$1::uuid AND id=$2",
                &[Some(id.clone())],
                t,
            )
            .await?
            {
                return Err(ApiError::not_found("Warehouse not found"));
            }
            if repo::exists(
                conn,
                "SELECT id FROM \"BinLocation\" WHERE tenant_id=$1::uuid AND \"warehouseId\"=$2 AND code=$3",
                &[Some(id), Some(code)],
                t,
            )
            .await?
            {
                return Err(ApiError::conflict(
                    "Bin code already exists in this warehouse",
                ));
            }
            repo::insert(conn, "BinLocation", BIN_COLS, &b, t, false).await
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn update_bin(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Path((_id, bin_id)): Path<(String, String)>,
    Json(v): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let b = body(v);
    bin_hierarchy(&b)?;
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::update(conn, "BinLocation", BIN_COLS, &b, t, &bin_id, false)
                .await?
                .ok_or_else(|| ApiError::not_found("Bin location not found"))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn delete_bin(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Path((_id, bin_id)): Path<(String, String)>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            // Node guards: physical inventory / reservations / product refs.
            for (table, col, msg) in [
                (
                    "PhysicalInventory",
                    "binLocationId",
                    "Cannot delete bin with physical inventory",
                ),
                (
                    "StockReservation",
                    "binLocationId",
                    "Cannot delete bin with reservations",
                ),
            ] {
                if repo::count(conn, table, col, t, &bin_id).await.unwrap_or(0) > 0 {
                    return Err(ApiError::conflict(msg));
                }
            }
            repo::delete(conn, "BinLocation", t, &bin_id)
                .await?
                .ok_or_else(|| ApiError::not_found("Bin location not found"))
        })
    })
    .await?;
    Ok(Json(out))
}

// ── Hierarchy: zone / rack / shelf (shared pattern) ──────────────
macro_rules! hierarchy {
    ($list:ident, $create:ident, $update:ident, $delete:ident, $table:literal, $cols:expr, $parent_col:literal, $parent_key:literal, $label:literal, $dup_create:literal, $dup_update:literal, $child:expr, $nested:expr) => {
        pub async fn $list(
            State(s): State<WarehousesState>,
            ctx: Option<Extension<TenantContext>>,
            Path(p): Path<Vec<String>>,
        ) -> HandlerResult {
            let t = tenant(&ctx)?;
            let parent = p.last().cloned().unwrap_or_default();
            let out = with_tenant(&s.db, t, ro(), |conn| {
                Box::pin(async move {
                    let sql = format!(
                        "SELECT {}||jsonb_build_object({}) AS j FROM \"{}\" x WHERE x.tenant_id=$1::uuid AND x.\"{}\"=$2 ORDER BY x.name,x.id",
                        repo::j("x"),
                        $nested,
                        $table,
                        $parent_col
                    );
                    Ok::<_, ApiError>(Value::Array(
                        repo::rows(conn, &sql, &[Some(parent)], t).await?,
                    ))
                })
            })
            .await?;
            Ok(Json(out))
        }
        pub async fn $create(
            State(s): State<WarehousesState>,
            ctx: Option<Extension<TenantContext>>,
            Path(p): Path<Vec<String>>,
            Json(v): Json<Value>,
        ) -> HandlerResult {
            let t = tenant(&ctx)?;
            let parent = p.last().cloned().unwrap_or_default();
            let mut b = body(v);
            let name = req(&b, "name")?;
            b.insert($parent_key.into(), json!(parent.clone()));
            let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
                Box::pin(async move {
                    let sql = format!(
                        "SELECT id FROM \"{}\" WHERE tenant_id=$1::uuid AND \"{}\"=$2 AND name=$3",
                        $table, $parent_col
                    );
                    if repo::exists(conn, &sql, &[Some(parent), Some(name)], t).await? {
                        return Err(ApiError::conflict($dup_create));
                    }
                    repo::insert(conn, $table, $cols, &b, t, true).await
                })
            })
            .await?;
            Ok(Json(out))
        }
        pub async fn $update(
            State(s): State<WarehousesState>,
            ctx: Option<Extension<TenantContext>>,
            Path(p): Path<Vec<String>>,
            Json(v): Json<Value>,
        ) -> HandlerResult {
            let t = tenant(&ctx)?;
            let id = p.last().cloned().unwrap_or_default();
            let b = body(v);
            let name = b.get("name").and_then(|x| x.as_str()).map(str::to_string);
            let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
                Box::pin(async move {
                    if let Some(name) = name {
                        let sql = format!(
                            "SELECT id FROM \"{}\" WHERE tenant_id=$1::uuid AND name=$2 AND id<>$3 AND \"{}\"=(SELECT \"{}\" FROM \"{}\" WHERE tenant_id=$1::uuid AND id=$3)",
                            $table, $parent_col, $parent_col, $table
                        );
                        if repo::exists(conn, &sql, &[Some(name), Some(id.clone())], t).await? {
                            return Err(ApiError::conflict($dup_update));
                        }
                    }
                    repo::update(conn, $table, $cols, &b, t, &id, true)
                        .await?
                        .ok_or_else(|| ApiError::not_found(concat!($label, " not found")))
                })
            })
            .await?;
            Ok(Json(out))
        }
        pub async fn $delete(
            State(s): State<WarehousesState>,
            ctx: Option<Extension<TenantContext>>,
            Path(p): Path<Vec<String>>,
        ) -> HandlerResult {
            let t = tenant(&ctx)?;
            let id = p.last().cloned().unwrap_or_default();
            let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
                Box::pin(async move {
                    let guards: &[(&str, &str, &str)] = $child;
                    for (table, col, msg) in guards {
                        if repo::count(conn, table, col, t, &id).await? > 0 {
                            return Err(ApiError::conflict(*msg));
                        }
                    }
                    repo::delete(conn, $table, t, &id)
                        .await?
                        .ok_or_else(|| ApiError::not_found(concat!($label, " not found")))
                })
            })
            .await?;
            Ok(Json(out))
        }
    };
}

hierarchy!(
    list_zones,
    create_zone,
    update_zone,
    delete_zone,
    "Zone",
    ZONE_COLS,
    "warehouseId",
    "warehouseId",
    "Zone",
    "Zone name already exists in this warehouse",
    "Zone name already in use",
    &[
        ("Rack", "zoneId", "Cannot delete zone with existing racks"),
        (
            "BinLocation",
            "zoneId",
            "Cannot delete zone with assigned bins"
        )
    ],
    "'racks',COALESCE((SELECT jsonb_agg(y.j ORDER BY y.name) FROM (SELECT r.name,((to_jsonb(r)-'tenant_id')||jsonb_build_object('tenantId',r.tenant_id::text))||jsonb_build_object('shelves',COALESCE((SELECT jsonb_agg(z.j ORDER BY z.name) FROM (SELECT sh.name,((to_jsonb(sh)-'tenant_id')||jsonb_build_object('tenantId',sh.tenant_id::text))||jsonb_build_object('bins',COALESCE((SELECT jsonb_agg(((to_jsonb(b)-'tenant_id')||jsonb_build_object('tenantId',b.tenant_id::text)) ORDER BY b.code) FROM \"BinLocation\" b WHERE b.tenant_id=$1::uuid AND b.\"shelfId\"=sh.id),'[]'::jsonb)) AS j FROM \"Shelf\" sh WHERE sh.tenant_id=$1::uuid AND sh.\"rackId\"=r.id) z),'[]'::jsonb)) AS j FROM \"Rack\" r WHERE r.tenant_id=$1::uuid AND r.\"zoneId\"=x.id) y),'[]'::jsonb)"
);
hierarchy!(
    list_racks,
    create_rack,
    update_rack,
    delete_rack,
    "Rack",
    RACK_COLS,
    "zoneId",
    "zoneId",
    "Rack",
    "Rack name already exists in this zone",
    "Rack name already in use",
    &[
        (
            "Shelf",
            "rackId",
            "Cannot delete rack with existing shelves"
        ),
        (
            "BinLocation",
            "rackId",
            "Cannot delete rack with assigned bins"
        )
    ],
    "'shelves',COALESCE((SELECT jsonb_agg(z.j ORDER BY z.name) FROM (SELECT sh.name,((to_jsonb(sh)-'tenant_id')||jsonb_build_object('tenantId',sh.tenant_id::text))||jsonb_build_object('bins',COALESCE((SELECT jsonb_agg(((to_jsonb(b)-'tenant_id')||jsonb_build_object('tenantId',b.tenant_id::text)) ORDER BY b.code) FROM \"BinLocation\" b WHERE b.tenant_id=$1::uuid AND b.\"shelfId\"=sh.id),'[]'::jsonb)) AS j FROM \"Shelf\" sh WHERE sh.tenant_id=$1::uuid AND sh.\"rackId\"=x.id) z),'[]'::jsonb)"
);
hierarchy!(
    list_shelves,
    create_shelf,
    update_shelf,
    delete_shelf,
    "Shelf",
    SHELF_COLS,
    "rackId",
    "rackId",
    "Shelf",
    "Shelf name already exists in this rack",
    "Shelf name already in use",
    &[(
        "BinLocation",
        "shelfId",
        "Cannot delete shelf with assigned bins"
    )],
    "'bins',COALESCE((SELECT jsonb_agg(((to_jsonb(b)-'tenant_id')||jsonb_build_object('tenantId',b.tenant_id::text)) ORDER BY b.code) FROM \"BinLocation\" b WHERE b.tenant_id=$1::uuid AND b.\"shelfId\"=x.id),'[]'::jsonb)"
);
