#!/usr/bin/env python3
"""DEC-29 corrupt cross-tenant row scan generator (Packet 21, 2026-12-17).

Regenerates dec29-corrupt-row-scan.sql from the backend Prisma schema so the
scan can never silently drift from the schema again.

History / why this exists: the packet-5 scan (255 relations) was generated
from UNNAMED @relation fields only. All 38 named relations and the 3
composite (tenant_id+type) PaymentOption relations were missing, while the
report claimed "255 tenant-child FK relations, both sides tenant-scoped".
Packet-4's own inventory said 295 single-field FK relations. This generator
counts named/unnamed/composite separately and asserts the total equals every
explicit FK relation whose child AND parent both carry tenant_id.

Usage:
  python3 dec29-generate-scan.py [--schema PATH] [--out PATH] [--check]
Defaults resolve relative to the repo root (this file lives in
docs/prisma-migration/). --check exits 1 if the committed SQL differs.
No DB connection, no writes except --out.
"""
import argparse, re, sys
from pathlib import Path

# --- Soft references: scalar *Id columns with NO Prisma @relation ----------
# A cross-tenant match here is the same corruption class as an FK relation,
# but there is no FK constraint, so these are REVIEW-ONLY: they never affect
# the DEC29_VERDICT pass/fail for composite-FK enforcement, and dangling
# values can be legitimate (deleted parent, auth-service actor id, ...).
# Mapping is by field name to the tenant model it references; every entry is
# asserted below to exist, be scalar, have no @relation, and sit on a
# tenant-scoped model pointing at a tenant-scoped model.
SOFT_BY_FIELD = {
    'productId': 'Product', 'variantId': 'ProductVariant', 'comboId': 'Combo',
    'orderId': 'Order', 'orderItemId': 'OrderItem', 'comboItemId': 'ComboItem',
    'purchaseItemId': 'PurchaseItem', 'journalEntryId': 'JournalEntry',
    'reversalJournalEntryId': 'JournalEntry', 'refundId': 'Refund',
    'exchangeOrderId': 'Order', 'convertedOrderId': 'Order',
    'sourceOrderId': 'Order', 'sourceOrderItemId': 'OrderItem',
    'accountId': 'Account', 'defaultPaymentAccountId': 'Account',
    'payslipId': 'Payslip', 'categoryId': 'Category', 'storeId': 'Store',
    'lineWarehouseId': 'Warehouse', 'userId': 'UserProfile',
    'actorUserId': 'UserProfile', 'createdById': 'UserProfile',
    'updatedById': 'UserProfile', 'approvedById': 'UserProfile',
    'reviewedById': 'UserProfile', 'performedById': 'UserProfile',
    'assignedToUserId': 'UserProfile', 'senderUserId': 'UserProfile',
    'createdByUserId': 'UserProfile', 'cvDeletedById': 'UserProfile',
    'repliedById': 'UserProfile', 'recordedById': 'UserProfile',
    'voidedById': 'UserProfile', 'adjustedById': 'UserProfile',
    'reversedById': 'UserProfile', 'takenById': 'UserProfile',
    'rotatedById': 'UserProfile', 'initiatedById': 'UserProfile',
    'credentialSetId': 'CourierCredentialSet', 'dispatchId': 'Dispatch',
    'deviceId': 'AttendanceDevice', 'parentRunId': 'SyncRun',
    'transitionId': 'OrderStatusTransition', 'snapshotId': 'TrackingSnapshot',
    'supersedesInvoiceId': 'CourierSettlementInvoice',
    'supersededByInvoiceId': 'CourierSettlementInvoice',
    'supersededByRowId': 'CourierSettlementRow',
}
# Explicit (model, field) -> parent overrides / additions where the field
# name alone is not in SOFT_BY_FIELD.
SOFT_EXPLICIT = {('PackingEvent', 'itemId'): 'OrderItem'}  # schema comment: "OrderItem id"
# Deliberately NOT scanned (ambiguous or not an internal tenant reference):
#   Employee.employeeId        business code, not a self-FK
#   CourierAuthToken.accountId courier-side account, default ''
#   CourierCredentials.storeId provider store id (sibling shopId)
#   PosSession.terminalId      may be device serial, not PosTerminal.id
#   LandingPage.templateId     no template model exists
#   ReconciliationRun.backupId BackupJob match unproven
#   CourierSettlementException.ruleId / CourierSettlementAdjustment.reversalOfId
#                              parent model unproven
#   entityId/referenceId/sourceId/actorId  polymorphic
#   external*/provider*/display*/session*/consignment*/correlation*/ctxId/
#   betterAuthUserId           external id spaces
SOFT_EXCLUDE = {
    ('Employee', 'employeeId'), ('CourierAuthToken', 'accountId'),
    ('CourierCredentials', 'storeId'), ('PosSession', 'terminalId'),
    ('LandingPage', 'templateId'), ('ReconciliationRun', 'backupId'),
    ('CourierSettlementException', 'ruleId'),
    ('CourierSettlementAdjustment', 'reversalOfId'),
}


def parse_schema(text):
    models = {}
    for m in re.finditer(r'^model\s+(\w+)\s*\{(.*?)^\}', text, re.S | re.M):
        name, body = m.group(1), m.group(2)
        mm = re.search(r'@@map\("([^"]+)"\)', body)
        fields = {}
        for line in body.splitlines():
            s = line.strip()
            if not s or s.startswith('//') or s.startswith('@@'):
                continue
            fm = re.match(r'^(\w+)\s+(\w+)(\[\]|\?)?\s*(.*)$', s)
            if not fm:
                continue
            fname, ftype, mod, rest = fm.groups()
            cmap = re.search(r'@map\("([^"]+)"\)', rest)
            rel = re.search(r'@relation\(([^)]*)\)', rest)
            fields[fname] = {
                'type': ftype, 'list': mod == '[]', 'optional': mod == '?',
                'column': cmap.group(1) if cmap else fname,
                'relation': rel.group(1) if rel else None,
            }
        models[name] = {'table': mm.group(1) if mm else name, 'fields': fields}
    return models


def tenant_scoped(models, name):
    return any(f['column'] == 'tenant_id' for f in models[name]['fields'].values())


def collect(models):
    rels, fk_fields = [], set()
    for child, cm in models.items():
        for fname, f in cm['fields'].items():
            if f['type'] not in models or not f['relation'] or 'fields:' not in f['relation']:
                continue
            flds = [x.strip() for x in re.search(r'fields:\s*\[([^\]]*)\]', f['relation']).group(1).split(',') if x.strip()]
            refs = [x.strip() for x in re.search(r'references:\s*\[([^\]]*)\]', f['relation']).group(1).split(',') if x.strip()]
            rn = re.search(r'"([^"]+)"', f['relation'])
            rels.append({'child': child, 'field': fname, 'parent': f['type'],
                         'fk': flds, 'ref': refs, 'named': bool(rn)})
            for x in flds:
                fk_fields.add((child, x))
    both = [r for r in rels if tenant_scoped(models, r['child']) and tenant_scoped(models, r['parent'])]
    global_parent = [r for r in rels if tenant_scoped(models, r['child']) and not tenant_scoped(models, r['parent'])]
    soft = []
    for child, cm in models.items():
        if not tenant_scoped(models, child):
            continue
        for fname, f in cm['fields'].items():
            if f['type'] in models or f['list'] or (child, fname) in fk_fields:
                continue
            if (child, fname) in SOFT_EXCLUDE:
                continue
            parent = SOFT_EXPLICIT.get((child, fname)) or SOFT_BY_FIELD.get(fname)
            if not parent:
                continue
            assert parent in models and tenant_scoped(models, parent), (child, fname, parent)
            soft.append({'child': child, 'field': fname, 'parent': parent,
                         'fk': [fname], 'ref': ['id'], 'named': False, 'soft': True})
    return rels, both, global_parent, soft


def q(ident):
    return '"' + ident.replace('"', '""') + '"'


def branch(models, r):
    ct, pt = models[r['child']]['table'], models[r['parent']]['table']
    if len(r['fk']) > 1:  # composite (tenant_id, paymentOptionType) -> (tenant_id, type)
        assert r['fk'][0] == 'tenantId' and r['ref'][0] == 'tenantId', r
        fkcol = models[r['child']]['fields'][r['fk'][1]]['column']
        refcol = models[r['parent']]['fields'][r['ref'][1]]['column']
        label = f"{r['child']}.{r['fk'][1]}->{r['parent']} (composite tenant_id+{refcol})"
        return label, (
            f"SELECT '{label}' AS relation,\n"
            f"  count(*) FILTER (WHERE c.{q(fkcol)} IS NOT NULL"
            f" AND NOT EXISTS (SELECT 1 FROM {q(pt)} p WHERE p.tenant_id = c.tenant_id AND p.{q(refcol)} = c.{q(fkcol)})"
            f" AND EXISTS (SELECT 1 FROM {q(pt)} p2 WHERE p2.{q(refcol)} = c.{q(fkcol)})) AS corrupt_rows,\n"
            f"  count(*) FILTER (WHERE c.{q(fkcol)} IS NOT NULL"
            f" AND NOT EXISTS (SELECT 1 FROM {q(pt)} p WHERE p.{q(refcol)} = c.{q(fkcol)})) AS dangling_rows\n"
            f"FROM {q(ct)} c")
    fkcol = models[r['child']]['fields'][r['fk'][0]]['column']
    refcol = models[r['parent']]['fields'][r['ref'][0]]['column']
    assert refcol == 'id', r
    label = f"{r['child']}.{r['fk'][0]}->{r['parent']}"
    return label, (
        f"SELECT '{label}' AS relation,\n"
        f"  count(*) FILTER (WHERE p.id IS NOT NULL AND c.tenant_id IS DISTINCT FROM p.tenant_id) AS corrupt_rows,\n"
        f"  count(*) FILTER (WHERE c.{q(fkcol)} IS NOT NULL AND p.id IS NULL) AS dangling_rows\n"
        f"FROM {q(ct)} c LEFT JOIN {q(pt)} p ON p.id = c.{q(fkcol)}")


def scan_statement(models, rels, verdict_name, detail_var):
    branches = [branch(models, r)[1] for r in rels]
    body = '\nUNION ALL\n'.join(branches)
    return (
        "WITH scan AS MATERIALIZED (\n" + body + "\n),\n"
        "summary AS (\n"
        f"  SELECT '{verdict_name}=' || CASE WHEN COALESCE(sum(corrupt_rows),0) + COALESCE(sum(dangling_rows),0) = 0"
        " THEN 'PASS' ELSE 'FAIL' END\n"
        "    || ' relations=' || count(*)\n"
        "    || ' relations_with_findings=' || count(*) FILTER (WHERE corrupt_rows + dangling_rows > 0)\n"
        "    || ' total_corrupt=' || COALESCE(sum(corrupt_rows),0)\n"
        "    || ' total_dangling=' || COALESCE(sum(dangling_rows),0) AS line FROM scan\n"
        ")\n"
        "SELECT 0 AS sort_key, line AS dec29_output FROM summary\n"
        "UNION ALL\n"
        "SELECT 1, relation || ' corrupt_rows=' || corrupt_rows || ' dangling_rows=' || dangling_rows\n"
        f"FROM scan WHERE corrupt_rows + dangling_rows > 0 OR :'{detail_var}' = '1'\n"
        "ORDER BY sort_key, dec29_output;")


def main():
    here = Path(__file__).resolve()
    repo = here.parents[2]
    ap = argparse.ArgumentParser()
    ap.add_argument('--schema', default=str(repo / 'apps/backend/prisma/schema.prisma'))
    ap.add_argument('--out', default=str(here.parent / 'dec29-corrupt-row-scan.sql'))
    ap.add_argument('--check', action='store_true')
    a = ap.parse_args()

    models = parse_schema(Path(a.schema).read_text())
    rels, both, global_parent, soft = collect(models)
    named = sum(1 for r in both if r['named'] and len(r['fk']) == 1)
    unnamed = sum(1 for r in both if not r['named'] and len(r['fk']) == 1)
    composite = sum(1 for r in both if len(r['fk']) > 1)
    assert named + unnamed + composite == len(both)
    labels = [branch(models, r)[0] for r in both]
    assert len(labels) == len(set(labels)), 'duplicate relation labels'
    soft_labels = [branch(models, r)[0] for r in soft]
    assert len(soft_labels) == len(set(soft_labels))

    # Expected catalog (table -> columns the scan touches) for preflight.
    expected = {}
    for r in both + soft:
        ct, pt = models[r['child']]['table'], models[r['parent']]['table']
        expected.setdefault(ct, set()).add('tenant_id')
        expected.setdefault(pt, set()).update(['tenant_id', 'id'])
        for fk in r['fk']:
            expected[ct].add(models[r['child']]['fields'][fk]['column'])
        for ref in r['ref']:
            expected[pt].add(models[r['parent']]['fields'][ref]['column'])
    values = ',\n    '.join(
        f"('{t}', ARRAY[{','.join(repr(c) for c in sorted(cols))}])"
        for t, cols in sorted(expected.items()))

    sql = f"""-- DEC-29 corrupt cross-tenant row scan (finalised Packet 21, 2026-12-17).
-- GENERATED by dec29-generate-scan.py from apps/backend/prisma/schema.prisma.
-- Do not hand-edit; regenerate (generator --check is the drift gate).
--
-- Coverage: {len(both)} explicit FK relations where child AND parent carry
-- tenant_id ({unnamed} unnamed + {named} named + {composite} composite tenant_id+type),
-- plus {len(soft)} soft references (scalar *Id, no FK constraint) reported
-- separately as REVIEW-ONLY. Excluded by design: {len(global_parent)} relations to
-- global (non-tenant) parents: {', '.join(r['child'] + '.' + r['fk'][0] + '->' + r['parent'] for r in global_parent)}.
-- The packet-5 predecessor covered only the {unnamed} unnamed relations.
--
-- corrupt_rows  = child FK resolves to a parent row of a DIFFERENT tenant.
-- dangling_rows = child FK is non-NULL but no parent row exists at all
--                 (impossible while the FK constraint exists; >0 means the
--                 constraint is missing/dropped or the row predates it).
-- Expected before composite-FK enforcement: DEC29_VERDICT=PASS, all zero.
--
-- READ-ONLY: one READ ONLY transaction, ROLLBACK at the end, no DDL/writes.
-- MUST run as a role that sees every tenant's rows (BYPASSRLS/superuser, or
-- table owner where FORCE RLS is off). Under RLS the scan silently sees a
-- subset and can false-PASS; the wrapper script refuses that case and the
-- preflight below prints the evidence. Run via dec29-corrupt-row-scan.sh
-- (psql variables: statement_timeout, lock_timeout, full_detail).
\\if :{{?statement_timeout}}
\\else
\\set statement_timeout '300s'
\\endif
\\if :{{?lock_timeout}}
\\else
\\set lock_timeout '5s'
\\endif
\\if :{{?full_detail}}
\\else
\\set full_detail '0'
\\endif
\\set ON_ERROR_STOP on

BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = :'statement_timeout';
SET LOCAL lock_timeout = :'lock_timeout';
SET LOCAL idle_in_transaction_session_timeout = '60s';

-- Preflight 1: who am I, and can RLS hide rows from this role?
SELECT 'DEC29_PREFLIGHT db=' || current_database()
  || ' user=' || current_user
  || ' superuser=' || (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
  || ' bypassrls=' || (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user)
  || ' app_tenant_id_guc=' || COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), '<unset>')
  || ' tenant_tables_force_rls=' || (
       SELECT count(*) FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute at ON at.attrelid = c.oid AND at.attname = 'tenant_id' AND at.attnum > 0
       WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relforcerowsecurity)
  || ' tenant_tables_rls_enabled=' || (
       SELECT count(*) FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute at ON at.attrelid = c.oid AND at.attname = 'tenant_id' AND at.attnum > 0
       WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity)
  AS dec29_output;

-- Preflight 2: catalog drift. Any row here means the live DB does not match
-- the schema this scan was generated from; the scan below will then error
-- (fail-closed) instead of silently skipping a relation.
SELECT 'DEC29_PREFLIGHT_MISSING table=' || e.tbl || ' column=' || col AS dec29_output
FROM (VALUES
    {values}
) AS e(tbl, cols)
CROSS JOIN unnest(e.cols) AS col
LEFT JOIN pg_class c ON c.relname = e.tbl AND c.relkind = 'r'
  AND c.relnamespace = 'public'::regnamespace
LEFT JOIN pg_attribute at ON at.attrelid = c.oid AND at.attname = col AND at.attnum > 0
WHERE at.attname IS NULL
ORDER BY e.tbl, col;

-- Preflight 3: tenant_id must be NOT NULL (schema: required on all
-- {sum(1 for m in models if tenant_scoped(models, m))} tenant models). A nullable tenant_id is drift; NULL-tenant rows
-- joining a NULL-tenant parent would escape the IS DISTINCT FROM check.
SELECT 'DEC29_PREFLIGHT_NULLABLE_TENANT_ID table=' || c.relname AS dec29_output
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_attribute at ON at.attrelid = c.oid AND at.attname = 'tenant_id' AND at.attnum > 0
WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT at.attnotnull
ORDER BY c.relname;

-- Main scan: explicit FK relations. One statement = one snapshot.
{scan_statement(models, both, 'DEC29_VERDICT', 'full_detail')}

-- Soft-reference scan: REVIEW-ONLY, never blocks composite-FK enforcement.
-- corrupt_rows here = scalar reference resolves cross-tenant (investigate);
-- dangling_rows can be legitimate (deleted parent / external actor id).
{scan_statement(models, soft, 'DEC29_SOFT_VERDICT', 'full_detail')}

ROLLBACK;
"""
    # Soft verdict wording: PASS/FAIL is wrong for review-only; relabel.
    sql = sql.replace("DEC29_SOFT_VERDICT=' || CASE WHEN COALESCE(sum(corrupt_rows),0) + COALESCE(sum(dangling_rows),0) = 0"
                      " THEN 'PASS' ELSE 'FAIL' END",
                      "DEC29_SOFT_VERDICT=' || CASE WHEN COALESCE(sum(corrupt_rows),0) = 0"
                      " THEN 'CLEAN' ELSE 'REVIEW' END")
    if a.check:
        current = Path(a.out).read_text() if Path(a.out).exists() else ''
        if current != sql:
            print('DRIFT: committed SQL differs from schema-generated SQL; regenerate.', file=sys.stderr)
            return 1
        print(f'OK: scan matches schema ({len(both)} FK + {len(soft)} soft relations).')
        return 0
    Path(a.out).write_text(sql)
    print(f'models={len(models)} tenant_models={sum(1 for m in models if tenant_scoped(models, m))} '
          f'explicit_fk={len(rels)} both_tenant={len(both)} (unnamed={unnamed} named={named} composite={composite}) '
          f'global_parent_excluded={len(global_parent)} soft={len(soft)} catalog_tables={len(expected)}')
    print(f'wrote {a.out}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
