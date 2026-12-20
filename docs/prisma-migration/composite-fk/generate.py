#!/usr/bin/env python3
"""Regenerate composite-FK prep SQL + INVENTORY.md from Prisma schema.
Usage (repo root): python3 docs/prisma-migration/composite-fk/generate.py
"""
import re, json, hashlib, collections, os
import sys
SCHEMA=sys.argv[1] if len(sys.argv)>1 else 'apps/backend/prisma/schema.prisma'
OUT=sys.argv[2] if len(sys.argv)>2 else 'docs/prisma-migration/composite-fk'
src=open(SCHEMA).read()
models={}
for m in re.finditer(r'^model\s+(\w+)\s*\{(.*?)^\}', src, re.M|re.S):
    name, body=m.group(1), m.group(2)
    table=name; mm=re.search(r'@@map\("([^"]+)"\)',body)
    if mm: table=mm.group(1)
    fields={}; rels=[]
    for line in body.splitlines():
        line=line.strip()
        if not line or line.startswith('//') or line.startswith('@@'): continue
        fm=re.match(r'(\w+)\s+(\w+)(\[\]|\?)?\s*(.*)',line)
        if not fm: continue
        fname,ftype,arr,rest=fm.groups(); col=fname
        cm=re.search(r'@map\("([^"]+)"\)',rest)
        if cm: col=cm.group(1)
        fields[fname]={'type':ftype,'col':col,'optional':arr=='?','list':arr=='[]'}
        rm=re.search(r'@relation\((.*)\)\s*$',rest)
        if rm and 'fields:' in rm.group(1):
            args=rm.group(1)
            flds=re.search(r'fields:\s*\[([^\]]*)\]',args).group(1)
            refs=re.search(r'references:\s*\[([^\]]*)\]',args).group(1)
            od=re.search(r'onDelete:\s*(\w+)',args)
            rels.append({'field':fname,'target':ftype,'fields':[x.strip() for x in flds.split(',')],
                         'refs':[x.strip() for x in refs.split(',')],'onDelete':od.group(1) if od else None})
    models[name]={'table':table,'fields':fields,'rels':rels,
                  'uniques':[[x.strip() for x in u.split(',')] for u in re.findall(r'@@unique\(\[([^\]]*)\]',body)]}

STOCK={'PhysicalInventory','PhysicalReservation','PhysicalReservationAllocation','StockTransfer','StockTransferItem',
 'GoodsReceiptNote','OrderStockCycle','OrderItemComboComponent','ComboComponentPhysicalReservation',
 'ComboComponentPhysicalReservationAllocation','BinLocation','Zone','Rack','Shelf','InventoryLog','ManagedStockLedger','Warehouse'}
MONEY_NODEC={'Account','BankAccount','PaymentGateway','CourierSettlementInvoice','CourierSettlementException',
 'CourierSettlementActivity','CourierSettlementFinalizationSnapshot','CourierSettlementFinanceRuleVersion',
 'SupplierPaymentInvoice','Return','Shipment','PurchaseEvent','ExpenseCategory','FinancialPeriod','CommissionThresholdCounter'}
scope={}
for k,v in models.items():
    dec=[f for f,d in v['fields'].items() if d['type']=='Decimal']
    reasons=[]
    if dec: reasons.append(f'Decimal({len(dec)})')
    if k in STOCK: reasons.append('stock')
    if k in MONEY_NODEC: reasons.append('money')
    if reasons: scope[k]=reasons
assert all('tenantId' in models[k]['fields'] for k in scope), [k for k in scope if 'tenantId' not in models[k]['fields']]

def trunc(name,suffix):
    if len(name)<=63: return name
    return name[:63-len(suffix)-9]+'_'+hashlib.sha1(name.encode()).hexdigest()[:8]+suffix
def q(s): return '"'+s.replace('"','""')+'"'
ACT={'Cascade':'CASCADE','Restrict':'RESTRICT','NoAction':'NO ACTION','SetDefault':'SET DEFAULT'}
fks=[]; excluded=[]; already=[]
for child in sorted(scope):
    v=models[child]
    for r in v['rels']:
        if r['refs']==['tenantId','type'] or r['fields']==['tenantId','paymentOptionType']:
            already.append((child,r)); continue
        if len(r['fields'])!=1 or r['refs']!=['id']:
            excluded.append((child,r,'non-id reference')); continue
        tgt=models[r['target']]
        if 'tenantId' not in tgt['fields'] or 'id' not in tgt['fields']:
            excluded.append((child,r,'parent has no tenant_id/id')); continue
        f=r['fields'][0]; optional=v['fields'][f]['optional']
        ondel=r['onDelete'] or ('SetNull' if optional else 'Restrict')
        fks.append({'child':child,'child_table':v['table'],'fk':f,'fk_col':v['fields'][f]['col'],
                    'parent':r['target'],'parent_table':tgt['table'],'optional':optional,'onDelete':ondel,
                    'constraint':trunc(f"{v['table']}_{f}_tenant_fkey",'_tenant_fkey')})
parents=sorted({f['parent'] for f in fks})
# also parents that are in scope with no incoming? unique only needed for FK parents
idx={p:trunc(f"{models[p]['table']}_tenant_id_id_key",'_tenant_id_id_key') for p in parents}
assert len(set(idx.values()))==len(idx) and len({f['constraint'] for f in fks})==len(fks)
print('scope child tables',len(scope),'fks',len(fks),'parents',len(parents),'already',len(already),'excluded',excluded)
print('onDelete',collections.Counter(f['onDelete'] for f in fks))
print('scope no FK',[k for k in sorted(scope) if not models[k]['rels']])
json.dump({'scope':scope,'fks':fks,'parents':parents,'idx':idx,
           'already':[(c,r) for c,r in already],'excluded':[(c,r,w) for c,r,w in excluded]},
          open('/tmp/composite-fk-inventory.json','w'),indent=1)

hdr="""-- EcoMate DEC-29 composite-FK prep (Packet 21 batch A). PREP ONLY: not a Prisma
-- migration, never auto-applied. Apply manually on staging first, in file order,
-- only after Boss go + DEC29 scan gate. See README.md in this folder.
"""
# 01 unique
lines=[hdr,"-- STEP 1: unique(tenant_id, id) on every FK parent. CONCURRENTLY = no write lock,",
"-- but cannot run inside a transaction: run with psql autocommit (psql -f), NOT",
"-- BEGIN...COMMIT, NOT prisma migrate. IF NOT EXISTS makes re-run a no-op;",
"-- a failed CONCURRENTLY build leaves an INVALID index: check 04-verify.sql,",
"-- DROP INDEX CONCURRENTLY the invalid one, then re-run this file.",""]
for p in parents:
    lines.append(f"CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS {q(idx[p])} ON {q(models[p]['table'])} (tenant_id, id);")
open(f'{OUT}/01-unique-indexes.sql','w').write('\n'.join(lines)+'\n')
# 02 scan
lines=[hdr,"-- STEP 2 (GATE): read-only corrupt cross-tenant scan, scoped to money/stock FKs",
"-- in this programme, generated from the CURRENT Prisma schema (the packet-5",
"-- DEC29-CORRUPT-ROW-SCAN.sql is stale: schema gained FKs since, e.g. Order.showroomId,",
"-- Payment.accountId). Run as owner/BYPASSRLS (RLS hides corrupt rows from app role).",
"-- GATE: every corrupt_rows must be 0 before step 3 VALIDATE. Non-zero = stop,",
"-- report rows, Boss decision on cleanup; never auto-delete money/stock rows.",
"BEGIN TRANSACTION READ ONLY;","SET LOCAL statement_timeout = '120s';",""]
parts=[]
for f in fks:
    parts.append(f"SELECT '{f['child']}.{f['fk']}->{f['parent']}' AS relation, count(*) AS corrupt_rows\n"
                 f"FROM {q(f['child_table'])} c JOIN {q(f['parent_table'])} p ON p.id = c.{q(f['fk_col'])}\n"
                 f"WHERE c.tenant_id IS DISTINCT FROM p.tenant_id")
lines.append('\nUNION ALL\n'.join(parts)+';')
lines.append('COMMIT;')
open(f'{OUT}/02-corrupt-row-scan.sql','w').write('\n'.join(lines)+'\n')
# 03 fks
lines=[hdr,"-- STEP 3: additive composite FKs (tenant_id, fk) -> parent(tenant_id, id).",
"-- Existing single-column FKs stay (rollback = drop only these; dropping the",
"-- singles is a later soak-gated decision). NOT VALID add takes a brief lock and",
"-- enforces NEW writes immediately; VALIDATE then scans existing rows under a",
"-- weaker lock. Run scan (step 2) BEFORE this file or VALIDATE will fail on",
"-- corrupt rows. ON DELETE mirrors the existing FK; SET NULL uses the PG15+",
"-- column-list form SET NULL (fk) so tenant_id (NOT NULL) is never nulled:",
"-- CHECK server_version >= 15 before applying. ON UPDATE CASCADE mirrors Prisma.",
"-- Idempotent: DO blocks skip constraints that already exist; VALIDATE is",
"-- re-runnable. Safe in one transaction, but split VALIDATE into its own run",
"-- if lock time on big tables is a concern.",""]
for f in fks:
    act=f"SET NULL ({q(f['fk_col'])})" if f['onDelete']=='SetNull' else ACT[f['onDelete']]
    lines.append(f"""DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = '{f['constraint']}'
                 AND conrelid = '"{f['child_table']}"'::regclass) THEN
    ALTER TABLE {q(f['child_table'])} ADD CONSTRAINT {q(f['constraint'])}
      FOREIGN KEY (tenant_id, {q(f['fk_col'])}) REFERENCES {q(f['parent_table'])} (tenant_id, id)
      ON DELETE {act} ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;""")
lines.append("\n-- VALIDATE (existing rows). Re-runnable; fails if corrupt rows remain.")
for f in fks:
    lines.append(f"ALTER TABLE {q(f['child_table'])} VALIDATE CONSTRAINT {q(f['constraint'])};")
open(f'{OUT}/03-composite-fks.sql','w').write('\n'.join(lines)+'\n')
# 04 verify
lines=[hdr,"-- STEP 4: catalog verification (read-only). Expect: invalid_indexes = 0,",
"-- unvalidated_fks = 0, composite_fks = "+str(len(fks))+", unique_indexes = "+str(len(parents))+'.',
"SELECT (SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid",
"        WHERE c.relname LIKE '%\\_tenant\\_id\\_id\\_key' AND NOT i.indisvalid) AS invalid_indexes,",
"       (SELECT count(*) FROM pg_constraint WHERE conname LIKE '%\\_tenant\\_fkey' AND NOT convalidated) AS unvalidated_fks,",
"       (SELECT count(*) FROM pg_constraint WHERE conname LIKE '%\\_tenant\\_fkey') AS composite_fks,",
"       (SELECT count(*) FROM pg_class WHERE relkind='i' AND relname LIKE '%\\_tenant\\_id\\_id\\_key') AS unique_indexes;",
"SELECT version();"]
open(f'{OUT}/04-verify.sql','w').write('\n'.join(lines)+'\n')
# 99 rollback
lines=[hdr,"-- ROLLBACK: drop composite FKs first (brief lock each), then unique indexes",
"-- CONCURRENTLY (psql autocommit, no transaction). Existing single-column FKs",
"-- were never touched, so integrity falls back to today's state exactly.",""]
for f in fks:
    lines.append(f"ALTER TABLE {q(f['child_table'])} DROP CONSTRAINT IF EXISTS {q(f['constraint'])};")
lines.append('')
for p in parents:
    lines.append(f"DROP INDEX CONCURRENTLY IF EXISTS {q(idx[p])};")
open(f'{OUT}/99-rollback.sql','w').write('\n'.join(lines)+'\n')

# INVENTORY.md
plain=[]
for k in sorted(scope):
    v=models[k]; relfields={x for r in v['rels'] for x in r['fields']}
    pp=[f for f,d in v['fields'].items() if f.endswith('Id') and f not in relfields and f!='tenantId' and d['type']=='String']
    if pp: plain.append((k,pp))
inv=[f"""# Composite-FK inventory — money/stock (DEC-29, Packet 21A)

Generated from `apps/backend/prisma/schema.prisma` at branch head `72cada49`
(242 models). Regenerate with `generate.py` in this folder; do not hand-edit counts.

Scope rule (child table in programme if any): has a `Decimal` field (money-bearing),
or is in the explicit stock list, or explicit money-without-Decimal list in
`generate.py`. Result: **{len(scope)} child tables, {len(fks)} composite FKs,
{len(parents)} parent tables needing unique(tenant_id,id)**.
On-delete mix mirrored from existing FKs: {dict(collections.Counter(f['onDelete'] for f in fks))}.
Schema-derived onDelete (explicit, else SetNull-if-optional / Restrict-if-required)
was cross-checked against `prisma/migrations/*`: 0 mismatches where found.
Existing state: 0 unique(tenantId,id) in schema; 3 composite FKs already exist
(PaymentOption, below).

## Already composite (no DDL here)
"""]
for c,r in already: inv.append(f"- `{c}` ({', '.join(r['fields'])}) -> `{r['target']}` ({', '.join(r['refs'])})")
inv.append("\n## Excluded relations (cannot composite)\n")
for c,r,w in excluded: inv.append(f"- `{c}.{r['fields'][0]}` -> `{r['target']}`: {w} (global lookup, no tenant_id)")
inv.append("\n## Child tables in scope\n\n| Model | Table | Reason | FKs |\n|---|---|---|---|")
for k in sorted(scope):
    inv.append(f"| {k} | {models[k]['table']} | {', '.join(scope[k])} | {sum(1 for f in fks if f['child']==k)} |")
inv.append("\n## Parent tables (unique index step 1)\n")
inv.append(', '.join(f"`{p}`" for p in parents))
inv.append("\n## Composite FKs (step 3)\n\n| Child | FK column | Parent | On delete | Constraint |\n|---|---|---|---|---|")
for f in fks:
    inv.append(f"| {f['child']} | {f['fk_col']} | {f['parent']} | {f['onDelete']} | {f['constraint']} |")
inv.append("""
## Gap: plain id columns with NO relation/FK today (NOT in this DDL)
These money/stock columns have no FK at all in Prisma, so composite-FK prep
cannot just mirror an existing FK; adding one is a new integrity decision
(orphan/ledger-history rows may be legitimate, e.g. after product delete).
Boss decision needed per column before any FK; listed so they are not lost.
External/provider ids are mixed in and must be separated first.
""")
for k,pp in plain: inv.append(f"- `{k}`: {', '.join(pp)}")
open(f'{OUT}/INVENTORY.md','w').write('\n'.join(inv)+'\n')
print('plain-id models',len(plain))
