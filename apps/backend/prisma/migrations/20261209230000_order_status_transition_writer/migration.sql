-- OrderStatusTransition writer (2026-12-09).
--
-- Problem: the model existed but no working writer did. The only caller
-- (CommissionEngineService.recordTransition, post-commit, errors swallowed)
-- inserted with ON CONFLICT ("orderId","toStatus") WHERE "isFirstForStatus"
-- against a partial unique index that was never created, so every insert
-- errored and the table stayed empty. Every other status path (bulk,
-- dispatch sync, refunds, returns, RTN, exchange, packing, POS, import,
-- store ingest, payment verify, customer cancel) never wrote a row at all.
-- The dashboard timeline-JSONB rewrite is blocked on this table being real.
--
-- Fix: a trigger on "Order" is the single choke point. It fires in the SAME
-- transaction as the status change for INSERT (initial status,
-- fromStatus NULL) and UPDATE OF "statusId" (only when the value actually
-- changes), so no application path — present or future, Prisma or raw SQL,
-- single or updateMany — can commit a status change without its history
-- row, and a rollback removes both. Tenant scope: tenant_id is taken from
-- the order row (the tenant_id_guard trigger then re-stamps it from the
-- app.tenant_id GUC, and FORCE RLS WITH CHECK applies as usual).
--
-- Actor attribution: callers that know the actor set tx-local GUCs before
-- the write (see src/orders/order-status-transition.writer.ts):
--   app.transition_actor_user_id / _actor_type / _note / _source /
--   _idempotency_key
-- Unset context records actorType 'system', source 'db_trigger' — history
-- is complete even where attribution is not wired yet.
--
-- isFirstForStatus: decided under a per-(tenant,order,toStatus) advisory
-- xact lock so concurrent transitions into the same status cannot both
-- claim first; the partial unique index below is the database backstop.
-- (Writers of one order already serialize on the Order row lock, so the
-- advisory lock adds no new deadlock class.)
--
-- Idempotent / redeploy-safe: dedupe steps are no-ops on a clean table,
-- indexes use IF NOT EXISTS, function/trigger use OR REPLACE / DROP IF
-- EXISTS. Rollback: DROP TRIGGER order_status_transition_writer_insert/
-- _update ON "Order"; DROP FUNCTION order_status_transition_writer();
-- DROP INDEX the two partial uniques. (Rows already written are history;
-- dropping them is a data decision, not part of rollback.)

-- 1. Repair any pre-existing rows that would violate the new partial
--    uniques (expected: table is empty; this keeps the migration safe on
--    a database where a partial writer ever landed rows).
UPDATE "OrderStatusTransition" t
SET "isFirstForStatus" = false
WHERE t."isFirstForStatus" = true
  AND EXISTS (
    SELECT 1 FROM "OrderStatusTransition" e
    WHERE e.tenant_id = t.tenant_id
      AND e."orderId" = t."orderId"
      AND e."toStatus" = t."toStatus"
      AND e."isFirstForStatus" = true
      AND (e."occurredAt", e."createdAt", e."id")
        < (t."occurredAt", t."createdAt", t."id")
  );

UPDATE "OrderStatusTransition" t
SET "idempotencyKey" = NULL
WHERE t."idempotencyKey" IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM "OrderStatusTransition" e
    WHERE e.tenant_id = t.tenant_id
      AND e."idempotencyKey" = t."idempotencyKey"
      AND (e."occurredAt", e."createdAt", e."id")
        < (t."occurredAt", t."createdAt", t."id")
  );

-- 2. The partial uniques the commission engine always assumed existed.
CREATE UNIQUE INDEX IF NOT EXISTS "OrderStatusTransition_first_for_status_key"
  ON "OrderStatusTransition" (tenant_id, "orderId", "toStatus")
  WHERE "isFirstForStatus" = true;

CREATE UNIQUE INDEX IF NOT EXISTS "OrderStatusTransition_idempotency_key"
  ON "OrderStatusTransition" (tenant_id, "idempotencyKey")
  WHERE "idempotencyKey" IS NOT NULL;

-- 3. Writer function + triggers.
CREATE OR REPLACE FUNCTION order_status_transition_writer() RETURNS trigger AS $$
DECLARE
  v_from_status text;
  v_to_status text;
  v_actor_user_id text := NULLIF(current_setting('app.transition_actor_user_id', true), '');
  v_actor_type text := COALESCE(NULLIF(current_setting('app.transition_actor_type', true), ''), 'system');
  v_note text := NULLIF(current_setting('app.transition_note', true), '');
  v_source text := COALESCE(NULLIF(current_setting('app.transition_source', true), ''), 'db_trigger');
  v_idempotency_key text := NULLIF(current_setting('app.transition_idempotency_key', true), '');
  v_is_first boolean;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."statusId" IS NOT DISTINCT FROM NEW."statusId" THEN
    RETURN NEW;
  END IF;

  SELECT name INTO v_to_status FROM "OrderStatus" WHERE id = NEW."statusId";
  v_to_status := COALESCE(v_to_status, NEW."statusId");
  IF TG_OP = 'UPDATE' THEN
    SELECT name INTO v_from_status FROM "OrderStatus" WHERE id = OLD."statusId";
    v_from_status := COALESCE(v_from_status, OLD."statusId");
  END IF;

  -- Serialize first-claims for this (tenant, order, status) in this tx.
  PERFORM pg_advisory_xact_lock(
    hashtextextended(NEW.tenant_id::text || ':' || NEW.id || ':' || v_to_status, 0)
  );

  v_is_first := NOT EXISTS (
    SELECT 1 FROM "OrderStatusTransition"
    WHERE tenant_id = NEW.tenant_id
      AND "orderId" = NEW.id
      AND "toStatus" = v_to_status
      AND "isFirstForStatus" = true
  );

  INSERT INTO "OrderStatusTransition" (
    tenant_id, id, "orderId", "fromStatus", "toStatus",
    "actorUserId", "actorType", "isFirstForStatus",
    "idempotencyKey", note, metadata, "occurredAt", "createdAt"
  ) VALUES (
    NEW.tenant_id, gen_random_uuid()::text, NEW.id, v_from_status, v_to_status,
    v_actor_user_id, v_actor_type, v_is_first,
    v_idempotency_key, v_note,
    jsonb_build_object('source', v_source),
    clock_timestamp(), clock_timestamp()
  )
  ON CONFLICT (tenant_id, "idempotencyKey") WHERE "idempotencyKey" IS NOT NULL
  DO NOTHING;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS order_status_transition_writer_insert ON "Order";
CREATE TRIGGER order_status_transition_writer_insert
  AFTER INSERT ON "Order"
  FOR EACH ROW EXECUTE FUNCTION order_status_transition_writer();

DROP TRIGGER IF EXISTS order_status_transition_writer_update ON "Order";
CREATE TRIGGER order_status_transition_writer_update
  AFTER UPDATE OF "statusId" ON "Order"
  FOR EACH ROW EXECUTE FUNCTION order_status_transition_writer();
