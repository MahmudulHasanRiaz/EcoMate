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
 * getTopOffenders $queryRawUnsafe (1), getBlockActivity (1),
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
 * EXCLUSIONS — stay on Prisma: updateRetentionPolicy upsert
 * (write), EventAggregatorService (deleteMany/$executeRawUnsafe
 * rollups + retention findMany inside that write closure),
 * RetentionCleanupService, SecurityEventProcessor dedup read
 * inside its write tx, emitter writes.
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
}
