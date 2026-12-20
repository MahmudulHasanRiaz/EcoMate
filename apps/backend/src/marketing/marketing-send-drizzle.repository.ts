import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import type { MarketingEntityLevelName } from './marketing-drizzle.repository';

/**
 * Packet30-D — marketing sends exactly-once claim legs
 * (proposed key 'marketing.send-claim', flag OFF; registry + env
 * companions coordinator-owned, NOT edited here).
 *
 * Converted legs (provider send/fetch always OUTSIDE any tx):
 * - MarketingEntitiesService.setEntityStatus (campaign/adset/ad
 *   on-off): loadEntity chain + status update + audit.
 * - MarketingConnectionsService.setCampaignStatus
 *   (pause/resume): campaign load + status update + audit.
 * - MarketingConnectionsService.discoverAdAccounts: connection
 *   load + per-account find/update/create + audit, folded into
 *   ONE apply tx after the provider list call.
 *
 * Tokens/secrets are NEVER selected here: connection columns are
 * id + status + platform slug only. The encrypted-token load,
 * decrypt and token-refresh write stay on the existing Prisma
 * secret leg (pinned/refused — a read-only leg, no write split;
 * refresh writes remain the token closure's). Sync, OAuth,
 * connection create/update/disconnect/revoke, webhook HMAC and
 * every money closure likewise stay Prisma pinned.
 *
 * Exactly-once hardening (pinned divergences, flag-ON only):
 * Prisma read-then-send-then-unconditional-update lets two
 * concurrent same-target calls both send to the provider and
 * both audit. Here the claim tx locks the entity row FOR
 * UPDATE, runs the service's pure prepare() validation
 * (identical messages/precedence) inside the tx, then flips
 * local status with a conditional UPDATE ... WHERE status <>
 * target (entities path also claims an archived already-target
 * row, clearing isArchived, matching its finalize shape):
 * exactly one caller claims and sends; a duplicate that finds
 * the target already claimed/applied returns ok WITHOUT a
 * second provider send or audit row. Local status therefore
 * shows the target while the send is in flight (Prisma showed
 * the prior status until success); a failed send conditionally
 * reverts to the prior status/effectiveStatus/isArchived
 * (never clobbering a row an opposite claim has since moved),
 * and a process death mid-send leaves local=target for the
 * next sync to reconcile, with no audit row. Concurrent
 * OPPOSITE-target calls are still last-claim-wins with racing
 * provider sends — closing that needs a claim/lease column
 * (DDL), refused here. Finalize stamps lastSyncedAt only
 * while the row still holds the target and inserts the audit
 * row in the same tx (Prisma: two autocommits).
 *
 * Discover: existing rows lock FOR UPDATE; creates use
 * INSERT ... ON CONFLICT (tenant_id, "providerAccountId") DO
 * NOTHING + re-read, so two concurrent discovers create each
 * ad account exactly once (Prisma: unique-violation abort
 * after partial writes). Branch parity preserved: other-
 * connection connected accounts skip, same/disconnected
 * accounts update (even without currency), creates without
 * currency skip.
 *
 * SQL-first: parameterized pure SQL, tenant_id = $1 explicit +
 * withTenant RLS GUC (Prisma legs relied on RLS alone).
 * TIMESTAMP(3) AT TIME ZONE 'UTC', connection status ::text.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;
type Row = Record<string, unknown>;

const ENTITY_TABLE: Record<MarketingEntityLevelName, string> = {
  campaign: '"MarketingCampaign"',
  adset: '"MarketingAdSet"',
  ad: '"MarketingAd"',
};

/** Secret-free claim context (never token columns). */
export interface MarketingSendClaim {
  claimed: boolean;
  level: MarketingEntityLevelName;
  id: string;
  providerEntityId: string;
  providerParentId?: string;
  providerAccountId: string;
  platformSlug: string;
  connectionId: string | null;
  connectionStatus: string | null;
  priorStatus: string;
  priorEffectiveStatus: string | null;
  priorIsArchived: boolean;
  deletedFromProvider: boolean;
  name: string;
}

export interface DiscoveredAccountInput {
  id: string;
  name: string;
  currency?: string;
  timezone_name?: string;
  account_status?: number;
}

const AD_ACCOUNT_RETURNING = `tenant_id AS "tenantId", id, "connectionId",
  "businessId", "providerAccountId", name, currency, timezone, status,
  "isActive", "defaultPaymentAccountId",
  ("lastSyncAt" AT TIME ZONE 'UTC') AS "lastSyncAt", "lastError",
  ("createdAt" AT TIME ZONE 'UTC') AS "createdAt",
  ("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

function toDate(v: unknown): Date {
  return v instanceof Date ? v : new Date(v as string);
}
function mapAdAccount(r: Row): Row {
  return {
    ...r,
    lastSyncAt: r.lastSyncAt ? toDate(r.lastSyncAt) : null,
    createdAt: toDate(r.createdAt),
    updatedAt: toDate(r.updatedAt),
  };
}

/**
 * Dual-path send selection: proposed 'marketing.send-claim' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_MARKETING_SEND_CLAIM
 * (+ cohort), gated by DRIZZLE_DATABASE_ENABLED. Default off =
 * Prisma. Enabled but unwired throws rather than silently
 * serving Prisma.
 */
export function marketingDrizzleSend(
  flags: ClosureFlagsService | undefined,
  repository: MarketingSendDrizzleRepository | undefined,
): { repository: MarketingSendDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled('marketing.send-claim' as ClosureKey, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "marketing.send-claim" is enabled but DatabaseService ' +
        'is not wired into MarketingModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export class MarketingSendDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Claim tx: entity FOR UPDATE + secret-free chain, prepare()
   * validation, conditional status flip. Null = entity absent
   * (service throws its own not-found shape). claimed=false =
   * target already applied/claimed; caller must not send.
   */
  async claimEntityStatus(
    tenantId: string,
    level: MarketingEntityLevelName,
    id: string,
    target: 'ACTIVE' | 'PAUSED',
    opts: { clearArchived: boolean },
    prepare: (claim: MarketingSendClaim) => void,
  ): Promise<MarketingSendClaim | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const chain =
          level === 'campaign'
            ? `e."providerCampaignId" AS "providerEntityId",
               NULL AS "providerParentId", aa."providerAccountId",
               aa."connectionId", c.status::text AS "connectionStatus",
               p.slug::text AS "platformSlug"
               FROM "MarketingCampaign" e
               LEFT JOIN "AdAccount" aa
                 ON aa.id = e."adAccountId" AND aa.tenant_id = $1
               LEFT JOIN "MarketingConnection" c
                 ON c.id = aa."connectionId" AND c.tenant_id = $1
               LEFT JOIN "MarketingPlatform" p ON p.id = c."platformId"`
            : level === 'adset'
              ? `e."providerAdSetId" AS "providerEntityId",
                 camp."providerCampaignId" AS "providerParentId",
                 aa."providerAccountId", aa."connectionId",
                 c.status::text AS "connectionStatus",
                 p.slug::text AS "platformSlug"
                 FROM "MarketingAdSet" e
                 LEFT JOIN "MarketingCampaign" camp
                   ON camp.id = e."campaignId" AND camp.tenant_id = $1
                 LEFT JOIN "AdAccount" aa
                   ON aa.id = camp."adAccountId" AND aa.tenant_id = $1
                 LEFT JOIN "MarketingConnection" c
                   ON c.id = aa."connectionId" AND c.tenant_id = $1
                 LEFT JOIN "MarketingPlatform" p ON p.id = c."platformId"`
              : `e."providerAdId" AS "providerEntityId",
                 camp."providerCampaignId" AS "providerParentId",
                 aa."providerAccountId", aa."connectionId",
                 c.status::text AS "connectionStatus",
                 p.slug::text AS "platformSlug"
                 FROM "MarketingAd" e
                 LEFT JOIN "MarketingAdSet" s
                   ON s.id = e."adSetId" AND s.tenant_id = $1
                 LEFT JOIN "MarketingCampaign" camp
                   ON camp.id = s."campaignId" AND camp.tenant_id = $1
                 LEFT JOIN "AdAccount" aa
                   ON aa.id = camp."adAccountId" AND aa.tenant_id = $1
                 LEFT JOIN "MarketingConnection" c
                   ON c.id = aa."connectionId" AND c.tenant_id = $1
                 LEFT JOIN "MarketingPlatform" p ON p.id = c."platformId"`;
        const effective =
          level === 'campaign' ? 'e."effectiveStatus"' : 'NULL';
        const rows = await tx.query(
          `SELECT e.id, e.name, e.status, ${effective} AS "effectiveStatus",
                  e."isArchived", e."deletedFromProvider", ${chain}
           WHERE e.tenant_id = $1 AND e.id = $2
           FOR UPDATE OF e`,
          [tenantId, id],
        );
        if (!rows.length) return null;
        const r = rows[0];
        const claim: MarketingSendClaim = {
          claimed: false,
          level,
          id: r.id as string,
          providerEntityId: r.providerEntityId as string,
          providerParentId:
            (r.providerParentId as string | null) ?? undefined,
          providerAccountId: r.providerAccountId as string,
          platformSlug: r.platformSlug as string,
          connectionId: (r.connectionId as string | null) ?? null,
          connectionStatus: (r.connectionStatus as string | null) ?? null,
          priorStatus: r.status as string,
          priorEffectiveStatus:
            (r.effectiveStatus as string | null) ?? null,
          priorIsArchived: r.isArchived as boolean,
          deletedFromProvider: r.deletedFromProvider as boolean,
          name: r.name as string,
        };
        prepare(claim);
        const claimed = await tx.query(
          `UPDATE ${ENTITY_TABLE[level]}
           SET status = $3,
               ${level === 'campaign' ? '"effectiveStatus" = $3,' : ''}
               ${opts.clearArchived ? '"isArchived" = false,' : ''}
               "updatedAt" = ${NOW_UTC}
           WHERE tenant_id = $1 AND id = $2
             AND (status <> $3 ${opts.clearArchived ? 'OR "isArchived"' : ''})
           RETURNING id`,
          [tenantId, id, target],
        );
        claim.claimed = claimed.length > 0;
        return claim;
      },
      WRITE_OPTIONS,
    );
  }

  /** Finalize after provider success: stamp + audit, one tx. */
  async finalizeEntityStatus(
    tenantId: string,
    level: MarketingEntityLevelName,
    id: string,
    target: 'ACTIVE' | 'PAUSED',
    opts: {
      clearArchived: boolean;
      audit: {
        action: string;
        entityType: string;
        actorId?: string;
        metadata?: Record<string, unknown>;
      };
    },
  ): Promise<boolean> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE ${ENTITY_TABLE[level]}
           SET status = $3,
               ${level === 'campaign' ? '"effectiveStatus" = $3,' : ''}
               ${opts.clearArchived ? '"isArchived" = false,' : ''}
               "lastSyncedAt" = ${NOW_UTC}, "updatedAt" = ${NOW_UTC}
           WHERE tenant_id = $1 AND id = $2 AND status = $3
           RETURNING id`,
          [tenantId, id, target],
        );
        await tx.query(
          `INSERT INTO "MarketingAuditLog"
             (tenant_id, id, action, "entityType", "entityId",
              "actorId", metadata, "createdAt")
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, ${NOW_UTC})`,
          [
            tenantId,
            randomUUID(),
            opts.audit.action,
            opts.audit.entityType,
            id,
            opts.audit.actorId ?? null,
            JSON.stringify(opts.audit.metadata ?? {}),
          ],
        );
        return rows.length > 0;
      },
      WRITE_OPTIONS,
    );
  }

  /** Conditional revert after provider failure. */
  async revertEntityStatus(
    tenantId: string,
    claim: MarketingSendClaim,
    target: 'ACTIVE' | 'PAUSED',
  ): Promise<boolean> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const campaign = claim.level === 'campaign';
        const rows = await tx.query(
          `UPDATE ${ENTITY_TABLE[claim.level]}
           SET status = $3,
               ${campaign ? '"effectiveStatus" = $4,' : ''}
               "isArchived" = $${campaign ? 5 : 4},
               "updatedAt" = ${NOW_UTC}
           WHERE tenant_id = $1 AND id = $2
             AND status = $${campaign ? 6 : 5}
           RETURNING id`,
          campaign
            ? [
                tenantId,
                claim.id,
                claim.priorStatus,
                claim.priorEffectiveStatus,
                claim.priorIsArchived,
                target,
              ]
            : [
                tenantId,
                claim.id,
                claim.priorStatus,
                claim.priorIsArchived,
                target,
              ],
        );
        return rows.length > 0;
      },
      WRITE_OPTIONS,
    );
  }

  /** Discover pre-read: secret-free connection + platform slug. */
  async discoverConnection(
    tenantId: string,
    connectionId: string,
  ): Promise<{ id: string; status: string; platformSlug: string | null } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT c.id, c.status::text AS status,
                  p.slug::text AS "platformSlug"
           FROM "MarketingConnection" c
           LEFT JOIN "MarketingPlatform" p ON p.id = c."platformId"
           WHERE c.tenant_id = $1 AND c.id = $2`,
          [tenantId, connectionId],
        );
        return rows.length
          ? (rows[0] as {
              id: string;
              status: string;
              platformSlug: string | null;
            })
          : null;
      },
      READ_OPTIONS,
    );
  }

  /**
   * Discover apply tx (provider list already fetched outside):
   * per-account locked branch parity + audit, one tx.
   */
  async applyDiscoveredAccounts(
    tenantId: string,
    connectionId: string,
    accounts: DiscoveredAccountInput[],
    userId: string | undefined,
  ): Promise<{
    results: Row[];
    skippedOtherConnection: Array<{
      providerAccountId: string;
      existingConnectionId: string;
    }>;
    skippedNoCurrency: string[];
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const results: Row[] = [];
        const skippedOtherConnection: Array<{
          providerAccountId: string;
          existingConnectionId: string;
        }> = [];
        const skippedNoCurrency: string[] = [];

        const findExisting = async (providerAccountId: string) => {
          const rows = await tx.query(
            `SELECT a.id, a."connectionId", a."isActive", a.status,
                    c.status::text AS "connectionStatus"
             FROM "AdAccount" a
             LEFT JOIN "MarketingConnection" c
               ON c.id = a."connectionId" AND c.tenant_id = $1
             WHERE a.tenant_id = $1 AND a."providerAccountId" = $2
             FOR UPDATE OF a`,
            [tenantId, providerAccountId],
          );
          return rows[0] ?? null;
        };
        const applyExisting = async (
          existing: Row,
          acc: DiscoveredAccountInput,
        ): Promise<boolean> => {
          const isDisconnected =
            !existing.isActive ||
            existing.status === 'DISCONNECTED' ||
            existing.connectionStatus !== 'connected';
          if (existing.connectionId !== connectionId && !isDisconnected) {
            skippedOtherConnection.push({
              providerAccountId: acc.id,
              existingConnectionId: existing.connectionId as string,
            });
            return true;
          }
          const rows = await tx.query(
            `UPDATE "AdAccount"
             SET "connectionId" = $3, name = $4, status = 'ACTIVE',
                 "isActive" = true, "updatedAt" = ${NOW_UTC}
             WHERE tenant_id = $1 AND id = $2
             RETURNING ${AD_ACCOUNT_RETURNING}`,
            [tenantId, existing.id, connectionId, acc.name],
          );
          results.push(mapAdAccount(rows[0]));
          return true;
        };

        for (const acc of accounts) {
          const existing = await findExisting(acc.id);
          if (existing) {
            await applyExisting(existing, acc);
            continue;
          }
          if (!acc.currency) {
            skippedNoCurrency.push(acc.id);
            continue;
          }
          const inserted = await tx.query(
            `INSERT INTO "AdAccount" AS a
               (tenant_id, id, "connectionId", "providerAccountId",
                name, currency, timezone, status,
                "createdAt", "updatedAt")
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
                     ${NOW_UTC}, ${NOW_UTC})
             ON CONFLICT (tenant_id, "providerAccountId") DO NOTHING
             RETURNING ${AD_ACCOUNT_RETURNING}`,
            [
              tenantId,
              randomUUID(),
              connectionId,
              acc.id,
              acc.name,
              acc.currency,
              acc.timezone_name ?? null,
              acc.account_status === 1
                ? 'ACTIVE'
                : String(acc.account_status),
            ],
          );
          if (inserted.length) {
            results.push(mapAdAccount(inserted[0]));
            continue;
          }
          // Concurrent discover created it first: locked re-read
          // and the existing-account branch decides update/skip.
          const raced = await findExisting(acc.id);
          if (raced) await applyExisting(raced, acc);
        }

        await tx.query(
          `INSERT INTO "MarketingAuditLog"
             (tenant_id, id, action, "entityType", "entityId",
              "actorId", metadata, "createdAt")
           VALUES ($1, $2, 'ad_account.discover', 'connection', $3,
                   $4, $5::jsonb, ${NOW_UTC})`,
          [
            tenantId,
            randomUUID(),
            connectionId,
            userId ?? null,
            JSON.stringify({ discovered: results.length }),
          ],
        );
        return { results, skippedOtherConnection, skippedNoCurrency };
      },
      WRITE_OPTIONS,
    );
  }
}
