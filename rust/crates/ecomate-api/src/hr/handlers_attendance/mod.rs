//! Attendance clock state machine + reads (Node
//! hr-attendance.service: FOR UPDATE day lock, Bangla
//! messages verbatim, APP/MACHINE mode gate).
use super::dto::*;
use super::handlers::HrState;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Query, State};
use ecomate_db::with_tenant;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

const DAY_J: &str = "((to_jsonb(d)-'tenant_id')||jsonb_build_object('tenantId',d.tenant_id::text,\
'sessions',COALESCE((SELECT jsonb_agg((to_jsonb(s)-'tenant_id')||jsonb_build_object(\
'tenantId',s.tenant_id::text,'breaks',COALESCE((SELECT jsonb_agg((to_jsonb(b)-'tenant_id')||\
jsonb_build_object('tenantId',b.tenant_id::text) ORDER BY b.\"startedAt\") \
FROM \"AttendanceBreak\" b WHERE b.tenant_id=$1::uuid AND b.\"sessionId\"=s.id),'[]'::jsonb)) \
ORDER BY s.\"checkInAt\") FROM \"AttendanceSession\" s \
WHERE s.tenant_id=$1::uuid AND s.\"dayId\"=d.id),'[]'::jsonb)))";

mod clock;
pub use clock::*;
mod reads;
pub use reads::*;
mod adjustments;
pub use adjustments::*;
