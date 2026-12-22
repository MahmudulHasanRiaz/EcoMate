//! Thin task handlers (Node tasks.service.ts).
use super::dto::*;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;
#[derive(Clone)]
pub struct TasksState {
    pub db: Arc<DbPool>,
}
fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError::bad("Tenant context required"))
}
fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}
fn page(p: &Option<String>, pp: &Option<String>, def: i64) -> (i64, i64) {
    let page = p
        .as_deref()
        .and_then(|s| s.parse().ok())
        .filter(|v| *v > 0)
        .unwrap_or(1);
    let per = pp
        .as_deref()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(def)
        .clamp(1, 100);
    (page, per)
}

pub async fn list(
    State(s): State<TasksState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (pg, per) = page(&q.page, &q.per_page, 10);
    let status = q
        .status
        .as_deref()
        .map(repo::status_label)
        .transpose()?
        .map(str::to_string);
    let label = q
        .label
        .as_deref()
        .map(repo::label_label)
        .transpose()?
        .map(str::to_string);
    let pri = q
        .priority
        .as_deref()
        .map(repo::priority_label)
        .transpose()?
        .map(str::to_string);
    let sort = match q.sort.as_deref().unwrap_or("createdAt") {
        "createdAt" => "t.\"createdAt\"",
        "updatedAt" => "t.\"updatedAt\"",
        "dueDate" => "t.\"dueDate\"",
        "title" => "t.title",
        "priority" => "t.priority",
        "status" => "t.status",
        "displayId" => "t.\"displayId\"",
        f => return Err(ApiError::bad(format!("Invalid task sort field: {f}"))),
    };
    let dir = match q.order.as_deref().unwrap_or("desc") {
        "asc" => "ASC NULLS LAST",
        "desc" => "DESC NULLS FIRST",
        o => return Err(ApiError::bad(format!("Invalid task sort order: {o}"))),
    };
    let search = q.search.clone();
    let assigned = q.assigned_employee_id.clone();
    let out=with_tenant(&s.db,t,ro(),|conn|Box::pin(async move{
  let sql=format!(r#"SELECT {} AS j,count(*) OVER() AS total FROM "Task" t {} WHERE t.tenant_id=$1
   AND ($2::text IS NULL OR t.title ILIKE $2 ESCAPE '\' OR t.description ILIKE $2 ESCAPE '\')
   AND ($3::text IS NULL OR t.status=$3::"TaskStatus") AND ($4::text IS NULL OR t.label=$4::"TaskLabel")
   AND ($5::text IS NULL OR t.priority=$5::"TaskPriority") AND ($6::text IS NULL OR t."assignedEmployeeId"=$6)
   ORDER BY {sort} {dir} LIMIT $7 OFFSET $8"#,repo::TASK_JSON,repo::JOINS);
  let pat=search.map(|x|format!("%{}%",repo::escape_like(&x)));
  let rows:Vec<(Value,i64)>=sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str())).bind(t).bind(pat).bind(status).bind(label).bind(pri).bind(assigned).bind(per).bind((pg-1)*per).fetch_all(&mut *conn).await.map_err(repo::db_err)?;
  let total=rows.first().map(|r|r.1).unwrap_or(0);
  Ok::<_,ApiError>(json!({"data":rows.into_iter().map(|r|r.0).collect::<Vec<_>>(),"meta":repo::meta(total,pg,per)}))
 })).await?;
    Ok(Json(out))
}

pub async fn get_one(
    State(s): State<TasksState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out=with_tenant(&s.db,t,ro(),|conn|Box::pin(async move{
  let mut task=repo::one(conn,t,&id).await?.ok_or_else(||ApiError::not_found("Task not found"))?;
  let sql=format!(r#"SELECT {} || jsonb_build_object('employee',CASE WHEN e.id IS NULL THEN NULL ELSE jsonb_build_object('id',e.id,'employeeId',e."employeeId",'betterAuthUserId',e."betterAuthUserId",'betterAuthUser',jsonb_build_object('name',COALESCE(NULLIF(TRIM(COALESCE(up."firstName",'')||' '||COALESCE(up."lastName",'')),''),''),'email',COALESCE(up.email,''),'image',NULL)) END) AS j FROM "TaskTimeEntry" te LEFT JOIN "Employee" e ON e.id=te."employeeId" AND e.tenant_id=$1 LEFT JOIN "UserProfile" up ON up."betterAuthUserId"=e."betterAuthUserId" AND up.tenant_id=$1 WHERE te.tenant_id=$1 AND te."taskId"=$2 ORDER BY te."startedAt" DESC,te.id DESC LIMIT 20"#,repo::entry_json());
  let rows:Vec<(Value,)>=sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str())).bind(t).bind(&id).fetch_all(&mut *conn).await.map_err(repo::db_err)?;
  if let Some(o)=task.as_object_mut(){o.insert("timeEntries".into(),Value::Array(rows.into_iter().map(|r|r.0).collect()));}
  Ok::<_,ApiError>(task)})).await?;
    Ok(Json(out))
}

pub async fn create(
    State(s): State<TasksState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(d): Json<CreateTask>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let title = d
        .title
        .clone()
        .filter(|x| !x.is_empty())
        .ok_or_else(|| ApiError::bad("title must be longer than or equal to 1 characters"))?;
    let status = d
        .status
        .as_deref()
        .map(repo::status_label)
        .transpose()?
        .map(str::to_string);
    let label = d
        .label
        .as_deref()
        .map(repo::label_label)
        .transpose()?
        .map(str::to_string);
    let pri = d
        .priority
        .as_deref()
        .map(repo::priority_label)
        .transpose()?
        .map(str::to_string);
    let uid = user.map(|Extension(u)| u.user_id).unwrap_or_default();
    let now = time::OffsetDateTime::now_utc();
    let prefix = format!(
        "TASK-{:02}{:02}{:02}",
        now.year() % 100,
        now.month() as u8,
        now.day()
    );
    let out=with_tenant(&s.db,t,TxOptions::default(),|conn|Box::pin(async move{
  let last:Option<(String,)>=sqlx::query_as(r#"SELECT "displayId" FROM "Task" WHERE tenant_id=$1 AND "displayId" LIKE $2 ESCAPE '\' ORDER BY "displayId" DESC LIMIT 1"#).bind(t).bind(format!("{}%",repo::escape_like(&prefix))).fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
  let next=last.and_then(|r|r.0.rsplit('-').next().and_then(|x|x.parse::<i64>().ok())).unwrap_or(0)+1;
  let display=format!("{prefix}-{next:04}");let id=Uuid::new_v4().to_string();
  sqlx::query(r#"INSERT INTO "Task" (tenant_id,id,"displayId",title,status,label,priority,assignee,"assignedEmployeeId",description,"dueDate","estimatedMinutes","actualMinutes","createdById","createdAt","updatedAt") VALUES ($1,$2,$3,$4,COALESCE($5::"TaskStatus",'todo'),COALESCE($6::"TaskLabel",'feature'),COALESCE($7::"TaskPriority",'medium'),$8,$9,$10,($11::timestamptz AT TIME ZONE 'UTC'),$12,0,$13,(now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))"#)
   .bind(t).bind(&id).bind(display).bind(title).bind(status).bind(label).bind(pri).bind(d.assignee).bind(d.assigned_employee_id).bind(d.description).bind(d.due_date).bind(d.estimated_minutes).bind(uid).execute(&mut *conn).await.map_err(repo::db_err)?;
  repo::one(conn,t,&id).await?.ok_or_else(||ApiError::not_found("Task not found"))
 })).await?;
    Ok(Json(out))
}

pub async fn update(
    State(s): State<TasksState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(d): Json<UpdateTask>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let status = d
        .status
        .as_deref()
        .map(repo::status_label)
        .transpose()?
        .map(str::to_string);
    let label = d
        .label
        .as_deref()
        .map(repo::label_label)
        .transpose()?
        .map(str::to_string);
    let pri = d
        .priority
        .as_deref()
        .map(repo::priority_label)
        .transpose()?
        .map(str::to_string);
    let out=with_tenant(&s.db,t,TxOptions::default(),|conn|Box::pin(async move{
  // Node strips undefined; COALESCE keeps absent fields (explicit null also keeps — golden pin).
  let r=sqlx::query(r#"UPDATE "Task" SET title=COALESCE($3,title),status=COALESCE($4::"TaskStatus",status),label=COALESCE($5::"TaskLabel",label),priority=COALESCE($6::"TaskPriority",priority),assignee=COALESCE($7,assignee),"assignedEmployeeId"=COALESCE($8,"assignedEmployeeId"),"estimatedMinutes"=COALESCE($9,"estimatedMinutes"),description=COALESCE($10,description),"dueDate"=COALESCE(($11::timestamptz AT TIME ZONE 'UTC'),"dueDate"),"updatedAt"=(now() AT TIME ZONE 'UTC') WHERE tenant_id=$1 AND id=$2"#)
   .bind(t).bind(&id).bind(d.title).bind(status).bind(label).bind(pri).bind(d.assignee).bind(d.assigned_employee_id).bind(d.estimated_minutes).bind(d.description).bind(d.due_date).execute(&mut *conn).await.map_err(repo::db_err)?;
  if r.rows_affected()==0{return Err(ApiError::not_found("Task not found"));}
  repo::one(conn,t,&id).await?.ok_or_else(||ApiError::not_found("Task not found"))
 })).await?;
    Ok(Json(out))
}

pub async fn remove(
    State(s): State<TasksState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let r = sqlx::query(r#"DELETE FROM "Task" WHERE tenant_id=$1 AND id=$2"#)
                .bind(t)
                .bind(&id)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            if r.rows_affected() == 0 {
                return Err(ApiError::not_found("Task not found"));
            }
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({"message":"Task deleted successfully"})))
}

pub async fn bulk_delete(
    State(s): State<TasksState>,
    ctx: Option<Extension<TenantContext>>,
    Json(d): Json<BulkIds>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let n = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let r = sqlx::query(r#"DELETE FROM "Task" WHERE tenant_id=$1 AND id=ANY($2::text[])"#)
                .bind(t)
                .bind(&d.ids)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.rows_affected())
        })
    })
    .await?;
    Ok(Json(
        json!({"message":format!("{n} tasks deleted successfully")}),
    ))
}
pub async fn bulk_update(
    State(s): State<TasksState>,
    ctx: Option<Extension<TenantContext>>,
    Json(d): Json<BulkIds>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let status = d
        .status
        .as_deref()
        .map(repo::status_label)
        .transpose()?
        .map(str::to_string);
    let pri = d
        .priority
        .as_deref()
        .map(repo::priority_label)
        .transpose()?
        .map(str::to_string);
    let n=with_tenant(&s.db,t,TxOptions::default(),|conn|Box::pin(async move{
  let r=sqlx::query(r#"UPDATE "Task" SET status=COALESCE($3::"TaskStatus",status),priority=COALESCE($4::"TaskPriority",priority),"updatedAt"=(now() AT TIME ZONE 'UTC') WHERE tenant_id=$1 AND id=ANY($2::text[])"#).bind(t).bind(&d.ids).bind(status).bind(pri).execute(&mut *conn).await.map_err(repo::db_err)?;Ok::<_,ApiError>(r.rows_affected())})).await?;
    Ok(Json(
        json!({"message":format!("{n} tasks updated successfully")}),
    ))
}

async fn insert_entry(
    s: &TasksState,
    t: Uuid,
    task: String,
    emp: String,
    notes: Option<String>,
    source: String,
) -> Result<Value, ApiError> {
    with_tenant(&s.db,t,TxOptions::default(),|conn|Box::pin(async move{
  let id=Uuid::new_v4().to_string();
  let sql=format!(r#"INSERT INTO "TaskTimeEntry" AS te (tenant_id,id,"taskId","employeeId","startedAt","endedAt","durationSec",status,notes,source,"createdAt","updatedAt") VALUES ($1,$2,$3,$4,(now() AT TIME ZONE 'UTC'),NULL,0,'active',$5,$6,(now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC')) RETURNING {} AS j"#,repo::entry_json());
  let r:(Value,)=sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str())).bind(t).bind(id).bind(task).bind(emp).bind(notes).bind(source).fetch_one(&mut *conn).await.map_err(repo::db_err)?;Ok::<_,ApiError>(r.0)})).await
}

pub async fn start_timer(
    State(s): State<TasksState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(d): Json<TimerBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let emp = d
        .employee_id
        .clone()
        .ok_or_else(|| ApiError::bad("employeeId must be a string"))?;
    let (id2, emp2) = (id.clone(), emp.clone());
    with_tenant(&s.db,t,TxOptions::default(),|conn|Box::pin(async move{
  let (id,emp)=(id2,emp2);
  let task:Option<(Option<String>,String)>=sqlx::query_as(r#"SELECT "assignedEmployeeId",status::text FROM "Task" WHERE tenant_id=$1 AND id=$2 FOR UPDATE"#).bind(t).bind(&id).fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
  let (assigned,status)=task.ok_or_else(||ApiError::not_found("Task not found"))?;
  let ex:Option<(String,)>=sqlx::query_as(r#"SELECT id FROM "TaskTimeEntry" WHERE tenant_id=$1 AND "taskId"=$2 AND "employeeId"=$3 AND status='active' LIMIT 1"#).bind(t).bind(&id).bind(&emp).fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
  if ex.is_some(){return Err(ApiError::bad("A timer is already running for this task. Pause or stop it first."));}
  if assigned.is_none(){sqlx::query(r#"UPDATE "Task" SET "assignedEmployeeId"=$3,status='in progress'::"TaskStatus","updatedAt"=(now() AT TIME ZONE 'UTC') WHERE tenant_id=$1 AND id=$2"#).bind(t).bind(&id).bind(&emp).execute(&mut *conn).await.map_err(repo::db_err)?;}
  else if status=="todo"||status=="backlog"{sqlx::query(r#"UPDATE "Task" SET status='in progress'::"TaskStatus","updatedAt"=(now() AT TIME ZONE 'UTC') WHERE tenant_id=$1 AND id=$2"#).bind(t).bind(&id).execute(&mut *conn).await.map_err(repo::db_err)?;}
  Ok::<_,ApiError>(())})).await?;
    Ok(Json(
        insert_entry(
            &s,
            t,
            id.clone(),
            emp.clone(),
            d.notes,
            d.source.clone().unwrap_or_else(|| "timer".into()),
        )
        .await?,
    ))
}

async fn finish(
    s: &TasksState,
    t: Uuid,
    task: String,
    d: &TimerBody,
    new_status: &'static str,
    mark_done: bool,
) -> Result<Value, ApiError> {
    let emp = d
        .employee_id
        .clone()
        .ok_or_else(|| ApiError::bad("employeeId must be a string"))?;
    let notes = d.notes.clone();
    with_tenant(&s.db,t,TxOptions::default(),|conn|Box::pin(async move{
  let sql=format!(r#"SELECT {} AS j,te.id,EXTRACT(EPOCH FROM ((now() AT TIME ZONE 'UTC')-te."startedAt"))::bigint FROM "TaskTimeEntry" te WHERE te.tenant_id=$1 AND te."taskId"=$2 AND te."employeeId"=$3 AND te.status='active' ORDER BY te."startedAt" ASC,te.id ASC LIMIT 1 FOR UPDATE"#,repo::entry_json());
  let row:Option<(Value,String,i64)>=sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str())).bind(t).bind(&task).bind(&emp).fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
  let (_,eid,elapsed)=row.ok_or_else(||ApiError::not_found("No active timer found for this task"))?;
  let sql2=format!(r#"UPDATE "TaskTimeEntry" AS te SET "endedAt"=(now() AT TIME ZONE 'UTC'),"durationSec"=$3,status=$4::"TaskTimeEntryStatus",notes=COALESCE($5,notes),"updatedAt"=(now() AT TIME ZONE 'UTC') WHERE te.tenant_id=$1 AND te.id=$2 RETURNING {} AS j"#,repo::entry_json());
  let r:(Value,)=sqlx::query_as(sqlx::AssertSqlSafe(sql2.as_str())).bind(t).bind(eid).bind(elapsed.max(0)).bind(new_status).bind(&notes).fetch_one(&mut *conn).await.map_err(repo::db_err)?;
  if mark_done{sqlx::query(r#"UPDATE "Task" SET status='done'::"TaskStatus","updatedAt"=(now() AT TIME ZONE 'UTC') WHERE tenant_id=$1 AND id=$2"#).bind(t).bind(&task).execute(&mut *conn).await.map_err(repo::db_err)?;}
  repo::recalc(conn,t,&task).await?;Ok::<_,ApiError>(r.0)})).await
}
pub async fn pause_timer(
    State(s): State<TasksState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(d): Json<TimerBody>,
) -> HandlerResult {
    Ok(Json(
        finish(&s, tenant(&ctx)?, id, &d, "paused", false).await?,
    ))
}
pub async fn stop_timer(
    State(s): State<TasksState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(d): Json<TimerBody>,
) -> HandlerResult {
    let md = d.mark_done.unwrap_or(false);
    Ok(Json(
        finish(&s, tenant(&ctx)?, id, &d, "completed", md).await?,
    ))
}
pub async fn resume_timer(
    State(s): State<TasksState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(d): Json<TimerBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let emp = d
        .employee_id
        .clone()
        .ok_or_else(|| ApiError::bad("employeeId must be a string"))?;
    let (id2, emp2) = (id.clone(), emp.clone());
    let src=with_tenant(&s.db,t,ro(),|conn|Box::pin(async move{
  let (id,emp)=(id2,emp2);
  let paused:Option<(String,Option<String>)>=sqlx::query_as(r#"SELECT source,notes FROM "TaskTimeEntry" WHERE tenant_id=$1 AND "taskId"=$2 AND "employeeId"=$3 AND status='paused' ORDER BY "startedAt" DESC,id DESC LIMIT 1"#).bind(t).bind(&id).bind(&emp).fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
  let (source,_)=paused.ok_or_else(||ApiError::not_found("No paused timer found for this task"))?;
  let ex:Option<(String,)>=sqlx::query_as(r#"SELECT id FROM "TaskTimeEntry" WHERE tenant_id=$1 AND "taskId"=$2 AND "employeeId"=$3 AND status='active' LIMIT 1"#).bind(t).bind(&id).bind(&emp).fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
  if ex.is_some(){return Err(ApiError::bad("A timer is already running for this task. Pause or stop it first."));}
  Ok::<_,ApiError>(source)})).await?;
    Ok(Json(
        insert_entry(&s, t, id.clone(), emp.clone(), d.notes, src).await?,
    ))
}
pub async fn log_time(
    State(s): State<TasksState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(d): Json<TimerBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let emp = d
        .employee_id
        .clone()
        .ok_or_else(|| ApiError::bad("employeeId must be a string"))?;
    let mins = d
        .duration_minutes
        .filter(|v| *v >= 1)
        .ok_or_else(|| ApiError::bad("durationMinutes must not be less than 1"))?;
    let out=with_tenant(&s.db,t,TxOptions::default(),|conn|Box::pin(async move{
  let ex:Option<(String,)>=sqlx::query_as(r#"SELECT id FROM "Task" WHERE tenant_id=$1 AND id=$2"#).bind(t).bind(&id).fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
  if ex.is_none(){return Err(ApiError::not_found("Task not found"));}
  let eid=Uuid::new_v4().to_string();let dur=mins*60;
  let sql=format!(r#"INSERT INTO "TaskTimeEntry" AS te (tenant_id,id,"taskId","employeeId","startedAt","endedAt","durationSec",status,notes,source,"createdAt","updatedAt") VALUES ($1,$2,$3,$4,COALESCE(($5::timestamptz AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC')-make_interval(secs=>$6)),COALESCE(($5::timestamptz AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC')-make_interval(secs=>$6))+make_interval(secs=>$6),$6,'completed',$7,'manual',(now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC')) RETURNING {} AS j"#,repo::entry_json());
  let r:(Value,)=sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str())).bind(t).bind(eid).bind(&id).bind(&emp).bind(&d.started_at).bind(dur).bind(&d.notes).fetch_one(&mut *conn).await.map_err(repo::db_err)?;
  repo::recalc(conn,t,&id).await?;Ok::<_,ApiError>(r.0)})).await?;
    Ok(Json(out))
}
pub async fn time_entries(
    State(s): State<TasksState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (pg, per) = page(&q.page, &q.per_page, 20);
    let out=with_tenant(&s.db,t,ro(),|conn|Box::pin(async move{
  let ex:Option<(String,)>=sqlx::query_as(r#"SELECT id FROM "Task" WHERE tenant_id=$1 AND id=$2"#).bind(t).bind(&id).fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
  if ex.is_none(){return Err(ApiError::not_found("Task not found"));}
  let sql=format!(r#"SELECT {} || jsonb_build_object('employee',CASE WHEN e.id IS NULL THEN NULL ELSE jsonb_build_object('id',e.id,'employeeId',e."employeeId",'betterAuthUserId',e."betterAuthUserId",'betterAuthUser',jsonb_build_object('name',COALESCE(NULLIF(TRIM(COALESCE(up."firstName",'')||' '||COALESCE(up."lastName",'')),''),''),'image',NULL)) END) AS j,count(*) OVER() AS total FROM "TaskTimeEntry" te LEFT JOIN "Employee" e ON e.id=te."employeeId" AND e.tenant_id=$1 LEFT JOIN "UserProfile" up ON up."betterAuthUserId"=e."betterAuthUserId" AND up.tenant_id=$1 WHERE te.tenant_id=$1 AND te."taskId"=$2 ORDER BY te."startedAt" DESC,te.id DESC LIMIT $3 OFFSET $4"#,repo::entry_json());
  let rows:Vec<(Value,i64)>=sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str())).bind(t).bind(&id).bind(per).bind((pg-1)*per).fetch_all(&mut *conn).await.map_err(repo::db_err)?;
  let total=rows.first().map(|r|r.1).unwrap_or(0);
  Ok::<_,ApiError>(json!({"data":rows.into_iter().map(|r|r.0).collect::<Vec<_>>(),"meta":repo::meta(total,pg,per)}))})).await?;
    Ok(Json(out))
}
pub async fn employee_tasks(
    State(s): State<TasksState>,
    ctx: Option<Extension<TenantContext>>,
    Path(emp): Path<String>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let lq = ListQuery {
        page: q.page,
        per_page: q.per_page,
        status: q.status,
        assigned_employee_id: Some(emp),
        ..Default::default()
    };
    list(State(s), ctx, Query(lq)).await
}
pub async fn productivity(
    State(s): State<TasksState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ProductivityQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (pg, per) = page(&q.page, &q.per_page, 20);
    // Dhaka day bounds: from/to are YYYY-MM-DD; default month start..tomorrow (Node).
    let out=with_tenant(&s.db,t,ro(),|conn|Box::pin(async move{
  let rows:Vec<(Value,i64)>=sqlx::query_as(r#"WITH bounds AS (SELECT
    COALESCE(($2::date::timestamp AT TIME ZONE 'Asia/Dhaka') AT TIME ZONE 'UTC', date_trunc('month',(now() AT TIME ZONE 'Asia/Dhaka')) ) AS s,
    COALESCE((($3::date+1)::timestamp AT TIME ZONE 'Asia/Dhaka') AT TIME ZONE 'UTC', (now() AT TIME ZONE 'UTC')+interval '1 day') AS e),
   emps AS (SELECT e.id,e."employeeId",e."betterAuthUserId",e."profilePictureUrl",d.name AS dept,g.name AS desig,
     COALESCE(NULLIF(TRIM(COALESCE(up."firstName",'')||' '||COALESCE(up."lastName",'')),''),'Unknown') AS name,COALESCE(up.email,'') AS email
     FROM "Employee" e LEFT JOIN "Department" d ON d.id=e."departmentId" AND d.tenant_id=$1
     LEFT JOIN "Designation" g ON g.id=e."designationId" AND g.tenant_id=$1
     LEFT JOIN "UserProfile" up ON up."betterAuthUserId"=e."betterAuthUserId" AND up.tenant_id=$1
     WHERE e.tenant_id=$1 AND e.status='active' AND ($4::text IS NULL OR e."departmentId"=$4) AND ($5::text IS NULL OR e.id=$5))
   SELECT jsonb_build_object('employeeId',em.id,'employeeCode',em."employeeId",'name',em.name,'email',em.email,'avatar',em."profilePictureUrl",'department',em.dept,'designation',em.desig,
    'assigned',a.n,'completed',c.n,'pending',GREATEST(0,a.n-c.n),
    'completionRate',CASE WHEN a.n>0 THEN ROUND(c.n*1000.0/a.n)/10 ELSE 0 END,
    'timeSpentMinutes',CEIL(te.sum_sec/60.0)::int,'avgTaskDurationMinutes',CEIL(te.avg_sec/60.0)::int,
    '_sumSec',te.sum_sec,'_avgSec',te.avg_sec) AS j,(SELECT count(*) FROM emps) AS total
   FROM emps em,bounds b
   LEFT JOIN LATERAL (SELECT count(*)::int n FROM "Task" WHERE tenant_id=$1 AND "assignedEmployeeId"=em.id AND "createdAt">=b.s AND "createdAt"<b.e) a ON true
   LEFT JOIN LATERAL (SELECT count(*)::int n FROM "Task" WHERE tenant_id=$1 AND "assignedEmployeeId"=em.id AND status='done'::"TaskStatus" AND "updatedAt">=b.s AND "updatedAt"<b.e) c ON true
   LEFT JOIN LATERAL (SELECT COALESCE(SUM("durationSec"),0)::bigint sum_sec,COALESCE(AVG("durationSec"),0)::float8 avg_sec FROM "TaskTimeEntry" WHERE tenant_id=$1 AND "employeeId"=em.id AND "startedAt">=b.s AND "startedAt"<b.e) te ON true
   ORDER BY em.id LIMIT $6 OFFSET $7"#)
   .bind(t).bind(&q.from).bind(&q.to).bind(&q.department_id).bind(&q.employee_id).bind(per).bind((pg-1)*per).fetch_all(&mut *conn).await.map_err(repo::db_err)?;
  let total=rows.first().map(|r|r.1).unwrap_or(0);
  let mut data=Vec::new();let (mut ta,mut tc,mut ts)=(0i64,0i64,0i64);
  for (mut v,_) in rows{let sum=v.get("_sumSec").and_then(Value::as_i64).unwrap_or(0);let avg=v.get("_avgSec").and_then(Value::as_f64).unwrap_or(0.0);
   ta+=v.get("assigned").and_then(Value::as_i64).unwrap_or(0);tc+=v.get("completed").and_then(Value::as_i64).unwrap_or(0);ts+=sum;
   if let Some(o)=v.as_object_mut(){o.remove("_sumSec");o.remove("_avgSec");o.insert("timeSpentDisplay".into(),json!(repo::format_duration(sum)));o.insert("avgTaskDurationDisplay".into(),json!(repo::format_duration(avg as i64)));}
   data.push(v);}
  Ok::<_,ApiError>(json!({"data":data,"summary":{"totalAssigned":ta,"totalCompleted":tc,"totalPending":(ta-tc).max(0),"totalTimeSpentMinutes":(ts+59)/60,"completionRate":if ta>0{(tc as f64*1000.0/ta as f64).round()/10.0}else{0.0}},
   "meta":{"page":pg,"perPage":per,"total":total,"totalPages":(total+per-1)/per,"from":q.from,"to":q.to,"dateSemantics":{"assigned":"Task.createdAt within date range","completed":"Task.status=done AND Task.updatedAt within date range","timeSpent":"TaskTimeEntry.startedAt within date range"}}}))
 })).await?;
    Ok(Json(out))
}
