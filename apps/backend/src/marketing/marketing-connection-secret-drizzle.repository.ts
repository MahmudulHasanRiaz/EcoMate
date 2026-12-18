import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet42-C secret/external residue — 'marketing.connection-secret'
 * (flag OFF, fail-to-Prisma): MarketingConnectionsService
 * create / update / remove, the manual-token connection writes
 * pinned on Prisma since packet13f/19-B. (smtp-settings.secret
 * and storage.external-config already landed packet32-E;
 * marketing.oauth-secret/webhook-secret packet38-C;
 * gateways.credential-merge packet41-C.)
 *
 * SECRET RULE (stricter than Prisma): the token columns are
 * WRITE-ONLY here. accessTokenEnc/refreshTokenEnc appear only as
 * INSERT/UPDATE target columns bound to ciphertext parameters
 * (EncryptionService runs in the service; plaintext never reaches
 * SQL) — they are never in any SELECT or RETURNING list, so no
 * stored secret value ever leaves PostgreSQL on this path, and
 * results need no sanitize step. Nothing here logs. Golden
 * sentinel asserts seeded ciphertext + supplied plaintext appear
 * in no result; unit spec asserts no SELECT/RETURNING names a
 * secret column.
 *
 * Whole-op tx (one withTenant, explicit tenant_id = $1 on every
 * tenant statement, defence in depth over RLS; MarketingPlatform
 * is the global registry, no tenant_id — packet38 precedent):
 * connection write + audit create are ONE tx (Prisma: two
 * autocommits — atomicity hardening, result unchanged). Remove
 * deletes only under a NOT EXISTS ad-account guard in the same
 * statement, so a racing ad-account create cannot slip between
 * the activity probe and the delete.
 *
 * Provider token validation stays OUTSIDE any tx in the service,
 * exactly as today. PINNED on Prisma: disconnect + token refresh
 * (both must decrypt the stored token for the provider
 * revoke/refresh call — a later slice, packet38 loadConnection-
 * Secret pattern), update with dto.name set (no such column;
 * Prisma validation error preserved by falling back), create
 * with a non-enum provider slug (same reason), and every
 * context-less caller (selector returns null).
 *
 * Parity: result shapes mirror Prisma include platform (+ _count
 * adAccounts on create) minus the token columns sanitize()
 * strips; present-key update discipline preserved (service builds
 * the same data object); updatedAt written (now() AT TIME ZONE
 * 'UTC'), ids app-generated; 23505 -> P2002, 23503 -> P2003,
 * update-of-vanished-row -> P2025.
 */

export const MARKETING_CONNECTION_SECRET_CLOSURE =
  'marketing.connection-secret' as ClosureKey;

/** MarketingPlatformSlug enum labels; others stay Prisma (header). */
export const MARKETING_PLATFORM_SLUGS = [
  'facebook',
  'google_ads',
  'tiktok',
  'linkedin',
] as const;

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

/** Connection columns safe to return — token columns excluded. */
const CONN_COLS = (a: string) =>
  `${a}.tenant_id AS "tenantId", ${a}.id, ${a}."platformId", ` +
  `${a}."providerUserId", ${a}."providerBusinessId", ${a}."tokenType", ` +
  `(${a}."tokenExpiry" AT TIME ZONE 'UTC') AS "tokenExpiry", ` +
  `${a}.status::text AS status, ` +
  `(${a}."lastSyncAt" AT TIME ZONE 'UTC') AS "lastSyncAt", ` +
  `${a}."lastError", (${a}."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `(${a}."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;
const PLATFORM_COLS = (a: string) =>
  `${a}.id AS "platformRowId", ${a}.name AS "platformName", ` +
  `${a}.slug::text AS "platformSlug", ${a}.status AS "platformStatus", ` +
  `(${a}."createdAt" AT TIME ZONE 'UTC') AS "platformCreatedAt"`;

type Row = Record<string, unknown>;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function rethrowPgAsPrisma(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505')
    throw codedError('P2002', 'Unique constraint failed (MarketingConnection)', err);
  if (code === '23503')
    throw codedError('P2003', 'Foreign key constraint failed (MarketingConnection)', err);
  throw err;
}

function toDate(v: unknown): Date {
  return v instanceof Date ? v : new Date(v as string);
}
function optDate(v: unknown): Date | null {
  return v == null ? null : toDate(v);
}

/** Prisma sanitize() shape: connection + nested platform, no tokens. */
function mapConnection(r: Row): Row {
  return {
    tenantId: r.tenantId,
    id: r.id,
    platformId: r.platformId,
    providerUserId: r.providerUserId,
    providerBusinessId: r.providerBusinessId,
    tokenType: r.tokenType,
    tokenExpiry: optDate(r.tokenExpiry),
    status: r.status,
    lastSyncAt: optDate(r.lastSyncAt),
    lastError: r.lastError,
    createdAt: toDate(r.createdAt),
    updatedAt: toDate(r.updatedAt),
    platform: {
      id: r.platformRowId,
      name: r.platformName,
      slug: r.platformSlug,
      status: r.platformStatus,
      createdAt: toDate(r.platformCreatedAt),
    },
  };
}

async function auditInTx(
  tx: Tx,
  tenantId: string,
  action: string,
  entityId: string,
  actorId: string | undefined,
  metadata?: Record<string, unknown>,
): Promise<void> {
  await tx.query(
    `INSERT INTO "MarketingAuditLog" (tenant_id, id, action, "entityType", ` +
      `"entityId", "actorId", metadata, "createdAt") ` +
      `VALUES ($1, $2, $3, 'connection', $4, $5, $6::jsonb, ${NOW_UTC})`,
    [
      tenantId,
      randomUUID(),
      action,
      entityId,
      actorId ?? null,
      JSON.stringify(metadata ?? {}),
    ],
  );
}

export function marketingDrizzleConnectionSecret(
  flags: ClosureFlagsService | undefined,
  repository: MarketingConnectionSecretDrizzleRepository | undefined,
): { repository: MarketingConnectionSecretDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(MARKETING_CONNECTION_SECRET_CLOSURE, tenantId))
    return null;
  if (!repository) {
    throw new Error(
      'Closure "marketing.connection-secret" is enabled but ' +
        'DatabaseService is not wired into MarketingModule; refusing ' +
        'to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export interface ConnectionCreateInput {
  platformId: string;
  providerSlug: string;
  providerUserId: string;
  /** Ciphertext only (service encrypts; plaintext never reaches SQL). */
  accessTokenEnc: string;
  refreshTokenEnc: string | null;
  tokenExpiry: Date | null;
  actorId?: string;
}

/** Present-key update payload; ciphertext only, as above. */
export interface ConnectionUpdateInput {
  providerUserId?: string | null;
  accessTokenEnc?: string;
  refreshTokenEnc?: string;
  tokenExpiry?: Date;
}

export type ConnectionRemoveResult =
  | { outcome: 'missing' }
  | { outcome: 'has-activity' }
  | { outcome: 'deleted' };

export class MarketingConnectionSecretDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Global platform registry lookup (no tenant_id; packet38). */
  async platformBySlug(
    tenantId: string,
    slug: string,
  ): Promise<{ id: string; slug: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id, slug::text AS slug FROM "MarketingPlatform" ` +
            `WHERE slug::text = $1 LIMIT 1`,
          [slug],
        );
        return rows[0]
          ? { id: rows[0].id as string, slug: rows[0].slug as string }
          : null;
      },
      READ_OPTIONS,
    );
  }

  /** Existence + platform slug probe; no secret columns selected. */
  async probeConnection(
    tenantId: string,
    id: string,
  ): Promise<{ id: string; platformSlug: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT c.id, p.slug::text AS "platformSlug" ` +
            `FROM "MarketingConnection" c ` +
            `JOIN "MarketingPlatform" p ON p.id = c."platformId" ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return rows[0]
          ? {
              id: rows[0].id as string,
              platformSlug: rows[0].platformSlug as string,
            }
          : null;
      },
      READ_OPTIONS,
    );
  }

  async createConnection(tenantId: string, input: ConnectionCreateInput) {
    try {
      return await this.database.withTenant(
        tenantId,
        async (tx) => {
          const rows = await tx.query(
            `INSERT INTO "MarketingConnection" AS c (tenant_id, id, ` +
              `"platformId", "providerUserId", "accessTokenEnc", ` +
              `"refreshTokenEnc", "tokenExpiry", status, "createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, $4, $5, $6, $7, 'connected', ${NOW_UTC}, ${NOW_UTC}) ` +
              `RETURNING ${CONN_COLS('c')}`,
            [
              tenantId,
              randomUUID(),
              input.platformId,
              input.providerUserId,
              input.accessTokenEnc,
              input.refreshTokenEnc,
              input.tokenExpiry,
            ],
          );
          const platform = await tx.query(
            `SELECT ${PLATFORM_COLS('p')} FROM "MarketingPlatform" p ` +
              `WHERE p.id = $1 LIMIT 1`,
            [input.platformId],
          );
          await auditInTx(
            tx,
            tenantId,
            'connection.create',
            rows[0].id as string,
            input.actorId,
            { provider: input.providerSlug },
          );
          return {
            ...mapConnection({ ...rows[0], ...platform[0] }),
            _count: { adAccounts: 0 },
          };
        },
        WRITE_OPTIONS,
      );
    } catch (err) {
      rethrowPgAsPrisma(err);
    }
  }

  async updateConnection(
    tenantId: string,
    id: string,
    data: ConnectionUpdateInput,
    actorId?: string,
  ) {
    try {
      return await this.database.withTenant(
        tenantId,
        async (tx) => {
          const sets: string[] = [];
          const params: unknown[] = [tenantId, id];
          const bind = (column: string, value: unknown) => {
            params.push(value);
            sets.push(`"${column}" = $${params.length}`);
          };
          if (data.providerUserId !== undefined)
            bind('providerUserId', data.providerUserId);
          if (data.accessTokenEnc !== undefined)
            bind('accessTokenEnc', data.accessTokenEnc);
          if (data.refreshTokenEnc !== undefined)
            bind('refreshTokenEnc', data.refreshTokenEnc);
          if (data.tokenExpiry !== undefined)
            bind('tokenExpiry', data.tokenExpiry);
          sets.push(`"updatedAt" = ${NOW_UTC}`);
          const rows = await tx.query(
            `UPDATE "MarketingConnection" AS c SET ${sets.join(', ')} ` +
              `FROM "MarketingPlatform" p ` +
              `WHERE c.tenant_id = $1 AND c.id = $2 AND p.id = c."platformId" ` +
              `RETURNING ${CONN_COLS('c')}, ${PLATFORM_COLS('p')}`,
            params,
          );
          if (!rows[0])
            throw codedError(
              'P2025',
              'Record to update not found (MarketingConnection)',
            );
          await auditInTx(tx, tenantId, 'connection.update', id, actorId);
          return mapConnection(rows[0]);
        },
        WRITE_OPTIONS,
      );
    } catch (err) {
      rethrowPgAsPrisma(err);
    }
  }

  async removeConnection(
    tenantId: string,
    id: string,
    actorId?: string,
  ): Promise<ConnectionRemoveResult> {
    try {
      return await this.database.withTenant(
        tenantId,
        async (tx) => {
          const probe = await tx.query(
            `SELECT c.id, (SELECT COUNT(*)::int FROM "AdAccount" a ` +
              `WHERE a.tenant_id = $1 AND a."connectionId" = c.id) ` +
              `AS "adAccountCount" FROM "MarketingConnection" c ` +
              `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
            [tenantId, id],
          );
          if (!probe[0]) return { outcome: 'missing' as const };
          if ((probe[0].adAccountCount as number) > 0)
            return { outcome: 'has-activity' as const };
          const deleted = await tx.query(
            `DELETE FROM "MarketingConnection" c ` +
              `WHERE c.tenant_id = $1 AND c.id = $2 AND NOT EXISTS (` +
              `SELECT 1 FROM "AdAccount" a WHERE a.tenant_id = $1 ` +
              `AND a."connectionId" = c.id) RETURNING c.id`,
            [tenantId, id],
          );
          if (!deleted[0]) return { outcome: 'has-activity' as const };
          await auditInTx(tx, tenantId, 'connection.delete', id, actorId);
          return { outcome: 'deleted' as const };
        },
        WRITE_OPTIONS,
      );
    } catch (err) {
      rethrowPgAsPrisma(err);
    }
  }
}
