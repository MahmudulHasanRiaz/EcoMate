//! Wave 14 handlers: commission v2 rule writes + courier-settlement
//! read tranche. Wave 18 write/import legs live in
//! handlers_courier_write.rs / handlers_courier_import.rs.

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{TxOptions, with_tenant};
use rust_decimal::Decimal;
use serde_json::{Value, json};

use super::dto::{
    ApiError, BalanceQuery, ExceptionsQuery, InvoiceDetailQuery, InvoiceListQuery, MappingsQuery,
    RuleV2Body, SetActiveBody,
};
use super::handlers::{HandlerResult, SettlementState, money, read_opts, tenant_uuid};
use super::repo_courier::{self, AccountFilter, InvoiceListParams};
use super::repo_courier_detail;
use super::repo_money::{self, RuleV2Fields, RuleV2Patch};
use super::repo_reports::{self, Range};
use crate::tenant_middleware::TenantContext;

mod rules;
pub(crate) use rules::*;
mod courier_reads;
pub(crate) use courier_reads::*;
mod reports_mappings;
pub(crate) use reports_mappings::*;
