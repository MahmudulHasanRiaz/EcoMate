import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Drizzle credential/secret path for stores (packet31-D, dual-path
 * flag OFF). Proposed closure 'stores.credentials' — registry entry
 * + env/compose/portainer companions are coordinator-owned (not
 * touched here; the ClosureKey cast goes away at integration).
 * Until registered, production warns + fails to Prisma and
 * dev/test throw on the unknown key. Flags-unwired short-circuits
 * first in the selector below.
 *
 * SECRET STRICT (the whole point of this closure):
 * - `credentialsEnc` (AES-256-GCM ciphertext, EncryptionService)
 *   is the ONLY secret column touched, and only where Prisma
 *   parity requires it: latest-row load for server-side decrypt
 *   (loadSecrets) and append-only insert (storeCredentialRow).
 *   Plaintext never reaches SQL — encryption/decryption stay in
 *   StoresService, exactly as on the Prisma path.
 * - The insert RETURNING list is id/rotatedAt/keyFingerprint
 *   only — deliberately NARROWER than Prisma's full-row return
 *   (the sole consumer, rotateCredentials, reads exactly
 *   rotatedAt + keyFingerprint; nothing reads the echoed
 *   ciphertext). Pinned divergence, safer direction.
 * - The latest-load SELECTs credentialsEnc only; the count leg
 *   SELECTs count(*) only. No secret column is ever selected
 *   for a read surface, logged, or audited by this file.
 * - No tokenHash/lookup-by-secret exists in this surface
 *   (census: oauth state is HMAC-verified in memory, provider
 *   tokens live inside the encrypted blob); if one appears it
 *   must bind as a WHERE parameter only, never SELECT.
 *
 * Legs funnelled through the two core methods + count (14):
 * loadSecrets callers — persistRotatedShopifyTokens (Shopify
 * refresh-token rotation writer), preservedCredentials
 * (rotate/reconnect webhook-secret carry-forward),
 * writeWebhookSecret (ensure/rotate), testConnection,
 * storeWithSecrets (provider-facing; feeds oauth probe,
 * webhook ensure/verify, bridge config push, order/sync
 * callers), verifyInstallInTenant (Shopify install HMAC);
 * storeCredentialRow callers — connect (incl. OAuth
 * connectOrReconnect), rotateCredentials, reconnect (incl.
 * OAuth re-auth), writeWebhookSecret, persistRotatedShopify
 * Tokens; detail() credential count. OAuth/provider files
 * themselves hold no Prisma (census packet31-D): credentials
 * arrive via StoresService.connect/reconnect and tokens via
 * the provider credential-writer callback above.
 *
 * SQL-first (PLAN-v3 §1.5): parameterized pure SQL on the
 * withTenant tx (tx-local set_config GUC + explicit
 * tenant_id = $1 + FORCE RLS defence-in-depth), one shared
 * pool via DatabaseService, no sql.raw/db.query/new Pool.
 * TIMESTAMP(3) written `(now() AT TIME ZONE 'UTC')` and read
 * `AT TIME ZONE 'UTC'` (Prisma wall-time-as-UTC parity);
 * ids app-generated (Prisma uuid() is client-side).
 *
 * Ordering pin: Prisma loadSecrets is ORDER BY rotatedAt DESC
 * LIMIT 1 with unspecified ties. This path adds createdAt
 * DESC, id DESC tiebreakers so same-millisecond appends
 * resolve deterministically to the later insert — the only
 * behaviour difference, and only where Prisma was ambiguous.
 *
 * Error parity: 23503 (store deleted/other-tenant FK) -> coded
 * P2003, 23505 -> P2002, else raw — and error messages never
 * carry bind values, so ciphertext cannot leak via a throw.
 * Each method is one whole tx; no external call inside.
 * Failure contract: errors surface, no silent Prisma
 * fallback. Rollback is flipping 'stores.credentials' off.
 * Golden embedded-PG proof: golden31d (review dir, DEC-22)
 * incl. secret-absence sentinel.
 */

type Tx = Pick<TenantTx, 'query'>;

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

/**
 * Dual-path selection (storesDrizzleWrite pattern):
 * 'stores.credentials' is the only enable path; anything else
 * is Prisma. Enabled but no DatabaseService wired throws
 * (never silent fallback). Registry/env are coordinator-owned.
 */
export function storesDrizzleCredentials(
  flags: ClosureFlagsService | undefined,
  repository: StoresCredentialsDrizzleRepository | undefined,
): { repository: StoresCredentialsDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled('stores.credentials' as ClosureKey, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "stores.credentials" is enabled but DatabaseService ' +
        'is not wired into StoresModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** 23505 -> P2002, 23503 -> P2003 (Prisma shapes); else raw.
 *  Messages are fixed strings — never bind values. */
function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505') {
    throw codedError('P2002', 'Unique constraint failed (StoreCredential)', err);
  }
  if (code === '23503') {
    throw codedError('P2003', 'Foreign key constraint failed (StoreCredential)', err);
  }
  throw err;
}

export class StoresCredentialsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Latest credential ciphertext for server-side decrypt
   * (loadSecrets parity). Selects credentialsEnc ONLY.
   * Returns null when the store has no credential row.
   */
  async latestCredentialEnc(
    tenantId: string,
    storeId: string,
  ): Promise<string | null> {
    return this.database.withTenant(
      tenantId,
      async (tx: Tx) => {
        const rows = await tx.query<{ credentialsEnc: string }>(
          `SELECT c."credentialsEnc" AS "credentialsEnc"
             FROM "StoreCredential" AS c
            WHERE c.tenant_id = $1 AND c."storeId" = $2
            ORDER BY c."rotatedAt" DESC, c."createdAt" DESC, c.id DESC
            LIMIT 1`,
          [tenantId, storeId],
        );
        return rows[0]?.credentialsEnc ?? null;
      },
      READ_OPTIONS,
    );
  }

  /**
   * Append-only credential insert (storeCredentialRow parity).
   * Ciphertext binds as a parameter; RETURNING deliberately
   * excludes it (see header pin).
   */
  async insertCredential(
    tenantId: string,
    input: {
      storeId: string;
      credentialsEnc: string;
      keyFingerprint: string;
      rotatedById?: string;
    },
  ): Promise<{ id: string; rotatedAt: Date; keyFingerprint: string | null }> {
    return this.database.withTenant(
      tenantId,
      async (tx: Tx) => {
        try {
          const rows = await tx.query<{
            id: string;
            rotatedAt: Date | string;
            keyFingerprint: string | null;
          }>(
            `INSERT INTO "StoreCredential" AS c
               (tenant_id, id, "storeId", "credentialsEnc",
                "keyFingerprint", "rotatedAt", "rotatedById",
                "createdAt", "updatedAt")
             VALUES ($1, $2, $3, $4, $5, ${NOW_UTC}, $6, ${NOW_UTC}, ${NOW_UTC})
             RETURNING c.id AS id,
                       (c."rotatedAt" AT TIME ZONE 'UTC') AS "rotatedAt",
                       c."keyFingerprint" AS "keyFingerprint"`,
            [
              tenantId,
              randomUUID(),
              input.storeId,
              input.credentialsEnc,
              input.keyFingerprint,
              input.rotatedById ?? null,
            ],
          );
          const row = rows[0];
          return {
            id: row.id,
            rotatedAt:
              row.rotatedAt instanceof Date
                ? row.rotatedAt
                : new Date(row.rotatedAt),
            keyFingerprint: row.keyFingerprint ?? null,
          };
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** Credential-row count for detail() probe gating. No secret column. */
  async credentialCount(tenantId: string, storeId: string): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx: Tx) => {
        const rows = await tx.query<{ count: string }>(
          `SELECT count(*)::text AS count
             FROM "StoreCredential" AS c
            WHERE c.tenant_id = $1 AND c."storeId" = $2`,
          [tenantId, storeId],
        );
        return Number(rows[0]?.count ?? 0);
      },
      READ_OPTIONS,
    );
  }
}
