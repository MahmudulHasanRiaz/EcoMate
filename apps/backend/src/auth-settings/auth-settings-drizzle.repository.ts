import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet32-E — auth-settings secret residue (proposed key
 * 'auth-settings.secret', flag OFF; registry + env companions
 * coordinator-owned, NOT edited here — ClosureKey cast goes away
 * at integration, packet31-E pattern).
 *
 * Converted legs (both delegate sites in the module): findAll
 * list + provider upsert. clientId/clientSecret are AES-256-GCM
 * ciphertext at rest; encryption/decryption stay in the service,
 * plaintext never reaches SQL. Row shape is Prisma parity (the
 * service decrypts for its existing caller surface — unchanged).
 *
 * Context rule: engage only with an ALS tenant context (today's
 * RLS scoping for the unfiltered findMany); context-less callers
 * stay Prisma, pinned. Enabled-but-unwired throws.
 * Ordering: Prisma findMany order was unspecified; SQL pins
 * providerName, id (documented divergence, deterministic).
 * Create parity: clientId/clientSecret are required columns with
 * no DB default — omitting them on create fails NOT NULL here
 * exactly as Prisma validation fails today; isEnabled defaults
 * false. Dates read AT TIME ZONE 'UTC', written
 * (now() AT TIME ZONE 'UTC'); ids app-generated.
 *
 * SQL-first: parameterized pure SQL on tx.query, explicit
 * tenant_id predicate + RLS, one shared pool.
 * Golden: src/smtp-settings/__tests__/
 * packet32e-secret-external.golden.spec.ts.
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
const COLS =
  `tenant_id AS "tenantId", id, "providerName", "isEnabled", ` +
  `"clientId", "clientSecret", ` +
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;
const KEY = 'auth-settings.secret' as ClosureKey;

type Tx = Pick<TenantTx, 'query'>;

export interface AuthSettingsRow {
  tenantId: string;
  id: string;
  providerName: string;
  isEnabled: boolean;
  clientId: string;
  clientSecret: string;
  createdAt: Date;
  updatedAt: Date;
}

export function authSettingsSecret(
  flags: ClosureFlagsService | undefined,
  repository: AuthSettingsDrizzleRepository | undefined,
): { repository: AuthSettingsDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "auth-settings.secret" is enabled but DatabaseService ' +
        'is not wired into AuthSettingsModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class AuthSettingsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async listSettings(tenantId: string): Promise<AuthSettingsRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx: Tx) => {
        const rows = await tx.query(
          `SELECT ${COLS} FROM "auth_settings" WHERE tenant_id = $1 ` +
            `ORDER BY "providerName" ASC, id ASC`,
          [tenantId],
        );
        return rows as unknown as AuthSettingsRow[];
      },
      READ_OPTIONS,
    );
  }

  /**
   * Packet66-G shadow probe (OFF): presence list only
   * — provider/isEnabled + credential presence
   * booleans computed in SQL; clientId/clientSecret
   * ciphertext never selected. Decrypt/upsert legs
   * are never dual-executed.
   */
  async listPresence(tenantId: string): Promise<
    Array<{
      providerName: string;
      isEnabled: boolean;
      hasClientId: boolean;
      hasClientSecret: boolean;
    }>
  > {
    return this.database.withTenant(
      tenantId,
      async (tx: Tx) => {
        const rows = await tx.query(
          `SELECT "providerName", "isEnabled", ` +
            `("clientId" IS NOT NULL AND "clientId" <> '') ` +
            `AS "hasClientId", ` +
            `("clientSecret" IS NOT NULL AND "clientSecret" <> '') ` +
            `AS "hasClientSecret" ` +
            `FROM "auth_settings" WHERE tenant_id = $1 ` +
            `ORDER BY "providerName" ASC, id ASC`,
          [tenantId],
        );
        return rows as never;
      },
      READ_OPTIONS,
    );
  }

  async upsertSetting(
    tenantId: string,
    providerName: string,
    updateData: {
      isEnabled?: boolean;
      clientId?: string;
      clientSecret?: string;
    },
  ): Promise<AuthSettingsRow> {
    return this.database.withTenant(
      tenantId,
      async (tx: Tx) => {
        // Update-first in one tx: a partial update of an existing
        // row must not trip NOT NULL on a proposed insert row.
        const updated = await tx.query(
          `UPDATE "auth_settings" SET ` +
            `"isEnabled" = CASE WHEN $3 THEN $4 ` +
            `ELSE "isEnabled" END, ` +
            `"clientId" = CASE WHEN $5 THEN $6 ELSE "clientId" END, ` +
            `"clientSecret" = CASE WHEN $7 THEN $8 ` +
            `ELSE "clientSecret" END, "updatedAt" = ${NOW_UTC} ` +
            `WHERE tenant_id = $1 AND "providerName" = $2 ` +
            `RETURNING ${COLS}`,
          [
            tenantId,
            providerName,
            updateData.isEnabled !== undefined,
            updateData.isEnabled ?? null,
            updateData.clientId !== undefined,
            updateData.clientId ?? null,
            updateData.clientSecret !== undefined,
            updateData.clientSecret ?? null,
          ],
        );
        if (updated.length > 0) {
          return updated[0] as unknown as AuthSettingsRow;
        }
        const inserted = await tx.query(
          `INSERT INTO "auth_settings" (tenant_id, id, "providerName", ` +
            `"isEnabled", "clientId", "clientSecret", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, COALESCE($4, false), $5, $6, ` +
            `${NOW_UTC}, ${NOW_UTC}) RETURNING ${COLS}`,
          [
            tenantId,
            randomUUID(),
            providerName,
            updateData.isEnabled ?? null,
            updateData.clientId ?? null,
            updateData.clientSecret ?? null,
          ],
        );
        return inserted[0] as unknown as AuthSettingsRow;
      },
      WRITE_OPTIONS,
    );
  }
}
