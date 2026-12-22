//! Leave types/requests/balances/calendar + shift presets/
//! rotation SQL legs (Node hr-leave/hr-shifts drizzle repos).
use super::dto::*;
use super::handlers::HrState;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_db::with_tenant;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

const REQ_J: &str = "((to_jsonb(r)-'tenant_id')||jsonb_build_object('tenantId',r.tenant_id::text,\
'type',CASE WHEN lt.id IS NULL THEN NULL ELSE (to_jsonb(lt)-'tenant_id')||jsonb_build_object('tenantId',lt.tenant_id::text) END,\
'employee',CASE WHEN e.id IS NULL THEN NULL ELSE jsonb_build_object('id',e.id,'employeeId',e.\"employeeId\",\
'betterAuthUserId',e.\"betterAuthUserId\",'betterAuthUser',jsonb_build_object('name',\
COALESCE(NULLIF(TRIM(COALESCE(up.\"firstName\",'')||' '||COALESCE(up.\"lastName\",'')),''),''))) END))";
const REQ_JOINS: &str = "LEFT JOIN \"LeaveType\" lt ON lt.id=r.\"typeId\" AND lt.tenant_id=$1::uuid \
LEFT JOIN \"Employee\" e ON e.id=r.\"employeeId\" AND e.tenant_id=$1::uuid \
LEFT JOIN \"User\" up ON up.\"betterAuthUserId\"=e.\"betterAuthUserId\" AND up.tenant_id=$1::uuid";

mod leave;
pub use leave::*;
mod shifts;
pub use shifts::*;
mod rotation;
pub use rotation::*;
