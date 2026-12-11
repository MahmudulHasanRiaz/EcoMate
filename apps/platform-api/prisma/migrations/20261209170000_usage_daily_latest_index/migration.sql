-- Usage overview latest-snapshot reads: DISTINCT ON ("tenantId", metric)
-- ORDER BY "tenantId", metric, date DESC. The existing unique index
-- ("tenantId", date, metric) orders date before metric and cannot serve
-- that scan, so the overview loaded the whole 90-day window instead.
-- Pure index add; rollback is DROP INDEX.
CREATE INDEX "UsageDaily_tenantId_metric_date_idx"
  ON "UsageDaily" ("tenantId", "metric", "date" DESC);
