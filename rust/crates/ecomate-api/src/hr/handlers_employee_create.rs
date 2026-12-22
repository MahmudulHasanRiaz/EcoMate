//! POST /api/employees (Node EmployeesService.create).
//! Saga order exact: central user check -> local pre-checks ->
//! hire demotion (central PATCH) -> local tx. No compensation
//! on local failure (Node parity). Absent central secret =
//! named conditional 501 before any write.

use axum::Json;
use axum::extract::{Extension, State};
use ecomate_core::error::HttpError;
use ecomate_db::with_tenant;
use rust_decimal::Decimal;
use serde_json::{Value, json};

use super::central;
use super::dto::{ApiError, HandlerResult};
use super::employee_common as ec;
use super::handlers::HrState;
use super::repo;
use crate::guard::{AuthUser, map_org_role, map_user_role};
use crate::tenant_middleware::TenantContext;

pub async fn employee_create(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    ec::validate_employee_body(&body, true)?;
    let ba_id = body["betterAuthUserId"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let actor_id = user.as_ref().map(|Extension(u)| u.user_id.clone());
    let actor_perms: Option<Vec<String>> = user.as_ref().map(|Extension(u)| u.permissions.clone());

    // Central user existence (501 seam when secret absent).
    let central_user = central::get_user(&ba_id)
        .await?
        .ok_or_else(|| ec::bad("Better Auth user not found"))?;

    // Local pre-checks in one read tx.
    let (dept, desig, preset, manager) = (
        ec::str_field(&body, "departmentId").map(str::to_string),
        ec::str_field(&body, "designationId").map(str::to_string),
        ec::str_field(&body, "accessPresetId").map(str::to_string),
        ec::str_field(&body, "reportingToId").map(str::to_string),
    );
    let method = ec::str_field(&body, "attendanceMethod").map(str::to_string);
    let ba2 = ba_id.clone();
    let access_preset_id = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let existing: Option<String> = sqlx::query_scalar(
                "SELECT id FROM \"Employee\" WHERE tenant_id=$1::uuid \
                 AND \"betterAuthUserId\"=$2 LIMIT 1",
            )
            .bind(t)
            .bind(&ba2)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if existing.is_some() {
                return Err(ApiError::conflict("User is already an employee"));
            }
            ec::validate_attendance_method(conn, t, method.as_deref()).await?;
            if let Some(id) = &dept {
                let found: Option<String> = sqlx::query_scalar(
                    "SELECT id FROM \"Department\" WHERE tenant_id=$1::uuid AND id=$2",
                )
                .bind(t)
                .bind(id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                if found.is_none() {
                    return Err(ApiError::not_found("Department not found"));
                }
            }
            if let Some(id) = &desig {
                let found: Option<String> = sqlx::query_scalar(
                    "SELECT id FROM \"Designation\" WHERE tenant_id=$1::uuid AND id=$2",
                )
                .bind(t)
                .bind(id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                if found.is_none() {
                    return Err(ApiError::not_found("Designation not found"));
                }
            }
            let resolved_preset = if let Some(id) = &preset {
                let row: Option<(Value,)> = sqlx::query_as(
                    "SELECT permissions FROM \"AccessPreset\" \
                     WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1",
                )
                .bind(t)
                .bind(id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                let Some((perms,)) = row else {
                    return Err(ApiError::not_found("Access preset not found"));
                };
                ec::assert_no_escalation(
                    actor_perms.as_deref(),
                    &ec::preset_permissions(&perms),
                    "access preset",
                )?;
                Some(id.clone())
            } else {
                // Default preset exempt from escalation check.
                sqlx::query_scalar(
                    "SELECT id FROM \"AccessPreset\" WHERE tenant_id=$1::uuid \
                     AND id='system-preset-manager' LIMIT 1",
                )
                .bind(t)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?
            };
            if let Some(id) = &manager {
                let found: Option<String> = sqlx::query_scalar(
                    "SELECT id FROM \"Employee\" WHERE tenant_id=$1::uuid AND id=$2",
                )
                .bind(t)
                .bind(id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                if found.is_none() {
                    return Err(ApiError::not_found("Employee not found"));
                }
            }
            Ok::<_, ApiError>(resolved_preset)
        })
    })
    .await?;

    // Hire demotion, fail-closed, before local tx.
    let org_id = t.to_string();
    let current_org_role = central::member_role(&org_id, &ba_id).await?;
    let current_role = current_org_role.as_deref().and_then(map_org_role);
    if current_org_role.is_some() && current_role.is_none() {
        return Err(ec::bad("Unknown organization role for this tenant"));
    }
    let demote = match current_role {
        None => true,
        Some(r) => !matches!(r.as_str(), "employee" | "admin" | "superadmin"),
    };
    let new_role = if demote {
        "employee".to_string()
    } else {
        current_role
            .map(|r| r.as_str().to_string())
            .unwrap_or_default()
    };
    if let Some(org_role) = map_user_role(&new_role) {
        central::update_user_org(&ba_id, &org_id, Some(org_role)).await?;
    }

    // Local tx: counter, employee, nested salary/bank, shifts.
    let actor2 = actor_id.clone();
    let central_name = central_user.name.clone();
    let created = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let today = repo::dhaka_today();
            let date_str = format!("{}{}{}", &today[2..4], &today[5..7], &today[8..10]);
            let seq: i64 = sqlx::query_scalar(
                "INSERT INTO \"OrderCounter\" (tenant_id, date, family, seq) \
                 VALUES ($1::uuid, $2, 'EMP', 1) \
                 ON CONFLICT (tenant_id, date, family) \
                 DO UPDATE SET seq = \"OrderCounter\".seq + 1 RETURNING seq",
            )
            .bind(t)
            .bind(&date_str)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let employee_code = format!("EMP-{date_str}-{seq:04}");
            let emp_id = repo::new_id();
            let date_or_null =
                |key: &str| -> Option<String> { body[key].as_str().and_then(ec::dhaka_date_only) };
            let res = sqlx::query(
                "INSERT INTO \"Employee\" (tenant_id,id,\"betterAuthUserId\",\
                 \"employeeId\",\"departmentId\",\"designationId\",\"accessPresetId\",\
                 \"reportingToId\",\"employmentType\",status,\"joiningDate\",\"exitDate\",\
                 \"profilePictureUrl\",notes,\"dateOfBirth\",gender,nationality,\
                 \"nidNumber\",\"presentAddress\",\"permanentAddress\",\
                 \"emergencyContactName\",\"emergencyContactPhone\",\
                 \"emergencyContactRelation\",\"confirmationDate\",\"exitReason\",\
                 \"attendanceMethod\",\"createdAt\",\"updatedAt\") VALUES \
                 ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::timestamp,$12::timestamp,\
                 $13,$14,$15::timestamp,$16,$17,$18,$19,$20,$21,$22,$23,\
                 $24::timestamp,$25,$26,now(),now())",
            )
            .bind(t)
            .bind(&emp_id)
            .bind(&ba_id)
            .bind(&employee_code)
            .bind(ec::str_field(&body, "departmentId"))
            .bind(ec::str_field(&body, "designationId"))
            .bind(access_preset_id.as_deref())
            .bind(ec::str_field(&body, "reportingToId"))
            .bind(ec::str_field(&body, "employmentType").unwrap_or("full_time"))
            .bind(ec::str_field(&body, "status"))
            .bind(date_or_null("joiningDate"))
            .bind(date_or_null("exitDate"))
            .bind(ec::str_field(&body, "profilePictureUrl"))
            .bind(ec::str_field(&body, "notes"))
            .bind(date_or_null("dateOfBirth"))
            .bind(ec::str_field(&body, "gender"))
            .bind(ec::str_field(&body, "nationality"))
            .bind(ec::str_field(&body, "nidNumber"))
            .bind(ec::str_field(&body, "presentAddress"))
            .bind(ec::str_field(&body, "permanentAddress"))
            .bind(ec::str_field(&body, "emergencyContactName"))
            .bind(ec::str_field(&body, "emergencyContactPhone"))
            .bind(ec::str_field(&body, "emergencyContactRelation"))
            .bind(date_or_null("confirmationDate"))
            .bind(ec::str_field(&body, "exitReason"))
            .bind(ec::str_field(&body, "attendanceMethod"))
            .execute(&mut *conn)
            .await;
            if let Err(e) = res {
                let code = match &e {
                    sqlx::Error::Database(db) => db.code().map(|c| c.to_string()),
                    _ => None,
                };
                if code.as_deref() == Some("23505") {
                    return Err(ApiError::conflict("User is already an employee"));
                }
                return Err(repo::db_err(e));
            }
            let mut salary_structures = json!([]);
            if let Some(ss) = body.get("salaryStructure").filter(|v| v.is_object()) {
                let amt = |k: &str| ec::dec(&ss[k]).unwrap_or(Decimal::ZERO);
                let (basic, house, med, trans, other) = (
                    amt("basicSalary"),
                    amt("houseAllowance"),
                    amt("medicalAllowance"),
                    amt("transportAllowance"),
                    amt("otherAllowance"),
                );
                let (tax, ins, oded) = (
                    amt("taxDeduction"),
                    amt("insuranceDeduction"),
                    amt("otherDeduction"),
                );
                let earnings = basic + house + med + trans + other;
                let deductions = tax + ins + oded;
                let net = earnings - deductions;
                let effective = ss["effectiveFrom"]
                    .as_str()
                    .and_then(ec::dhaka_date_only)
                    .or_else(|| date_or_null("joiningDate"))
                    .unwrap_or_else(repo::dhaka_today);
                let ss_id = repo::new_id();
                sqlx::query(
                    "INSERT INTO \"SalaryStructure\" (tenant_id,id,\"employeeId\",\
                     \"basicSalary\",\"houseAllowance\",\"medicalAllowance\",\
                     \"transportAllowance\",\"otherAllowance\",\"taxDeduction\",\
                     \"insuranceDeduction\",\"otherDeduction\",\"totalEarnings\",\
                     \"totalDeductions\",\"netSalary\",\"effectiveFrom\",\"effectiveTo\",\
                     \"isActive\",\"createdById\",\"createdAt\",\"updatedAt\") VALUES \
                     ($1::uuid,$2,$3,$4::numeric,$5::numeric,$6::numeric,$7::numeric,\
                     $8::numeric,$9::numeric,$10::numeric,$11::numeric,$12::numeric,\
                     $13::numeric,$14::numeric,$15::timestamp,NULL,true,$16,now(),now())",
                )
                .bind(t)
                .bind(&ss_id)
                .bind(&emp_id)
                .bind(basic.to_string())
                .bind(house.to_string())
                .bind(med.to_string())
                .bind(trans.to_string())
                .bind(other.to_string())
                .bind(tax.to_string())
                .bind(ins.to_string())
                .bind(oded.to_string())
                .bind(earnings.to_string())
                .bind(deductions.to_string())
                .bind(net.to_string())
                .bind(&effective)
                .bind(actor2.as_deref())
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                sqlx::query(
                    "UPDATE \"Employee\" SET salary=$3::numeric, \"updatedAt\"=now() \
                     WHERE tenant_id=$1::uuid AND id=$2",
                )
                .bind(t)
                .bind(&emp_id)
                .bind(net.to_string())
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                let sql = format!(
                    "SELECT {} AS j FROM \"SalaryStructure\" ss \
                     WHERE ss.tenant_id=$1::uuid AND ss.id=$2",
                    repo::jrow("ss")
                );
                let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .bind(&ss_id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                salary_structures = json!(row.map(|r| vec![r.0]).unwrap_or_default());
            }
            let mut bank_accounts = json!([]);
            if let Some(bank) = body.get("bankAccount").filter(|v| v.is_object()) {
                let bank_id = repo::new_id();
                let account_name = bank["accountName"]
                    .as_str()
                    .filter(|v| !v.is_empty())
                    .unwrap_or(&central_name);
                sqlx::query(
                    "INSERT INTO \"EmployeeBankAccount\" (tenant_id,id,\"employeeId\",\
                     \"bankName\",\"branchName\",\"accountName\",\"accountNumber\",\
                     \"accountType\",\"routingNumber\",\"isPrimary\",\
                     \"verificationStatus\",\"createdById\",\"createdAt\",\"updatedAt\") \
                     VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,true,'PENDING',$10,now(),now())",
                )
                .bind(t)
                .bind(&bank_id)
                .bind(&emp_id)
                .bind(bank["bankName"].as_str().unwrap_or_default())
                .bind(bank["branchName"].as_str())
                .bind(account_name)
                .bind(bank["accountNumber"].as_str().unwrap_or_default())
                .bind(bank["accountType"].as_str())
                .bind(bank["routingNumber"].as_str())
                .bind(actor2.as_deref())
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                let sql = format!(
                    "SELECT {} AS j FROM \"EmployeeBankAccount\" b \
                     WHERE b.tenant_id=$1::uuid AND b.id=$2",
                    repo::jrow("b")
                );
                let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .bind(&bank_id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                bank_accounts = json!(row.map(|r| vec![r.0]).unwrap_or_default());
            }
            // Shift assignment at creation.
            let rotations = body["shiftRotations"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            if let Some(preset_id) = ec::str_field(&body, "shiftPresetId") {
                let days: Vec<i64> = match body["shiftDays"].as_array() {
                    Some(a) => a.iter().filter_map(Value::as_i64).collect(),
                    None => vec![0, 1, 2, 3, 4],
                };
                let name = ec::shift_preset_name(conn, t, preset_id).await?;
                for day in days {
                    ec::insert_shift_assignment(
                        conn,
                        t,
                        &emp_id,
                        preset_id,
                        day,
                        actor2.as_deref(),
                    )
                    .await?;
                    ec::insert_history(
                        conn,
                        t,
                        &emp_id,
                        "shift",
                        None,
                        Some(&format!("{day}:{name}")),
                        actor2.as_deref(),
                    )
                    .await?;
                }
            } else if !rotations.is_empty() {
                for item in &rotations {
                    let preset_id = item["shiftPresetId"].as_str().unwrap_or_default();
                    let day = item["dayOfWeek"].as_i64().unwrap_or(0);
                    let name = ec::shift_preset_name(conn, t, preset_id).await?;
                    ec::insert_shift_assignment(
                        conn,
                        t,
                        &emp_id,
                        preset_id,
                        day,
                        actor2.as_deref(),
                    )
                    .await?;
                    ec::insert_history(
                        conn,
                        t,
                        &emp_id,
                        "shift",
                        None,
                        Some(&format!("{day}:{name}")),
                        actor2.as_deref(),
                    )
                    .await?;
                }
            }
            let mut emp = ec::employee_detail(conn, t, &emp_id, false, false)
                .await?
                .ok_or_else(|| ApiError(HttpError::internal()))?;
            emp["bankAccounts"] = bank_accounts;
            emp["salaryStructures"] = salary_structures;
            Ok::<_, ApiError>(emp)
        })
    })
    .await?;
    let out = ec::attach_identity(
        &s,
        t,
        created,
        Some((central_user.name, central_user.email)),
    )
    .await?;
    Ok(Json(out))
}
