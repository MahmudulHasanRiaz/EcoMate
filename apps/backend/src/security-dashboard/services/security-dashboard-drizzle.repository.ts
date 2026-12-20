import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../../database/flags';
import {
  getTenantContext,
  requireTenantId,
} from '../../tenancy/tenant-context';

/**
 * Drizzle read path for Security Dashboard (packet12-D, dual-path
 * flag-off, pos pattern). READ-ONLY cluster ONLY — 17 Prisma sites
 * in DashboardQueryService: getSummary counts/top-type (7),
 * getTimeline cursor+page+count (3), getTrends hourly/daily (2),
 * getTopOffenders raw-unsafe Prisma query (1), getBlockActivity (1),
 * getEventDetail (1), getCorrelationChain (1), getRetentionConfig
 * (1).
 *
 * SECURITY (the point of this packet): every live query predicates
 * tenant nowhere — the top-offenders raw SQL included — RLS via
 * app.tenant_id is the only boundary, and getRetentionConfig /
 * getEventDetail return whatever RLS lets through. The dual path
 * adds explicit tenant_id = $1 on every query plus withTenant RLS
 * GUC; live Prisma path untouched until flip. Selected columns are
 * exactly what the service already returns — dedupKey, tenant,
 * tenant_id never selected; phone/session/browserTrust/metadata
 * only in event detail, as today (no PII widening).
 *
 * Packet20e converted ingest + retention-policy upsert.
 * Packet28 'security-dashboard.aggregator' (flag OFF):
 * EventAggregatorService whole methods — recalculateHourly/
 * Daily delete+reinsert folded into ONE tx each (Prisma legs
 * were separate: a failed insert lost the aggregates; raw
 * Unsafe becomes bound-parameter SQL with explicit tenant_id
 * predicate), cleanExpiredEvents legs (policy read, batched
 * SKIP-LOCKED deletes with explicit tenant predicate the raw
 * Prisma lacked, stale-aggregate deletes) while the service
 * keeps restore-gate checks + batch/yield orchestration
 * between batches exactly. EXCLUSIONS — emitter writes.
 *
 * SQL-first: parameterized pure SQL on tx.query; dynamic filters
 * only add fixed fragments + bound params (actorType arrives
 * already allowlisted by the service, still bound). Enums ::text.
 * timestamp/createdAt are TIMESTAMPTZ(6) -> pg Date exact.
 * @db.Date columns selected ::text and rebuilt as UTC-midnight
 * Date, matching Prisma's DateTime for date-only fields; date
 * range bounds cast bound-side to UTC date. Counts ::text ->
 * Number. Deliberate stabilisations: id/eventType tiebreakers on
 * timestamp-desc / count-desc / bucket-asc sorts Prisma left
 * unspecified. Failure contract: errors surface; flag-off is the
 * rollback.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

/** Prisma-shaped coded error (P2002 parity; no event values). */
function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/**
 * Dual-path write selection for 'security.writes' (packet20e):
 * SecurityEventProcessor ingest tx + retention-policy upsert.
 * security/ itself has no direct DB writes (blocked-entries /
 * block-settings / emitter delegate elsewhere). Aggregator
 * recalculation + retention cleanup stay PINNED on Prisma
 * (live-fixed raw paths, restore-gate interleaving, Tier C).
 * tenantId is explicit (job tenant / request context).
 */
export function selectSecurityWrites(
  flags: ClosureFlagsService | undefined,
  repository: SecurityDashboardDrizzleRepository | undefined,
  tenantId: string,
): SecurityDashboardDrizzleRepository | null {
  if (!flags?.isClosureEnabled('security.writes' as ClosureKey, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "security.writes" is enabled but DatabaseService ' +
        'is not wired into SecurityDashboardModule; refusing to ' +
        'silently fall back to Prisma',
    );
  }
  return repository;
}

export interface SecurityEventWriteInput {
  id: string;
  dedupKey: string;
  tenant: string;
  eventType: string;
  severity: string;
  category: string;
  source: string;
  timestamp: Date;
  actorType: string;
  ipAddress: string | null;
  userId: string | null;
  sessionId: string | null;
  browserTrustId: string | null;
  phone: string | null;
  trustTier: string | null;
  riskScore: number | null;
  metadataVersion: number;
  metadata: Record<string, unknown>;
  correlationId: string | null;
  parentCorrelationId: string | null;
  description: string | null;
  retentionOverride: boolean;
  hourBucket: Date;
  dayKey: string;
  block: {
    blockSource: string;
    targetType: string;
    increment: boolean;
  } | null;
}

export function selectSecurityDashboardReads(
  flags: ClosureFlagsService | undefined,
  repository: SecurityDashboardDrizzleRepository | undefined,
): { repository: SecurityDashboardDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  // Cast until coordinator registers 'security-dashboard.reads' +
  // env companions (packet12 integration; defaults off until then
  // — must not ship ahead of it, unknown key throws in dev/test).
  if (
    !flags?.isClosureEnabled('security-dashboard.reads' as ClosureKey, tenantId)
  ) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "security-dashboard.reads" is enabled but DatabaseService ' +
        'is not wired into SecurityDashboardModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

const dateOnly = (v: unknown) =>
  v == null ? null : new Date(`${v as string}T00:00:00.000Z`);

export class SecurityDashboardDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** getSummary: 7 delegate sites, one snapshot. */
  async summary(tenantId: string, oneHourAgo: Date, oneDayAgo: Date) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const events = await tx.query(
          `SELECT COUNT(*) FILTER (WHERE "timestamp" >= $2)::text AS "totalEvents1h", ` +
            `COUNT(*) FILTER (WHERE "timestamp" >= $3)::text AS "totalEvents24h", ` +
            `COUNT(*) FILTER (WHERE "timestamp" >= $3 AND "eventType" = 'auto_block_created')::text AS "autoBlocks24h", ` +
            `COUNT(*) FILTER (WHERE "timestamp" >= $3 AND severity::text = 'CRITICAL')::text AS "criticalEvents24h" ` +
            `FROM "SecurityEvent" WHERE tenant_id = $1`,
          [tenantId, oneHourAgo, oneDayAgo],
        );
        const blocks = await tx.query(
          `SELECT (SELECT COUNT(*) FROM "BlockedIp" WHERE tenant_id = $1 AND "isActive" = true)::text AS ip, ` +
            `(SELECT COUNT(*) FROM "BlockedPhone" WHERE tenant_id = $1 AND "isActive" = true)::text AS phone`,
          [tenantId],
        );
        const top = await tx.query(
          `SELECT "eventType", count FROM "SecurityEventDaily" ` +
            `WHERE tenant_id = $1 AND date >= ($2::timestamptz AT TIME ZONE 'UTC')::date ` +
            `ORDER BY count DESC, date DESC, "eventType" ASC LIMIT 1`,
          [tenantId, oneDayAgo],
        );
        const e = events[0];
        return {
          totalEvents1h: Number(e.totalEvents1h),
          totalEvents24h: Number(e.totalEvents24h),
          activeBlocks: Number(blocks[0].ip) + Number(blocks[0].phone),
          autoBlocks24h: Number(e.autoBlocks24h),
          criticalEvents24h: Number(e.criticalEvents24h),
          topEventType: top[0]
            ? {
                eventType: top[0].eventType as string,
                count: top[0].count as number,
              }
            : null,
        };
      },
      READ_OPTIONS,
    );
  }

  /** getTimeline: cursor + page + count, one snapshot. */
  async timeline(
    tenantId: string,
    pageSize: number,
    cursor?: string,
    filters?: { severity?: string; category?: string; eventType?: string },
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const conds = ['tenant_id = $1'];
        const add = (fragment: string, value: unknown) => {
          params.push(value);
          conds.push(fragment.replace('?', `$${params.length}`));
        };
        if (filters?.severity) add(`severity::text = ?`, filters.severity);
        if (filters?.category) add(`category::text = ?`, filters.category);
        if (filters?.eventType) add(`"eventType" = ?`, filters.eventType);
        if (cursor) {
          const cur = await tx.query(
            `SELECT "timestamp" FROM "SecurityEvent" ` +
              `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
            [tenantId, cursor],
          );
          if (cur[0]) add(`"timestamp" < ?`, cur[0].timestamp);
        }
        const where = conds.join(' AND ');
        const events = await tx.query(
          `SELECT id, "eventType", severity::text AS severity, ` +
            `category::text AS category, source, "timestamp", ` +
            `"actorType"::text AS "actorType", "ipAddress", "userId", ` +
            `description, "riskScore", "correlationId" ` +
            `FROM "SecurityEvent" WHERE ${where} ` +
            `ORDER BY "timestamp" DESC, id ASC LIMIT $${params.length + 1}`,
          [...params, pageSize + 1],
        );
        const total = await tx.query(
          `SELECT COUNT(*)::text AS count FROM "SecurityEvent" WHERE ${where}`,
          params,
        );
        return { events, total: Number(total[0].count) };
      },
      READ_OPTIONS,
    );
  }

  async trends(
    tenantId: string,
    interval: 'hourly' | 'daily',
    from: Date,
    to: Date,
    filters?: { severity?: string; eventType?: string; category?: string },
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId, from, to];
        const conds = [
          'tenant_id = $1',
          interval === 'hourly'
            ? `bucket >= $2 AND bucket <= $3`
            : `date >= ($2::timestamptz AT TIME ZONE 'UTC')::date ` +
              `AND date <= ($3::timestamptz AT TIME ZONE 'UTC')::date`,
        ];
        const add = (fragment: string, value: unknown) => {
          params.push(value);
          conds.push(fragment.replace('?', `$${params.length}`));
        };
        if (filters?.severity) add(`severity::text = ?`, filters.severity);
        if (filters?.eventType) add(`"eventType" = ?`, filters.eventType);
        if (filters?.category) add(`category::text = ?`, filters.category);
        const table =
          interval === 'hourly'
            ? '"SecurityEventHourly"'
            : '"SecurityEventDaily"';
        const bucket =
          interval === 'hourly' ? 'bucket' : 'date::text AS bucket';
        const orderCol = interval === 'hourly' ? 'bucket' : 'date';
        const rows = await tx.query(
          `SELECT ${bucket}, "eventType", severity::text AS severity, ` +
            `category::text AS category, count FROM ${table} ` +
            `WHERE ${conds.join(' AND ')} ` +
            `ORDER BY ${orderCol} ASC, "eventType" ASC, severity ASC, category ASC`,
          params,
        );
        return rows.map((r) => ({
          ...r,
          bucket:
            interval === 'hourly' ? (r.bucket as Date) : dateOnly(r.bucket),
        }));
      },
      READ_OPTIONS,
    );
  }

  async topOffenders(
    tenantId: string,
    since: Date,
    limit: number,
    safeActorType: string | null,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT "actorType"::text AS "actorType", ` +
            `COALESCE("ipAddress", "userId", 'unknown') AS "actorId", ` +
            `COUNT(*)::int AS count, MAX("timestamp")::text AS "lastSeen" ` +
            `FROM "SecurityEvent" WHERE tenant_id = $1 ` +
            `AND "timestamp" >= $2 ` +
            `AND ("ipAddress" IS NOT NULL OR "userId" IS NOT NULL) ` +
            (safeActorType ? `AND "actorType"::text = $4 ` : '') +
            `GROUP BY "actorType", COALESCE("ipAddress", "userId", 'unknown') ` +
            `ORDER BY count DESC, "actorType" ASC, "actorId" ASC LIMIT $3`,
          safeActorType
            ? [tenantId, since, limit, safeActorType]
            : [tenantId, since, limit],
        );
        return rows as {
          actorType: string;
          actorId: string;
          count: number;
          lastSeen: string;
        }[];
      },
      READ_OPTIONS,
    );
  }

  async blockActivity(tenantId: string, from: Date, to: Date) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT date::text AS date, "blockSource", "targetType", count ` +
            `FROM "SecurityBlockDaily" WHERE tenant_id = $1 ` +
            `AND date >= ($2::timestamptz AT TIME ZONE 'UTC')::date ` +
            `AND date <= ($3::timestamptz AT TIME ZONE 'UTC')::date ` +
            `ORDER BY date ASC, "blockSource" ASC, "targetType" ASC`,
          [tenantId, from, to],
        );
        return rows.map((r) => ({ ...r, date: dateOnly(r.date) as Date }));
      },
      READ_OPTIONS,
    );
  }

  async eventDetail(tenantId: string, id: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id, "eventType", severity::text AS severity, ` +
            `category::text AS category, source, "timestamp", ` +
            `"actorType"::text AS "actorType", "ipAddress", "userId", ` +
            `"sessionId", "browserTrustId", phone, "trustTier", ` +
            `description, "riskScore", metadata, "metadataVersion", ` +
            `"correlationId", "parentCorrelationId", "retentionOverride", ` +
            `"createdAt" FROM "SecurityEvent" ` +
            `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return rows[0] ?? null;
      },
      READ_OPTIONS,
    );
  }

  async correlationChain(tenantId: string, correlationId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        return tx.query(
          `SELECT id, "eventType", severity::text AS severity, ` +
            `"timestamp", description, "correlationId", ` +
            `"parentCorrelationId" FROM "SecurityEvent" ` +
            `WHERE tenant_id = $1 AND ("correlationId" = $2 ` +
            `OR "parentCorrelationId" = $2 OR id = $2) ` +
            `ORDER BY "timestamp" ASC, id ASC`,
          [tenantId, correlationId],
        );
      },
      READ_OPTIONS,
    );
  }

  async retentionConfig(tenantId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        return tx.query(
          `SELECT id, category::text AS category, ` +
            `severity::text AS severity, "retentionDays", ` +
            `"criticalRetentionDays" FROM "SecurityRetentionPolicy" ` +
            `WHERE tenant_id = $1 ORDER BY category ASC, severity ASC`,
          [tenantId],
        );
      },
      READ_OPTIONS,
    );
  }

  // ── Writes (packet20e, 'security.writes') ────────────────────
  // Exactly-once pin: dedupKey unique (tenant_id, dedupKey) is
  // the authority. Dedupe check runs INSIDE the tx (Prisma ran
  // it before); a concurrent winner makes the loser's INSERT
  // raise 23505 -> P2002, which the processor already treats
  // as a clean no-op, and the whole tx (aggregates included)
  // rolls back — counters can never double-increment.
  // tenant_id = $1 explicit on every statement + RLS GUC.
  // Enums bound as text + cast; timestamp/bucket TIMESTAMPTZ
  // Date params; @db.Date bound 'YYYY-MM-DD'::date; aggregate
  // updatedAt = now() (@updatedAt client wall time, timestamptz
  // column). Event createdAt omitted -> DB default, as Prisma.

  async processEventWrite(
    tenantId: string,
    e: SecurityEventWriteInput,
  ): Promise<{ processed: boolean }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const existing = await tx.query(
          `SELECT id FROM "SecurityEvent" ` +
            `WHERE tenant_id = $1 AND "dedupKey" = $2 LIMIT 1`,
          [tenantId, e.dedupKey],
        );
        if (existing.length > 0) return { processed: false };
        try {
          await tx.query(
            `INSERT INTO "SecurityEvent" ` +
              `(tenant_id, id, tenant, "eventType", severity, ` +
              `category, source, "timestamp", "actorType", ` +
              `"ipAddress", "userId", "sessionId", ` +
              `"browserTrustId", phone, "trustTier", "riskScore", ` +
              `"metadataVersion", metadata, "correlationId", ` +
              `"parentCorrelationId", description, ` +
              `"retentionOverride", "dedupKey") VALUES ` +
              `($1, $2, $3, $4, $5::"SecurityEventSeverity", ` +
              `$6::"SecurityEventCategory", $7, $8, ` +
              `$9::"SecurityActorType", $10, $11, $12, $13, $14, ` +
              `$15, $16, $17, $18::jsonb, $19, $20, $21, $22, $23)`,
            [
              tenantId,
              e.id,
              e.tenant,
              e.eventType,
              e.severity,
              e.category,
              e.source,
              e.timestamp,
              e.actorType,
              e.ipAddress,
              e.userId,
              e.sessionId,
              e.browserTrustId,
              e.phone,
              e.trustTier,
              e.riskScore,
              e.metadataVersion,
              JSON.stringify(e.metadata ?? {}),
              e.correlationId,
              e.parentCorrelationId,
              e.description,
              e.retentionOverride,
              e.dedupKey,
            ],
          );
          await tx.query(
            `INSERT INTO "SecurityEventHourly" ` +
              `(tenant_id, id, tenant, bucket, "eventType", ` +
              `severity, category, count, "updatedAt") VALUES ` +
              `($1, $2, $3, $4, $5, $6::"SecurityEventSeverity", ` +
              `$7::"SecurityEventCategory", 1, now()) ` +
              `ON CONFLICT (tenant_id, tenant, bucket, "eventType", ` +
              `severity, category) DO UPDATE SET ` +
              `count = "SecurityEventHourly".count + 1, ` +
              `"updatedAt" = now()`,
            [
              tenantId,
              randomUUID(),
              e.tenant,
              e.hourBucket,
              e.eventType,
              e.severity,
              e.category,
            ],
          );
          await tx.query(
            `INSERT INTO "SecurityEventDaily" ` +
              `(tenant_id, id, tenant, date, "eventType", ` +
              `severity, category, count, "updatedAt") VALUES ` +
              `($1, $2, $3, $4::date, $5, ` +
              `$6::"SecurityEventSeverity", ` +
              `$7::"SecurityEventCategory", 1, now()) ` +
              `ON CONFLICT (tenant_id, tenant, date, "eventType", ` +
              `severity, category) DO UPDATE SET ` +
              `count = "SecurityEventDaily".count + 1, ` +
              `"updatedAt" = now()`,
            [
              tenantId,
              randomUUID(),
              e.tenant,
              e.dayKey,
              e.eventType,
              e.severity,
              e.category,
            ],
          );
          if (e.block) {
            await tx.query(
              `INSERT INTO "SecurityBlockDaily" ` +
                `(tenant_id, id, tenant, date, "blockSource", ` +
                `"targetType", count, "updatedAt") VALUES ` +
                `($1, $2, $3, $4::date, $5, $6, $7, now()) ` +
                `ON CONFLICT (tenant_id, tenant, date, ` +
                `"blockSource", "targetType") DO UPDATE SET ` +
                `count = "SecurityBlockDaily".count + $8, ` +
                `"updatedAt" = now()`,
              [
                tenantId,
                randomUUID(),
                e.tenant,
                e.dayKey,
                e.block.blockSource,
                e.block.targetType,
                e.block.increment ? 1 : 0,
                e.block.increment ? 1 : -1,
              ],
            );
          }
        } catch (err) {
          const code = (err as { code?: string })?.code;
          if (code === '23505') {
            throw codedError(
              'P2002',
              'Unique constraint failed (SecurityEvent dedupKey)',
              err,
            );
          }
          if (code === '23503') {
            throw codedError(
              'P2003',
              'Foreign key constraint failed (SecurityEvent)',
              err,
            );
          }
          throw err;
        }
        return { processed: true };
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * updateRetentionPolicy upsert on (tenant_id, category,
   * severity); create stamps tenant = tenantId, update touches
   * only the day counts — exactly the Prisma legs. RETURNING
   * aliased to the Prisma row fields the service maps.
   */
  async updateRetentionPolicyWrite(
    tenantId: string,
    category: string,
    severity: string,
    retentionDays: number,
    criticalRetentionDays: number | null,
  ): Promise<Record<string, unknown>> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `INSERT INTO "SecurityRetentionPolicy" ` +
            `(tenant_id, id, tenant, category, severity, ` +
            `"retentionDays", "criticalRetentionDays") VALUES ` +
            `($1, $2, $3, $4::"SecurityEventCategory", ` +
            `$5::"SecurityEventSeverity", $6, $7) ` +
            `ON CONFLICT (tenant_id, category, severity) ` +
            `DO UPDATE SET "retentionDays" = EXCLUDED."retentionDays", ` +
            `"criticalRetentionDays" = EXCLUDED."criticalRetentionDays" ` +
            `RETURNING id, category::text AS category, ` +
            `severity::text AS severity, "retentionDays", ` +
            `"criticalRetentionDays"`,
          [
            tenantId,
            randomUUID(),
            tenantId,
            category,
            severity,
            retentionDays,
            criticalRetentionDays,
          ],
        );
        return rows[0];
      },
      WRITE_OPTIONS,
    );
  }

  // ── Aggregator (packet28, 'security-dashboard.aggregator') ──

  /** recalculateHourly: delete range + reinsert, ONE tx. */
  async recalculateHourly(
    tenantId: string,
    from: Date,
    to: Date,
  ): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await tx.query(
          `DELETE FROM "SecurityEventHourly" WHERE tenant_id = $1 ` +
            `AND bucket >= $2::timestamptz AND bucket <= $3::timestamptz`,
          [tenantId, from.toISOString(), to.toISOString()],
        );
        const rows = await tx.query(
          `INSERT INTO "SecurityEventHourly" (id, tenant_id, tenant, ` +
            `bucket, "eventType", severity, category, count, "updatedAt") ` +
            `SELECT gen_random_uuid()::text, tenant_id, tenant, ` +
            `date_trunc('hour', "timestamp" AT TIME ZONE 'Asia/Dhaka') ` +
            `AT TIME ZONE 'Asia/Dhaka', "eventType", severity, category, ` +
            `COUNT(*)::int, NOW() FROM "SecurityEvent" ` +
            `WHERE "timestamp" >= $2::timestamptz ` +
            `AND "timestamp" <= $3::timestamptz AND tenant_id = $1 ` +
            `GROUP BY tenant_id, tenant, ` +
            `date_trunc('hour', "timestamp" AT TIME ZONE 'Asia/Dhaka') ` +
            `AT TIME ZONE 'Asia/Dhaka', "eventType", severity, category ` +
            `ON CONFLICT (tenant_id, tenant, bucket, "eventType", ` +
            `severity, category) DO UPDATE SET count = EXCLUDED.count, ` +
            `"updatedAt" = NOW() RETURNING id`,
          [tenantId, from.toISOString(), to.toISOString()],
        );
        return rows.length;
      },
      WRITE_OPTIONS,
    );
  }

  /** recalculateDaily: delete range + reinsert, ONE tx. */
  async recalculateDaily(
    tenantId: string,
    from: Date,
    to: Date,
  ): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await tx.query(
          `DELETE FROM "SecurityEventDaily" WHERE tenant_id = $1 ` +
            `AND date >= $2::date AND date <= $3::date`,
          [
            tenantId,
            from.toISOString().slice(0, 10),
            to.toISOString().slice(0, 10),
          ],
        );
        const rows = await tx.query(
          `INSERT INTO "SecurityEventDaily" (id, tenant_id, tenant, ` +
            `date, "eventType", severity, category, count, "updatedAt") ` +
            `SELECT gen_random_uuid()::text, tenant_id, tenant, ` +
            `date_trunc('day', "timestamp" AT TIME ZONE 'Asia/Dhaka')::date, ` +
            `"eventType", severity, category, COUNT(*)::int, NOW() ` +
            `FROM "SecurityEvent" ` +
            `WHERE "timestamp" >= $2::timestamptz ` +
            `AND "timestamp" <= $3::timestamptz AND tenant_id = $1 ` +
            `GROUP BY tenant_id, tenant, ` +
            `date_trunc('day', "timestamp" AT TIME ZONE 'Asia/Dhaka')::date, ` +
            `"eventType", severity, category ` +
            `ON CONFLICT (tenant_id, tenant, date, "eventType", ` +
            `severity, category) DO UPDATE SET count = EXCLUDED.count, ` +
            `"updatedAt" = NOW() RETURNING id`,
          [tenantId, from.toISOString(), to.toISOString()],
        );
        return rows.length;
      },
      WRITE_OPTIONS,
    );
  }

  /** Retention policies for cleanExpiredEvents. */
  async retentionPolicies(tenantId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) =>
        tx.query(
          `SELECT category::text AS category, ` +
            `severity::text AS severity, "retentionDays", ` +
            `"criticalRetentionDays" FROM "SecurityRetentionPolicy" ` +
            `WHERE tenant_id = $1`,
          [tenantId],
        ),
      READ_OPTIONS,
    );
  }

  /**
   * One batched expired-event delete (LIMIT 1000 SKIP LOCKED),
   * its own tx — the service re-checks the restore gate and
   * yields between batches exactly as on Prisma. Explicit
   * tenant predicate added (Prisma raw relied on RLS alone).
   */
  async deleteExpiredBatch(
    tenantId: string,
    cutoff: Date,
    category: string,
    severity: string,
    retentionOverride: boolean,
  ): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `DELETE FROM "SecurityEvent" WHERE tenant_id = $1 AND id IN (` +
            `SELECT id FROM "SecurityEvent" WHERE tenant_id = $1 ` +
            `AND "createdAt" < $2::timestamptz ` +
            `AND category::text = $3 AND severity::text = $4 ` +
            `AND "retentionOverride" = $5 LIMIT 1000 ` +
            `FOR UPDATE SKIP LOCKED) RETURNING id`,
          [
            tenantId,
            cutoff.toISOString(),
            category,
            severity,
            retentionOverride,
          ],
        );
        return rows.length;
      },
      WRITE_OPTIONS,
    );
  }

  /** One stale-aggregate delete leg (kind allowlisted). */
  async deleteStaleAggregates(
    tenantId: string,
    kind: 'hourly' | 'daily' | 'blockDaily',
    cutoff: Date,
  ): Promise<void> {
    const sql = {
      hourly:
        `DELETE FROM "SecurityEventHourly" WHERE tenant_id = $1 ` +
        `AND bucket < $2::timestamptz`,
      daily:
        `DELETE FROM "SecurityEventDaily" WHERE tenant_id = $1 ` +
        `AND date < $2::date`,
      blockDaily:
        `DELETE FROM "SecurityBlockDaily" WHERE tenant_id = $1 ` +
        `AND date < $2::date`,
    }[kind];
    const bound =
      kind === 'hourly'
        ? cutoff.toISOString()
        : cutoff.toISOString().slice(0, 10);
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await tx.query(sql, [tenantId, bound]);
      },
      WRITE_OPTIONS,
    );
  }
}

/** Packet28 selection: 'security-dashboard.aggregator' (flag OFF). */
export function selectSecurityAggregator(
  flags: ClosureFlagsService | undefined,
  repository: SecurityDashboardDrizzleRepository | undefined,
): { repository: SecurityDashboardDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (
    !flags.isClosureEnabled(
      'security-dashboard.aggregator' as ClosureKey,
      tenantId,
    )
  )
    return null;
  if (!repository) {
    throw new Error(
      'Closure "security-dashboard.aggregator" is enabled but ' +
        'DatabaseService is not wired into SecurityDashboardModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}
