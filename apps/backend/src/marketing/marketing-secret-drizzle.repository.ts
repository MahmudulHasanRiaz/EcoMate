import { randomUUID } from 'node:crypto';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Packet38-C backend residue secret/external (flags OFF,
 * fail-to-Prisma): two closures.
 *
 * 'marketing.oauth-secret' (14 Prisma delegate sites):
 * - MarketingOAuthService (12): callback platform findFirst +
 *   reconnect findFirst + connection create/update + audit
 *   create; availableAdAccounts adAccount findMany;
 *   selectAdAccounts per-account findFirst + update/update/
 *   create + audit create; loadConnection connection findFirst.
 * - MarketingPlatformsService (2): ensureDefaults upsert,
 *   list findMany (+ tenant-scoped connection count).
 *
 * 'marketing.webhook-secret' (3 sites):
 * - MarketingWebhooksController: verify-token setting read,
 *   app-secret setting read, raw-payload create.
 *
 * STRICT SECRET RULE: plaintext tokens never enter this
 * repository (the service encrypts before / decrypts after,
 * exactly as the Prisma path) and ciphertext is an internal
 * field only — callback/select/available/list results carry
 * no token column, and the one internal load
 * (loadConnectionSecret) is consumed solely to decrypt for
 * the provider call, never returned to a caller or logged.
 * Webhook secrets never leave this repository at all:
 * verify/signature checks return booleans computed here.
 * Nothing here logs; errors carry no credential material.
 * Golden sentinel asserts neither plaintext nor ciphertext
 * nor webhook secret appears in any result or log.
 *
 * Whole-op tx: callback connection write + audit are ONE
 * withTenant tx (Prisma: two autocommits — atomicity
 * hardening, result unchanged). selectAdAccounts folds the
 * per-account find/update/create loop + audit into ONE tx
 * under a per-tenant advisory xact lock, so two concurrent
 * selects create/re-enable each account exactly once
 * (Prisma: unique-violation abort after partial writes);
 * branch parity and skipped reasons are preserved. The
 * provider list call stays OUTSIDE any tx (service).
 * Context-less legs stay Prisma by design: platform
 * ensureDefaults at application bootstrap has no tenant
 * context, and a public webhook with no resolved tenant
 * context likewise fails to Prisma (selector returns null).
 *
 * PINNED on Prisma: token-refresh / decrypted-token legs in
 * MarketingConnectionsService + sync (separate token
 * closure), connection create/update/disconnect/revoke,
 * marketing sync + allocation (money-adjacent), OAuth apps
 * console client (platform-side).
 *
 * SQL-first: parameterized pure SQL ($1 tenant in every
 * tenant statement, defence in depth over withTenant RLS;
 * MarketingPlatform is the global registry, no tenant_id),
 * explicit column lists, TIMESTAMP(3) AT TIME ZONE 'UTC'
 * reads and (now() AT TIME ZONE 'UTC') writes, app-
 * generated ids. Registry entries + DRIZZLE_CLOSURE_
 * MARKETING_OAUTH_SECRET / _WEBHOOK_SECRET (+_TENANTS)
 * companions are coordinator-owned at integration; the
 * ClosureKey casts go away then. Defaults OFF.
 */

export const MARKETING_OAUTH_SECRET_CLOSURE =
  'marketing.oauth-secret' as ClosureKey;
export const MARKETING_WEBHOOK_SECRET_CLOSURE =
  'marketing.webhook-secret' as ClosureKey;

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

function toDate(v: unknown): Date {
  return v instanceof Date ? v : new Date(v as string);
}
function optDate(v: unknown): Date | null {
  return v == null ? null : toDate(v);
}

const AD_ACCOUNT_RETURNING = `tenant_id AS "tenantId", id, "connectionId",
  "businessId", "providerAccountId", name, currency, timezone, status,
  "isActive", "defaultPaymentAccountId",
  ("lastSyncAt" AT TIME ZONE 'UTC') AS "lastSyncAt", "lastError",
  ("createdAt" AT TIME ZONE 'UTC') AS "createdAt",
  ("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

function mapAdAccount(r: Row): Row {
  return {
    ...r,
    lastSyncAt: optDate(r.lastSyncAt),
    createdAt: toDate(r.createdAt),
    updatedAt: toDate(r.updatedAt),
  };
}

/** Encrypted-token write payload (ciphertext only, internal). */
export interface OAuthConnectionWrite {
  providerUserId: string | null;
  providerBusinessId: string | null;
  accessTokenEnc: string;
  refreshTokenEnc: string | null;
  tokenType: string | null;
  tokenExpiry: Date | null;
}

export type OAuthCallbackWriteResult =
  | { outcome: 'platform-missing' }
  | { outcome: 'reconnect-missing' }
  | { outcome: 'written'; connectionId: string; reconnected: boolean };

export interface SelectedAdAccountInput {
  providerAccountId: string;
  name: string;
  currency: string;
  timezone: string | null;
  status: string;
}

/**
 * Internal connection load: ciphertext for the service's
 * decrypt-for-provider-call only. Never return to a caller.
 */
export interface InternalConnectionSecret {
  id: string;
  status: string;
  platformSlug: string;
  accessTokenEnc: string | null;
}

function selectSecret(
  flags: ClosureFlagsService | undefined,
  repository: MarketingSecretDrizzleRepository | undefined,
  key: ClosureKey,
): { repository: MarketingSecretDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  // Context-less (bootstrap seed, unresolved public webhook)
  // stays Prisma even when the flag is on.
  if (!tenantId) return null;
  if (!flags?.isClosureEnabled(key, tenantId)) return null;
  if (!repository) {
    throw new Error(
      `Closure "${key}" is enabled but DatabaseService is not wired ` +
        'into MarketingModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export function marketingDrizzleOAuthSecret(
  flags: ClosureFlagsService | undefined,
  repository: MarketingSecretDrizzleRepository | undefined,
) {
  return selectSecret(flags, repository, MARKETING_OAUTH_SECRET_CLOSURE);
}

export function marketingDrizzleWebhookSecret(
  flags: ClosureFlagsService | undefined,
  repository: MarketingSecretDrizzleRepository | undefined,
) {
  return selectSecret(flags, repository, MARKETING_WEBHOOK_SECRET_CLOSURE);
}

function timingSafeEqualText(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export class MarketingSecretDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  // ── Platforms (global registry; count is tenant-scoped) ──

  async ensurePlatforms(
    tenantId: string,
    platforms: readonly { slug: string; name: string }[],
  ): Promise<void> {
    await this.database.withTenant(
      tenantId,
      async (tx) => {
        for (const p of platforms) {
          await tx.query(
            `INSERT INTO "MarketingPlatform" (id, slug, name, status, "createdAt")
             VALUES ($1, $2, $3, 'active', ${NOW_UTC})
             ON CONFLICT (slug) DO UPDATE
               SET name = EXCLUDED.name, status = 'active'`,
            [randomUUID(), p.slug, p.name],
          );
        }
      },
      WRITE_OPTIONS,
    );
  }

  async listPlatforms(tenantId: string): Promise<Row[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT p.id, p.name, p.slug::text AS slug, p.status,
                  (p."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
                  COUNT(c.id)::int AS "connectionCount"
             FROM "MarketingPlatform" p
             LEFT JOIN "MarketingConnection" c
               ON c."platformId" = p.id AND c.tenant_id = $1
            GROUP BY p.id, p.name, p.slug, p.status, p."createdAt"
            ORDER BY p.name ASC`,
          [tenantId],
        );
        return rows.map((r) => ({
          id: r.id,
          name: r.name,
          slug: r.slug,
          status: r.status,
          createdAt: toDate(r.createdAt),
          _count: { connections: r.connectionCount },
        }));
      },
      READ_OPTIONS,
    );
  }

  // ── OAuth callback write (connection + audit, one tx) ──

  async callbackWrite(
    tenantId: string,
    input: {
      providerSlug: string;
      reconnectConnectionId?: string;
      data: OAuthConnectionWrite;
      actorId: string;
    },
  ): Promise<OAuthCallbackWriteResult> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const platforms = await tx.query(
          `SELECT id FROM "MarketingPlatform" WHERE slug::text = $1`,
          [input.providerSlug],
        );
        if (!platforms[0]) return { outcome: 'platform-missing' as const };
        const platformId = platforms[0].id as string;

        let existingId: string | null = null;
        if (input.reconnectConnectionId) {
          const existing = await tx.query(
            `SELECT id FROM "MarketingConnection"
              WHERE tenant_id = $1 AND id = $2 AND "platformId" = $3`,
            [tenantId, input.reconnectConnectionId, platformId],
          );
          if (!existing[0]) return { outcome: 'reconnect-missing' as const };
          existingId = existing[0].id as string;
        }

        const d = input.data;
        let connectionId: string;
        if (existingId) {
          const rows = await tx.query(
            `UPDATE "MarketingConnection"
                SET "providerUserId" = $3, "providerBusinessId" = $4,
                    "accessTokenEnc" = $5, "refreshTokenEnc" = $6,
                    "tokenType" = $7, "tokenExpiry" = $8,
                    status = 'connected', "lastError" = NULL,
                    "updatedAt" = ${NOW_UTC}
              WHERE tenant_id = $1 AND id = $2
              RETURNING id`,
            [
              tenantId,
              existingId,
              d.providerUserId,
              d.providerBusinessId,
              d.accessTokenEnc,
              d.refreshTokenEnc,
              d.tokenType,
              d.tokenExpiry,
            ],
          );
          connectionId = rows[0].id as string;
        } else {
          connectionId = randomUUID();
          await tx.query(
            `INSERT INTO "MarketingConnection"
               (tenant_id, id, "platformId", "providerUserId",
                "providerBusinessId", "accessTokenEnc", "refreshTokenEnc",
                "tokenType", "tokenExpiry", status, "lastError",
                "createdAt", "updatedAt")
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
                     'connected', NULL, ${NOW_UTC}, ${NOW_UTC})`,
            [
              tenantId,
              connectionId,
              platformId,
              d.providerUserId,
              d.providerBusinessId,
              d.accessTokenEnc,
              d.refreshTokenEnc,
              d.tokenType,
              d.tokenExpiry,
            ],
          );
        }

        await tx.query(
          `INSERT INTO "MarketingAuditLog"
             (tenant_id, id, action, "entityType", "entityId",
              "actorId", metadata, "createdAt")
           VALUES ($1, $2, $3, 'connection', $4, $5, $6::jsonb, ${NOW_UTC})`,
          [
            tenantId,
            randomUUID(),
            existingId
              ? 'connection.oauth_reconnect'
              : 'connection.oauth_create',
            connectionId,
            input.actorId,
            JSON.stringify({ provider: input.providerSlug }),
          ],
        );
        return {
          outcome: 'written' as const,
          connectionId,
          reconnected: Boolean(existingId),
        };
      },
      WRITE_OPTIONS,
    );
  }

  /** Local ad-account state for the picker (no secret columns). */
  async localAdAccounts(
    tenantId: string,
    providerAccountIds: string[],
  ): Promise<Row[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT a."providerAccountId", a."connectionId", a."isActive",
                  a.status, c.status::text AS "connectionStatus"
             FROM "AdAccount" a
             LEFT JOIN "MarketingConnection" c
               ON c.id = a."connectionId" AND c.tenant_id = $1
            WHERE a.tenant_id = $1 AND a."providerAccountId" = ANY($2)`,
          [tenantId, providerAccountIds],
        );
        return rows.map((r) => ({
          providerAccountId: r.providerAccountId,
          connectionId: r.connectionId,
          isActive: r.isActive,
          status: r.status,
          connection:
            r.connectionStatus == null
              ? null
              : { status: r.connectionStatus },
        }));
      },
      READ_OPTIONS,
    );
  }

  /**
   * Select/re-enable apply tx (provider list already fetched
   * outside). Candidates are pre-validated by the service
   * (accessible + currency present); already-connected-elsewhere
   * skips are decided here under the advisory lock.
   */
  async selectAdAccounts(
    tenantId: string,
    input: {
      connectionId: string;
      provider: string;
      candidates: SelectedAdAccountInput[];
      skippedBefore: {
        providerAccountId: string;
        reason: string;
        existingState?: string;
      }[];
      actorId?: string;
    },
  ): Promise<{ connected: Row[]; reEnabled: Row[]; skipped: Row[] }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await tx.query(
          `SELECT pg_advisory_xact_lock(hashtext($1), hashtext('marketing-oauth-select'))`,
          [tenantId],
        );
        const connected: Row[] = [];
        const reEnabled: Row[] = [];
        const skipped: Row[] = [...input.skippedBefore];

        for (const acc of input.candidates) {
          const existingRows = await tx.query(
            `SELECT a.id, a."connectionId", a."isActive", a.status,
                    c.status::text AS "connectionStatus"
               FROM "AdAccount" a
               LEFT JOIN "MarketingConnection" c
                 ON c.id = a."connectionId" AND c.tenant_id = $1
              WHERE a.tenant_id = $1 AND a."providerAccountId" = $2
              FOR UPDATE OF a`,
            [tenantId, acc.providerAccountId],
          );
          const existing = existingRows[0];
          if (existing) {
            const isDisconnected =
              !existing.isActive ||
              existing.status === 'DISCONNECTED' ||
              existing.connectionStatus !== 'connected';
            if (isDisconnected || existing.connectionId === input.connectionId) {
              const rows = await tx.query(
                `UPDATE "AdAccount"
                    SET "connectionId" = $3, name = $4, status = $5,
                        "isActive" = true, "updatedAt" = ${NOW_UTC}
                  WHERE tenant_id = $1 AND id = $2
                  RETURNING ${AD_ACCOUNT_RETURNING}`,
                [
                  tenantId,
                  existing.id,
                  input.connectionId,
                  acc.name,
                  acc.status,
                ],
              );
              const row = mapAdAccount(rows[0]);
              connected.push(row);
              if (isDisconnected) reEnabled.push(row);
            } else {
              skipped.push({
                providerAccountId: acc.providerAccountId,
                reason: 'already connected',
                existingState: 'connected',
              });
            }
            continue;
          }
          const rows = await tx.query(
            `INSERT INTO "AdAccount"
               (tenant_id, id, "connectionId", "providerAccountId", name,
                currency, timezone, status, "isActive",
                "createdAt", "updatedAt")
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true,
                     ${NOW_UTC}, ${NOW_UTC})
             RETURNING ${AD_ACCOUNT_RETURNING}`,
            [
              tenantId,
              randomUUID(),
              input.connectionId,
              acc.providerAccountId,
              acc.name,
              acc.currency,
              acc.timezone,
              acc.status,
            ],
          );
          connected.push(mapAdAccount(rows[0]));
        }

        await tx.query(
          `INSERT INTO "MarketingAuditLog"
             (tenant_id, id, action, "entityType", "entityId",
              "actorId", metadata, "createdAt")
           VALUES ($1, $2, 'ad_account.oauth_select', 'connection', $3,
                   $4, $5::jsonb, ${NOW_UTC})`,
          [
            tenantId,
            randomUUID(),
            input.connectionId,
            input.actorId ?? null,
            JSON.stringify({
              provider: input.provider,
              connected: connected.length,
              reEnabled: reEnabled.length,
              skipped: skipped.length,
            }),
          ],
        );
        return { connected, reEnabled, skipped };
      },
      WRITE_OPTIONS,
    );
  }

  /** Internal only — see InternalConnectionSecret. */
  async loadConnectionSecret(
    tenantId: string,
    connectionId: string,
  ): Promise<InternalConnectionSecret | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT c.id, c.status::text AS status, c."accessTokenEnc",
                  p.slug::text AS "platformSlug"
             FROM "MarketingConnection" c
             LEFT JOIN "MarketingPlatform" p ON p.id = c."platformId"
            WHERE c.tenant_id = $1 AND c.id = $2`,
          [tenantId, connectionId],
        );
        if (!rows[0]) return null;
        return {
          id: rows[0].id as string,
          status: rows[0].status as string,
          platformSlug: (rows[0].platformSlug as string) ?? '',
          accessTokenEnc: (rows[0].accessTokenEnc as string) ?? null,
        };
      },
      READ_OPTIONS,
    );
  }

  // ── Webhook secret checks (secret never leaves here) ──

  private async settingValue(
    tenantId: string,
    key: string,
  ): Promise<string | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT value FROM "SystemSetting"
            WHERE tenant_id = $1 AND key = $2`,
          [tenantId, key],
        );
        return (rows[0]?.value as string) ?? null;
      },
      READ_OPTIONS,
    );
  }

  async verifyTokenMatches(
    tenantId: string,
    settingKey: string,
    token: string | undefined,
  ): Promise<boolean> {
    if (!token) return false;
    const value = await this.settingValue(tenantId, settingKey);
    return Boolean(value) && timingSafeEqualText(token, value as string);
  }

  async signatureMatches(
    tenantId: string,
    settingKey: string,
    raw: Buffer | undefined,
    providedHex: string,
  ): Promise<boolean> {
    if (!raw || !providedHex) return false;
    const secret = await this.settingValue(tenantId, settingKey);
    if (!secret) return false;
    const expected = createHmac('sha256', secret).update(raw).digest('hex');
    return timingSafeEqualText(providedHex.toLowerCase(), expected);
  }

  async createRawPayload(
    tenantId: string,
    input: {
      provider: string;
      endpoint: string;
      objectType: string;
      objectId: string | null;
      payloadJson: unknown;
    },
  ): Promise<void> {
    await this.database.withTenant(
      tenantId,
      async (tx) => {
        await tx.query(
          `INSERT INTO "MarketingRawPayload"
             (tenant_id, id, provider, endpoint, "objectType",
              "objectId", "payloadJson", "receivedAt")
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, ${NOW_UTC})`,
          [
            tenantId,
            randomUUID(),
            input.provider,
            input.endpoint,
            input.objectType,
            input.objectId,
            JSON.stringify(input.payloadJson ?? null),
          ],
        );
      },
      WRITE_OPTIONS,
    );
  }
}
