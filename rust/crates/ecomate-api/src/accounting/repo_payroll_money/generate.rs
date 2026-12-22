use super::*;

/// Period bounds reduced to Dhaka date-only by the handler
/// (Node toDhakaDateOnly + computePeriodKey).
pub struct PeriodBounds {
    /// periodStart wall-as-UTC timestamp text (midnight).
    pub start_ts: String,
    /// periodEnd wall-as-UTC timestamp text (midnight).
    pub end_ts: String,
    /// periodStart epoch ms (UTC midnight of the Dhaka date).
    pub start_ms: i64,
    /// periodEnd epoch ms.
    pub end_ms: i64,
    /// YYYY-MM period identity.
    pub period_key: String,
}

struct Item {
    kind: &'static str,
    label: String,
    amount: Decimal,
}

/// generatePayslipMoney: guard + snapshot reads + payslip/items +
/// commission claims in ONE tx under the employee row lock.
pub async fn generate_payslip(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    employee_id: &str,
    period: &PeriodBounds,
) -> Result<Value, ApiError> {
    let emp = sqlx::query(
        "SELECT extract(epoch FROM (e.\"joiningDate\" AT TIME ZONE 'UTC'))::text \
         AS joining_epoch FROM \"Employee\" e \
         WHERE e.tenant_id = $1::uuid AND e.id = $2 LIMIT 1 FOR UPDATE OF e",
    )
    .bind(tenant_id)
    .bind(employee_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(emp) = emp else {
        return Err(not_found(format!(
            "Employee with ID {employee_id} not found"
        )));
    };
    let joining_ms = parse_dec(&emp.get::<String, _>("joining_epoch")) * Decimal::from(1000);

    let structure = sqlx::query(
        "SELECT s.\"basicSalary\"::text AS basic, \
         s.\"houseAllowance\"::text AS house, \
         s.\"medicalAllowance\"::text AS medical, \
         s.\"transportAllowance\"::text AS transport, \
         s.\"otherAllowance\"::text AS other, \
         s.\"taxDeduction\"::text AS tax, \
         s.\"insuranceDeduction\"::text AS insurance, \
         s.\"otherDeduction\"::text AS other_ded \
         FROM \"SalaryStructure\" s \
         WHERE s.tenant_id = $1::uuid AND s.\"employeeId\" = $2 \
         AND s.\"isActive\" = true AND s.\"effectiveFrom\" <= $3::timestamp \
         AND (s.\"effectiveTo\" IS NULL OR s.\"effectiveTo\" >= $4::timestamp) \
         ORDER BY s.id ASC LIMIT 1",
    )
    .bind(tenant_id)
    .bind(employee_id)
    .bind(&period.end_ts)
    .bind(&period.start_ts)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(structure) = structure else {
        return Err(bad("No active salary structure for this period".to_string()));
    };

    let existing: Option<String> = sqlx::query_scalar(
        "SELECT p.id FROM \"Payslip\" p WHERE p.tenant_id = $1::uuid \
         AND p.\"employeeId\" = $2 AND p.\"periodKey\" = $3 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(employee_id)
    .bind(&period.period_key)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if existing.is_some() {
        return Err(conflict("Payslip already exists for this period"));
    }

    // Pro-rata ratio: exact division of integer ms spans,
    // clamped 0..1, same tenure semantics as Node.
    let span_ms = period.end_ms - period.start_ms;
    let mut ratio = Decimal::ONE;
    if span_ms > 0 {
        let effective_start = joining_ms.max(Decimal::from(period.start_ms));
        ratio = (Decimal::from(period.end_ms) - effective_start) / Decimal::from(span_ms);
        if ratio < Decimal::ZERO {
            ratio = Decimal::ZERO;
        }
        if ratio > Decimal::ONE {
            ratio = Decimal::ONE;
        }
    }

    let ledger = |table: &'static str| {
        format!(
            "SELECT l.type::text AS type, l.amount::text AS amount, l.reason \
             FROM \"{table}\" l WHERE l.tenant_id = $1::uuid \
             AND l.\"employeeId\" = $2 AND l.status::text = 'approved' \
             AND (l.\"applicableFrom\" IS NULL \
                  OR l.\"applicableFrom\" <= $3::timestamp) \
             AND (l.\"applicableTo\" IS NULL \
                  OR l.\"applicableTo\" >= $4::timestamp) ORDER BY l.id ASC"
        )
    };
    let mut ledger_items: Vec<Item> = Vec::new();
    let mut ledger_earnings_total = Decimal::ZERO;
    let mut ledger_deductions_total = Decimal::ZERO;
    for (table, kind) in [
        ("EmployeeEarning", "earnings"),
        ("EmployeeDeduction", "deductions"),
    ] {
        let sql = ledger(table);
        let rows = sqlx::query(AssertSqlSafe(sql.as_str()))
            .bind(tenant_id)
            .bind(employee_id)
            .bind(&period.end_ts)
            .bind(&period.start_ts)
            .fetch_all(&mut *conn)
            .await
            .map_err(db_err)?;
        for r in &rows {
            let reason: String = r.get("reason");
            let label = if reason.is_empty() {
                r.get::<String, _>("type")
            } else {
                reason
            };
            let amount = parse_dec(&r.get::<String, _>("amount"));
            if kind == "earnings" {
                ledger_earnings_total += amount;
            } else {
                ledger_deductions_total += amount;
            }
            ledger_items.push(Item {
                kind,
                label,
                amount,
            });
        }
    }
    // Node item order: prorated, structure deductions, ledger
    // earnings, ledger deductions, commission v1, v2. Split the
    // combined ledger vec back into its two halves by kind.
    let (ledger_earning_items, ledger_deduction_items): (Vec<Item>, Vec<Item>) =
        ledger_items.into_iter().partition(|i| i.kind == "earnings");

    let commission_v1 = sqlx::query(
        "SELECT c.id, c.amount::text AS amount FROM \"CommissionEarning\" c \
         WHERE c.tenant_id = $1::uuid AND c.\"employeeId\" = $2 \
         AND c.status::text = 'approved' AND c.\"payslipId\" IS NULL \
         AND c.\"createdAt\" >= $3::timestamp \
         AND c.\"createdAt\" <= $4::timestamp \
         AND NOT EXISTS (SELECT 1 FROM \"CommissionReversal\" r \
          WHERE r.tenant_id = $1::uuid AND r.\"commissionEarningId\" = c.id) \
         ORDER BY c.id ASC FOR UPDATE OF c",
    )
    .bind(tenant_id)
    .bind(employee_id)
    .bind(&period.start_ts)
    .bind(&period.end_ts)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let commission_v2 = sqlx::query(
        "SELECT c.id, c.amount::text AS amount, \
         COALESCE((SELECT SUM(r.amount) FROM \"CommissionReversalV2\" r \
          WHERE r.tenant_id = $1::uuid AND r.\"ledgerId\" = c.id), 0)::text \
          AS reversed \
         FROM \"CommissionLedgerV2\" c \
         WHERE c.tenant_id = $1::uuid AND c.\"employeeId\" = $2 \
         AND c.status::text = 'approved' AND c.\"payslipId\" IS NULL \
         AND c.\"qualifiedAt\" >= $3::timestamp \
         AND c.\"qualifiedAt\" <= $4::timestamp \
         ORDER BY c.id ASC FOR UPDATE OF c",
    )
    .bind(tenant_id)
    .bind(employee_id)
    .bind(&period.start_ts)
    .bind(&period.end_ts)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;

    let prorated: Vec<Item> = [
        ("Basic Salary", "basic"),
        ("House Allowance", "house"),
        ("Medical Allowance", "medical"),
        ("Transport Allowance", "transport"),
        ("Other Allowance", "other"),
    ]
    .iter()
    .map(|(label, col)| Item {
        kind: "earnings",
        label: (*label).to_string(),
        // Rounding-once: each prorated item is a persist boundary.
        amount: round_money(parse_dec(&structure.get::<String, _>(*col)) * ratio),
    })
    .collect();
    let structure_deductions: Vec<Item> = [
        ("Tax", "tax"),
        ("Insurance", "insurance"),
        ("Other Deduction", "other_ded"),
    ]
    .iter()
    .map(|(label, col)| Item {
        kind: "deductions",
        label: (*label).to_string(),
        amount: parse_dec(&structure.get::<String, _>(*col)),
    })
    .collect();
    let commission_items: Vec<Item> = commission_v1
        .iter()
        .map(|c| Item {
            kind: "earnings",
            label: "Commission".to_string(),
            amount: parse_dec(&c.get::<String, _>("amount")),
        })
        .collect();
    let v2_items: Vec<Item> = commission_v2
        .iter()
        .map(|r| {
            round_money(
                parse_dec(&r.get::<String, _>("amount"))
                    - parse_dec(&r.get::<String, _>("reversed")),
            )
        })
        .filter(|net| *net > Decimal::ZERO)
        .map(|net| Item {
            kind: "earnings",
            label: "Commission".to_string(),
            amount: net,
        })
        .collect();

    let sum = |items: &[Item]| items.iter().map(|i| i.amount).sum::<Decimal>();
    let gross_earnings =
        sum(&prorated) + ledger_earnings_total + sum(&commission_items) + sum(&v2_items);
    let total_deductions = sum(&structure_deductions) + ledger_deductions_total;
    let net_pay = round_money(gross_earnings - total_deductions);

    let payslip_id = Uuid::new_v4().to_string();
    let inserted = sqlx::query(
        "INSERT INTO \"Payslip\" (tenant_id, id, \"employeeId\", \
         \"periodStart\", \"periodEnd\", \"periodKey\", \"totalEarnings\", \
         \"totalDeductions\", \"netPay\", status, \"generatedAt\", \
         \"createdAt\", \"updatedAt\") VALUES ($1::uuid, $2, $3, \
         $4::timestamp, $5::timestamp, $6, $7::numeric, $8::numeric, \
         $9::numeric, 'draft', (now() AT TIME ZONE 'UTC'), \
         (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) \
         RETURNING id",
    )
    .bind(tenant_id)
    .bind(&payslip_id)
    .bind(employee_id)
    .bind(&period.start_ts)
    .bind(&period.end_ts)
    .bind(&period.period_key)
    .bind(dec(gross_earnings))
    .bind(dec(total_deductions))
    .bind(dec(net_pay))
    .fetch_one(&mut *conn)
    .await;
    if let Err(e) = inserted {
        // Exactly-once rests on [employeeId, periodKey] unique.
        if e.as_database_error()
            .and_then(|d| d.code())
            .is_some_and(|c| c == "23505")
        {
            return Err(conflict("Payslip already exists for this period"));
        }
        return Err(db_err(e));
    }

    let items: Vec<Item> = prorated
        .into_iter()
        .chain(structure_deductions)
        .chain(ledger_earning_items)
        .chain(ledger_deduction_items)
        .chain(commission_items)
        .chain(v2_items)
        .collect();
    for item in &items {
        sqlx::query(
            "INSERT INTO \"PayslipItem\" (tenant_id, id, \"payslipId\", \
             type, label, amount) VALUES ($1::uuid, $2, $3, $4, $5, $6::numeric)",
        )
        .bind(tenant_id)
        .bind(Uuid::new_v4().to_string())
        .bind(&payslip_id)
        .bind(item.kind)
        .bind(&item.label)
        .bind(dec(item.amount))
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }

    // Snapshot claim, count-asserted: every earning that fed this
    // payslip must be claimed by it, or the tx rolls back. Node
    // claims ALL locked v2 rows, incl. fully-reversed (net<=0).
    for (table, ids) in [
        (
            "CommissionLedgerV2",
            commission_v2
                .iter()
                .map(|r| r.get::<String, _>("id"))
                .collect::<Vec<_>>(),
        ),
        (
            "CommissionEarning",
            commission_v1
                .iter()
                .map(|r| r.get::<String, _>("id"))
                .collect::<Vec<_>>(),
        ),
    ] {
        if ids.is_empty() {
            continue;
        }
        let sql = format!(
            "UPDATE \"{table}\" SET \"payslipId\" = $3 \
             WHERE tenant_id = $1::uuid AND id = ANY($2::text[]) \
             AND \"payslipId\" IS NULL RETURNING id"
        );
        let claimed = sqlx::query(AssertSqlSafe(sql.as_str()))
            .bind(tenant_id)
            .bind(&ids)
            .bind(&payslip_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(db_err)?;
        if claimed.len() != ids.len() {
            return Err(conflict("Payslip already exists for this period"));
        }
    }

    bundle(conn, tenant_id, &payslip_id).await
}
