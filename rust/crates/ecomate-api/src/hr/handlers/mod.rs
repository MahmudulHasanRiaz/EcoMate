//! Employees list/detail, bank accounts, expenses SQL legs.
//! Create/update/remove/search-ba-users: handlers_employee_*
//! (wave 24, central-auth saga legs in central.rs).
use super::dto::*;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_db::{DbPool, with_tenant};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct HrState {
    pub db: Arc<DbPool>,
}

pub(super) const EMP_J: &str = "((to_jsonb(e)-'tenant_id')||jsonb_build_object('tenantId',e.tenant_id::text,'salary',e.salary::text,\
'department',CASE WHEN d.id IS NULL THEN NULL ELSE jsonb_build_object('id',d.id,'name',d.name,'slug',d.slug) END,\
'designation',CASE WHEN g.id IS NULL THEN NULL ELSE jsonb_build_object('id',g.id,'name',g.name,'slug',g.slug,'level',g.level) END,\
'accessPreset',CASE WHEN a.id IS NULL THEN NULL ELSE jsonb_build_object('id',a.id,'name',a.name,'permissions',a.permissions) END,\
'reportingTo',CASE WHEN r.id IS NULL THEN NULL ELSE jsonb_build_object('id',r.id,'employeeId',r.\"employeeId\",'betterAuthUserId',r.\"betterAuthUserId\") END,\
'betterAuthUser',jsonb_build_object('name',COALESCE(NULLIF(TRIM(COALESCE(up.\"firstName\",'')||' '||COALESCE(up.\"lastName\",'')),''),''),'email',COALESCE(up.email,''),'image',NULL)))";
pub(super) const EMP_JOINS: &str = "LEFT JOIN \"Department\" d ON d.id=e.\"departmentId\" AND d.tenant_id=$1::uuid \
LEFT JOIN \"Designation\" g ON g.id=e.\"designationId\" AND g.tenant_id=$1::uuid \
LEFT JOIN \"AccessPreset\" a ON a.id=e.\"accessPresetId\" AND a.tenant_id=$1::uuid \
LEFT JOIN \"Employee\" r ON r.id=e.\"reportingToId\" AND r.tenant_id=$1::uuid \
LEFT JOIN \"User\" up ON up.\"betterAuthUserId\"=e.\"betterAuthUserId\" AND up.tenant_id=$1::uuid";

mod employees_bank;
pub use employees_bank::*;
mod expenses;
pub use expenses::*;
