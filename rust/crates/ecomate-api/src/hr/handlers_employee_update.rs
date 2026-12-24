//! PUT /api/employees/{id} (Node EmployeesService.update).
//! Local legs + history + shift rotation + custom access;
//! identity role display fail-soft (no central write).

use std::collections::BTreeMap;

use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_db::with_tenant;
use serde_json::{Value, json};

use super::dto::{ApiError, HandlerResult};
use super::employee_common as ec;
use super::handlers::HrState;
use super::repo;
use crate::guard::{AuthUser, sanitize_permissions};
use crate::tenant_middleware::TenantContext;

const SCALARS: &[&str] = &[
    "departmentId",
    "designationId",
    "accessPresetId",
    "reportingToId",
    "employmentType",
    "status",
    "profilePictureUrl",
    "notes",
    "gender",
    "nationality",
    "nidNumber",
    "presentAddress",
    "permanentAddress",
    "emergencyContactName",
    "emergencyContactPhone",
    "emergencyContactRelation",
    "exitReason",
    "attendanceMethod",
    "bankAccountNo",
    "bankName",
];
const AUDIT_GROUPS: &[(&str, &[&str])] = &[
    (
        "personalInformation",
        &[
            "dateOfBirth",
            "gender",
            "nationality",
            "nidNumber",
            "presentAddress",
            "permanentAddress",
            "emergencyContactName",
            "emergencyContactPhone",
            "emergencyContactRelation",
            "confirmationDate",
            "exitReason",
        ],
    ),
    ("employmentInformation", &["joiningDate", "exitDate"]),
];

fn transitions(status: &str) -> &'static [&'static str] {
    match status {
        "active" => &[
            "inactive",
            "on_leave",
            "suspended",
            "terminated",
            "resigned",
        ],
        "inactive" => &["active", "on_leave", "suspended", "terminated", "resigned"],
        "on_leave" => &["terminated", "resigned", "active", "inactive", "suspended"],
        "suspended" => &["active", "on_leave"],
        "terminated" | "resigned" => &["active"],
        _ => &[],
    }
}

fn scalar_text(v: &Value) -> Option<String> {
    match v {
        Value::Null => None,
        Value::String(s) => Some(s.get(..10).unwrap_or(s).to_string()),
        other => Some(other.to_string()),
    }
}

#[allow(clippy::collapsible_if)]
pub async fn employee_update(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    ec::validate_employee_body(&body, false)?;
    if !body["salary"].is_null() {
        match ec::dec(&body["salary"]) {
            Some(d) if d >= rust_decimal::Decimal::ZERO => {}
            _ => {
                return Err(ec::validation(vec![
                    "salary must not be less than 0".into(),
                ]));
            }
        }
    }
    let actor_id = user.as_ref().map(|Extension(u)| u.user_id.clone());
    let actor_perms: Option<Vec<String>> = user.as_ref().map(|Extension(u)| u.permissions.clone());
    let emp_id = id.clone();
    let body_tx = body.clone();
    let perms_tx = actor_perms.clone();

    let (emp, ba_id) = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            // Current row + dept/designation/manager names.
            let current: Option<Value> = sqlx::query_scalar(
                "SELECT jsonb_build_object(\
                 'id',e.id,'betterAuthUserId',e.\"betterAuthUserId\",\
                 'status',e.status::text,'employmentType',e.\"employmentType\"::text,\
                 'departmentId',e.\"departmentId\",'designationId',e.\"designationId\",\
                 'accessPresetId',e.\"accessPresetId\",'reportingToId',e.\"reportingToId\",\
                 'joiningDate',e.\"joiningDate\"::text,'exitDate',e.\"exitDate\"::text,\
                 'exitReason',e.\"exitReason\",'confirmationDate',e.\"confirmationDate\"::text,\
                 'dateOfBirth',e.\"dateOfBirth\"::text,'gender',e.gender::text,\
                 'nationality',e.nationality,'nidNumber',e.\"nidNumber\",\
                 'presentAddress',e.\"presentAddress\",'permanentAddress',e.\"permanentAddress\",\
                 'emergencyContactName',e.\"emergencyContactName\",\
                 'emergencyContactPhone',e.\"emergencyContactPhone\",\
                 'emergencyContactRelation',e.\"emergencyContactRelation\",\
                 'departmentName',d.name,'designationName',g.name,\
                 'managerEmployeeId',r.\"employeeId\",'managerBaId',r.\"betterAuthUserId\") \
                 FROM \"Employee\" e \
                 LEFT JOIN \"Department\" d ON d.id=e.\"departmentId\" AND d.tenant_id=$1::uuid \
                 LEFT JOIN \"Designation\" g ON g.id=e.\"designationId\" AND g.tenant_id=$1::uuid \
                 LEFT JOIN \"Employee\" r ON r.id=e.\"reportingToId\" AND r.tenant_id=$1::uuid \
                 WHERE e.tenant_id=$1::uuid AND e.id=$2 LIMIT 1",
            )
            .bind(t)
            .bind(&emp_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let Some(current) = current else {
                return Err(ApiError::not_found("Employee not found"));
            };
            let ba_id = current["betterAuthUserId"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            if body_tx
                .get("attendanceMethod")
                .is_some_and(|v| !v.is_null())
            {
                ec::validate_attendance_method(conn, t, body_tx["attendanceMethod"].as_str())
                    .await?;
            }
            // Changed-reference checks (Node order).
            let changed = |key: &str| -> Option<Option<String>> {
                body_tx.get(key).map(|v| v.as_str().map(str::to_string))
            };
            let mut new_dept_name: Option<String> = None;
            if let Some(new_id) = changed("departmentId") {
                if new_id.as_deref() != current["departmentId"].as_str() {
                    if let Some(nid) = &new_id {
                        new_dept_name = sqlx::query_scalar(
                            "SELECT name FROM \"Department\" WHERE tenant_id=$1::uuid AND id=$2",
                        )
                        .bind(t)
                        .bind(nid)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                        if new_dept_name.is_none() {
                            return Err(ApiError::not_found("Department not found"));
                        }
                    }
                }
            }
            let mut new_desig_name: Option<String> = None;
            if let Some(new_id) = changed("designationId") {
                if new_id.as_deref() != current["designationId"].as_str() {
                    if let Some(nid) = &new_id {
                        new_desig_name = sqlx::query_scalar(
                            "SELECT name FROM \"Designation\" WHERE tenant_id=$1::uuid AND id=$2",
                        )
                        .bind(t)
                        .bind(nid)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                        if new_desig_name.is_none() {
                            return Err(ApiError::not_found("Designation not found"));
                        }
                    }
                }
            }
            if let Some(new_id) = changed("accessPresetId") {
                if new_id.as_deref() != current["accessPresetId"].as_str() {
                    if let Some(nid) = &new_id {
                        let row: Option<(Value,)> = sqlx::query_as(
                            "SELECT permissions FROM \"AccessPreset\" \
                             WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1",
                        )
                        .bind(t)
                        .bind(nid)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                        let Some((perms,)) = row else {
                            return Err(ApiError::not_found("Access preset not found"));
                        };
                        ec::assert_no_escalation(
                            perms_tx.as_deref(),
                            &ec::preset_permissions(&perms),
                            "access preset",
                        )?;
                    }
                }
            }
            let mut new_manager: Option<(String, String)> = None;
            if let Some(new_id) = changed("reportingToId") {
                if new_id.as_deref() != current["reportingToId"].as_str() {
                    if new_id.as_deref() == Some(emp_id.as_str()) {
                        return Err(ec::bad("Employee cannot report to themselves"));
                    }
                    if let Some(nid) = &new_id {
                        let row: Option<(String, String)> = sqlx::query_as(
                            "SELECT \"employeeId\", \"betterAuthUserId\" FROM \"Employee\" \
                             WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1",
                        )
                        .bind(t)
                        .bind(nid)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                        let Some(m) = row else {
                            return Err(ApiError::not_found("Employee not found"));
                        };
                        new_manager = Some(m);
                    }
                }
            }
            // Manager display names for history labels.
            let old_manager_name =
                ec::profile_name(conn, t, current["managerBaId"].as_str()).await?;
            let new_manager_name = match &new_manager {
                Some((_, ba)) => ec::profile_name(conn, t, Some(ba)).await?,
                None => String::new(),
            };

            let cur_status = current["status"].as_str().unwrap_or_default().to_string();
            let new_status = body_tx["status"].as_str().map(str::to_string);
            let rehire = new_status.as_deref() == Some("active")
                && matches!(cur_status.as_str(), "terminated" | "resigned");
            if let Some(ns) = &new_status {
                if *ns != cur_status {
                    if !transitions(&cur_status).contains(&ns.as_str()) {
                        return Err(ec::bad(format!(
                            "Invalid status transition from {cur_status} to {ns}"
                        )));
                    }
                    if rehire
                        && body_tx["joiningDate"]
                            .as_str()
                            .unwrap_or_default()
                            .is_empty()
                    {
                        return Err(ec::bad(format!(
                            "joiningDate is required to rehire a {cur_status} employee."
                        )));
                    }
                    if matches!(ns.as_str(), "terminated" | "resigned")
                        && body_tx["exitDate"].as_str().unwrap_or_default().is_empty()
                    {
                        return Err(ec::bad(format!("exitDate is required when status is {ns}")));
                    }
                }
            }

            // History rows (base order Node: status, dept,
            // designation, employment_type, reporting_manager,
            // audit groups, shift appended during shift leg).
            let mut history: Vec<(&str, Option<String>, Option<String>)> = Vec::new();
            if let Some(ns) = &new_status {
                if *ns != cur_status {
                    history.push(("status", Some(cur_status.clone()), Some(ns.clone())));
                }
            }
            if let Some(new_id) = changed("departmentId") {
                if new_id.as_deref() != current["departmentId"].as_str() {
                    history.push((
                        "department",
                        current["departmentName"]
                            .as_str()
                            .map(str::to_string)
                            .or_else(|| current["departmentId"].as_str().map(str::to_string)),
                        new_dept_name.clone().or(new_id),
                    ));
                }
            }
            if let Some(new_id) = changed("designationId") {
                if new_id.as_deref() != current["designationId"].as_str() {
                    history.push((
                        "designation",
                        current["designationName"]
                            .as_str()
                            .map(str::to_string)
                            .or_else(|| current["designationId"].as_str().map(str::to_string)),
                        new_desig_name.clone().or(new_id),
                    ));
                }
            }
            if let Some(et) = body_tx["employmentType"].as_str() {
                if Some(et) != current["employmentType"].as_str() {
                    history.push((
                        "employment_type",
                        current["employmentType"].as_str().map(str::to_string),
                        Some(et.to_string()),
                    ));
                }
            }
            if let Some(new_id) = changed("reportingToId") {
                if new_id.as_deref() != current["reportingToId"].as_str() {
                    let label =
                        |code: Option<&str>, name: &str, fallback: Option<String>| match code {
                            Some(c) if !name.is_empty() => Some(format!("{c} · {name}")),
                            Some(c) => Some(c.to_string()),
                            None => fallback,
                        };
                    history.push((
                        "reporting_manager",
                        label(
                            current["managerEmployeeId"].as_str(),
                            &old_manager_name,
                            current["reportingToId"].as_str().map(str::to_string),
                        ),
                        label(
                            new_manager.as_ref().map(|m| m.0.as_str()),
                            &new_manager_name,
                            new_id,
                        ),
                    ));
                }
            }
            // Audit groups.
            let mut old_snap: BTreeMap<&str, Option<String>> = BTreeMap::new();
            let mut new_snap: BTreeMap<&str, Option<String>> = BTreeMap::new();
            for (_, keys) in AUDIT_GROUPS {
                for k in *keys {
                    let old_val = scalar_text(&current[*k]);
                    let new_val = if *k == "joiningDate" && rehire {
                        body_tx["joiningDate"]
                            .as_str()
                            .map(|v| v.get(..10).unwrap_or(v).to_string())
                    } else if *k == "exitDate" && rehire {
                        None
                    } else if body_tx.get(*k).is_none() {
                        continue;
                    } else {
                        scalar_text(&body_tx[*k])
                    };
                    if old_val != new_val {
                        old_snap.insert(k, old_val);
                        new_snap.insert(k, new_val);
                    }
                }
            }
            if !new_snap.is_empty() {
                for (field, keys) in AUDIT_GROUPS {
                    let changed_keys: Vec<&&str> =
                        keys.iter().filter(|k| new_snap.contains_key(**k)).collect();
                    if changed_keys.is_empty() {
                        continue;
                    }
                    let pick = |snap: &BTreeMap<&str, Option<String>>| {
                        let mut obj = serde_json::Map::new();
                        for k in &changed_keys {
                            obj.insert(
                                (**k).to_string(),
                                snap.get(**k)
                                    .cloned()
                                    .flatten()
                                    .map(Value::String)
                                    .unwrap_or(Value::Null),
                            );
                        }
                        obj
                    };
                    let mut new_obj = pick(&new_snap);
                    if rehire && *field == "employmentInformation" {
                        new_obj.insert("rehire".into(), json!(true));
                    }
                    history.push((
                        field,
                        Some(Value::Object(pick(&old_snap)).to_string()),
                        Some(Value::Object(new_obj).to_string()),
                    ));
                }
            }

            // Scalar update (whitelist; nested/custom stripped).
            let mut sets: Vec<String> = Vec::new();
            let mut binds: Vec<Option<String>> = Vec::new();
            for key in SCALARS {
                if let Some(v) = body_tx.get(*key) {
                    binds.push(v.as_str().map(str::to_string));
                    sets.push(format!("\"{key}\"=${}", binds.len() + 2));
                }
            }
            for key in ["joiningDate", "exitDate", "dateOfBirth", "confirmationDate"] {
                if let Some(v) = body_tx[key].as_str().filter(|v| !v.is_empty()) {
                    binds.push(ec::dhaka_date_only(v));
                    sets.push(format!("\"{key}\"=${}::timestamp", binds.len() + 2));
                }
            }
            if !body_tx["salary"].is_null() {
                binds.push(ec::dec(&body_tx["salary"]).map(|d| d.to_string()));
                sets.push(format!("salary=${}::numeric", binds.len() + 2));
            }
            if rehire {
                // joiningDate already set above; clear exit data.
                sets.push("\"exitDate\"=NULL".into());
                sets.push("\"exitReason\"=NULL".into());
            }
            if !sets.is_empty() {
                let sql = format!(
                    "UPDATE \"Employee\" SET {}, \"updatedAt\"=now() \
                     WHERE tenant_id=$1::uuid AND id=$2",
                    sets.join(", ")
                );
                let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .bind(&emp_id);
                for b in &binds {
                    q = q.bind(b.clone());
                }
                q.execute(&mut *conn).await.map_err(repo::db_err)?;
            }

            // Shift rotation update.
            let rotations = body_tx["shiftRotations"].as_array().cloned();
            let plan: Vec<(i64, String)> = if let Some(pid) = body_tx["shiftPresetId"].as_str() {
                let days: Vec<i64> = match body_tx["shiftDays"].as_array() {
                    Some(a) => a.iter().filter_map(Value::as_i64).collect(),
                    None => vec![0, 1, 2, 3, 4],
                };
                days.into_iter().map(|d| (d, pid.to_string())).collect()
            } else if let Some(rots) = rotations {
                rots.iter()
                    .map(|r| {
                        (
                            r["dayOfWeek"].as_i64().unwrap_or(0),
                            r["shiftPresetId"].as_str().unwrap_or_default().to_string(),
                        )
                    })
                    .collect()
            } else {
                Vec::new()
            };
            for (day, preset_id) in &plan {
                let name = ec::shift_preset_name(conn, t, preset_id).await?;
                let open: Option<(String, String, String)> = sqlx::query_as(
                    "SELECT sa.id, sa.\"shiftPresetId\", sp.name \
                     FROM \"ShiftAssignment\" sa \
                     LEFT JOIN \"ShiftPreset\" sp ON sp.id=sa.\"shiftPresetId\" \
                      AND sp.tenant_id=$1::uuid \
                     WHERE sa.tenant_id=$1::uuid AND sa.\"employeeId\"=$2 \
                      AND sa.\"dayOfWeek\"=$3 AND sa.\"effectiveTo\" IS NULL LIMIT 1",
                )
                .bind(t)
                .bind(&emp_id)
                .bind(day)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                if open.as_ref().map(|o| o.1.as_str()) != Some(preset_id) {
                    if let Some((open_id, _, old_name)) = &open {
                        sqlx::query(
                            "UPDATE \"ShiftAssignment\" SET \"effectiveTo\"=now(), \
                             \"updatedAt\"=now() WHERE tenant_id=$1::uuid AND id=$2",
                        )
                        .bind(t)
                        .bind(open_id)
                        .execute(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                        history.push((
                            "shift",
                            Some(format!("{day}:{old_name}")),
                            Some(format!("{day}:{name}")),
                        ));
                    } else {
                        history.push(("shift", None, Some(format!("{day}:{name}"))));
                    }
                    ec::insert_shift_assignment(
                        conn,
                        t,
                        &emp_id,
                        preset_id,
                        *day,
                        actor_id.as_deref(),
                    )
                    .await?;
                }
            }
            for (field, old, new) in &history {
                ec::insert_history(
                    conn,
                    t,
                    &emp_id,
                    field,
                    old.as_deref(),
                    new.as_deref(),
                    actor_id.as_deref(),
                )
                .await?;
            }
            let emp = ec::employee_detail(conn, t, &emp_id, true, false)
                .await?
                .ok_or_else(|| ApiError::not_found("Employee not found"))?;
            Ok::<_, ApiError>((emp, ba_id))
        })
    })
    .await?;

    // Custom access after main tx (Node order).
    if body.get("customAccessAdds").is_some() || body.get("customAccessRemoves").is_some() {
        let adds = body["customAccessAdds"].as_array().map(|a| {
            sanitize_permissions(
                &a.iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect::<Vec<_>>(),
            )
        });
        let removes = body["customAccessRemoves"].as_array().map(|a| {
            sanitize_permissions(
                &a.iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect::<Vec<_>>(),
            )
        });
        if let Some(adds) = &adds {
            ec::assert_no_escalation(actor_perms.as_deref(), adds, "custom access")?;
        }
        with_tenant(&s.db, t, repo::rw(), |conn| {
            Box::pin(async move {
                // DDL: snake_case text[] columns, not camelCase
                // jsonb (gate-a t-z user_permission_overrides).
                sqlx::query(
                    "INSERT INTO \"user_permission_overrides\" \
                     (tenant_id,id,\"betterAuthUserId\",override_permissions,\
                     denied_permissions,\"createdAt\",\"updatedAt\") \
                     VALUES ($1::uuid,$2,$3,$4,$5,now(),now()) \
                     ON CONFLICT (tenant_id, \"betterAuthUserId\") DO UPDATE SET \
                     override_permissions=CASE WHEN $6 THEN EXCLUDED.override_permissions \
                      ELSE \"user_permission_overrides\".override_permissions END, \
                     denied_permissions=CASE WHEN $7 THEN EXCLUDED.denied_permissions \
                      ELSE \"user_permission_overrides\".denied_permissions END, \
                     \"updatedAt\"=now()",
                )
                .bind(t)
                .bind(repo::new_id())
                .bind(&ba_id)
                .bind(adds.clone().unwrap_or_default())
                .bind(removes.clone().unwrap_or_default())
                .bind(adds.is_some())
                .bind(removes.is_some())
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                Ok::<_, ApiError>(())
            })
        })
        .await?;
    }
    let out = ec::attach_identity(&s, t, emp, None).await?;
    Ok(Json(out))
}
