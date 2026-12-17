import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet32-E — smtp-settings secret residue (proposed key
 * 'smtp-settings.secret', flag OFF; registry + env companions
 * coordinator-owned, NOT edited here — ClosureKey cast goes away
 * at integration, packet31-E pattern).
 *
 * Converted legs (all 8 delegate sites in the module):
 * resolve findUnique, legacy create, default create, legacy
 * smtp_pass read, passwordEncrypted update + legacy-key delete,
 * legacy-keys read, settings upsert.
 *
 * SECRET STRICT: passwordEncrypted is ciphertext only
 * (EncryptionService in the service; plaintext never reaches
 * SQL). The one plaintext leg is the legacy smtp_pass SystemSetting
 * value read for encryption — identical to Prisma today, returned
 * to the service only, never logged here. The migration write is
 * ONE tx (conditional update + legacy delete), strictly more
 * atomic than today's two autocommits: a crash can no longer leave
 * plaintext beside ciphertext. Concurrent first-resolve create is
 * INSERT .. ON CONFLICT (tenant_id) DO NOTHING + select, so both
 * racers get the one row instead of one P2002 (pinned hardening).
 * External SMTP verify/send and the platform relay stay OUTSIDE
 * any tx, exactly as today (service order unchanged).
 *
 * Context rule: the service takes an explicit tenantId; the SQL
 * path engages only when the ALS tenant context equals it.
 * Context-less or mismatched callers stay Prisma (pinned class),
 * preserving today's RLS scoping. Enabled-but-unwired throws.
 *
 * SQL-first: parameterized pure SQL on tx.query, explicit
 * tenant_id predicate + RLS, one shared pool. RETURNING is
 * narrower than Prisma's full row (no id/updatedAt — consumers
 * read neither). updatedAt written (now() AT TIME ZONE 'UTC'),
 * ids app-generated (Prisma uuid() is client-side).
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
  `tenant_id AS "tenantId", mode, enabled, host, port, username, ` +
  `"passwordEncrypted", encryption, "fromEmail", "fromName"`;

const KEY = 'smtp-settings.secret' as ClosureKey;

export interface SmtpConfigRow {
  tenantId: string;
  mode: 'BYO' | 'SAAS';
  enabled: boolean;
  host: string | null;
  port: number | null;
  username: string | null;
  passwordEncrypted: string | null;
  encryption: 'NONE' | 'STARTTLS' | 'SSL';
  fromEmail: string | null;
  fromName: string | null;
}

export function smtpSettingsSecret(
  flags: ClosureFlagsService | undefined,
  repository: SmtpSettingsDrizzleRepository | undefined,
  explicitTenantId: string,
): { repository: SmtpSettingsDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId || tenantId !== explicitTenantId) return null;
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "smtp-settings.secret" is enabled but DatabaseService ' +
        'is not wired into SmtpSettingsModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

type Tx = Pick<TenantTx, 'query'>;

export class SmtpSettingsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private read<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, READ_OPTIONS);
  }

  private write<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, WRITE_OPTIONS);
  }

  private async selectTx(tx: Tx, tenantId: string): Promise<SmtpConfigRow | null> {
    const rows = await tx.query(
      `SELECT ${COLS} FROM "SmtpConfig" WHERE tenant_id = $1`,
      [tenantId],
    );
    return (rows[0] as unknown as SmtpConfigRow | undefined) ?? null;
  }

  async findConfig(tenantId: string): Promise<SmtpConfigRow | null> {
    return this.read(tenantId, (tx) => this.selectTx(tx, tenantId));
  }

  async legacyKeys(
    tenantId: string,
    keys: readonly string[],
  ): Promise<Record<string, string>> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT key, value FROM "SystemSetting" ` +
          `WHERE tenant_id = $1 AND key = ANY($2::text[])`,
        [tenantId, [...keys]],
      );
      return Object.fromEntries(
        (rows as { key: string; value: string }[]).map((r) => [r.key, r.value]),
      );
    });
  }

  /** Legacy plaintext smtp_pass for service-side encryption only. */
  async legacyPassword(tenantId: string): Promise<string | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT value FROM "SystemSetting" ` +
          `WHERE tenant_id = $1 AND key = 'smtp_pass'`,
        [tenantId],
      );
      return (rows[0] as { value: string } | undefined)?.value ?? null;
    });
  }

  /** Create-if-absent (legacy or default shape), race-safe. */
  async createConfig(
    tenantId: string,
    data: Partial<Omit<SmtpConfigRow, 'tenantId' | 'passwordEncrypted'>>,
  ): Promise<SmtpConfigRow> {
    return this.write(tenantId, async (tx) => {
      await tx.query(
        `INSERT INTO "SmtpConfig" (tenant_id, id, mode, enabled, host, ` +
          `port, username, encryption, "fromEmail", "fromName", "updatedAt") ` +
          `VALUES ($1, $2, COALESCE($3::"SmtpMode", 'SAAS'), ` +
          `COALESCE($4, true), $5, $6, $7, ` +
          `COALESCE($8::"SmtpEncryption", 'STARTTLS'), $9, $10, ${NOW_UTC}) ` +
          `ON CONFLICT (tenant_id) DO NOTHING`,
        [
          tenantId,
          randomUUID(),
          data.mode ?? null,
          data.enabled ?? null,
          data.host ?? null,
          data.port ?? null,
          data.username ?? null,
          data.encryption ?? null,
          data.fromEmail ?? null,
          data.fromName ?? null,
        ],
      );
      const row = await this.selectTx(tx, tenantId);
      if (!row) throw new Error('SmtpConfig create returned no row');
      return row;
    });
  }

  /**
   * One-tx legacy migration: conditional ciphertext write (only
   * while still unset) + plaintext key delete. Returns the row.
   */
  async applyLegacyPasswordMigration(
    tenantId: string,
    passwordEncrypted: string,
  ): Promise<SmtpConfigRow> {
    return this.write(tenantId, async (tx) => {
      await tx.query(
        `UPDATE "SmtpConfig" SET "passwordEncrypted" = $2, ` +
          `"updatedAt" = ${NOW_UTC} ` +
          `WHERE tenant_id = $1 AND "passwordEncrypted" IS NULL`,
        [tenantId, passwordEncrypted],
      );
      await tx.query(
        `DELETE FROM "SystemSetting" WHERE tenant_id = $1 AND key = 'smtp_pass'`,
        [tenantId],
      );
      const row = await this.selectTx(tx, tenantId);
      if (!row) throw new Error('SmtpConfig migration returned no row');
      return row;
    });
  }

  /** Settings upsert; passwordEncrypted undefined = keep existing. */
  async upsertConfig(
    tenantId: string,
    next: Omit<SmtpConfigRow, 'tenantId' | 'passwordEncrypted'>,
    passwordEncrypted: string | null | undefined,
  ): Promise<SmtpConfigRow> {
    return this.write(tenantId, async (tx) => {
      const rows = await tx.query(
        `INSERT INTO "SmtpConfig" (tenant_id, id, mode, enabled, host, ` +
          `port, username, "passwordEncrypted", encryption, "fromEmail", ` +
          `"fromName", "updatedAt") ` +
          `VALUES ($1, $2, $3::"SmtpMode", $4, $5, $6, $7, $8, ` +
          `$9::"SmtpEncryption", $10, $11, ${NOW_UTC}) ` +
          `ON CONFLICT (tenant_id) DO UPDATE SET mode = EXCLUDED.mode, ` +
          `enabled = EXCLUDED.enabled, host = EXCLUDED.host, ` +
          `port = EXCLUDED.port, username = EXCLUDED.username, ` +
          `"passwordEncrypted" = CASE WHEN $12 ` +
          `THEN EXCLUDED."passwordEncrypted" ` +
          `ELSE "SmtpConfig"."passwordEncrypted" END, ` +
          `encryption = EXCLUDED.encryption, ` +
          `"fromEmail" = EXCLUDED."fromEmail", ` +
          `"fromName" = EXCLUDED."fromName", "updatedAt" = ${NOW_UTC} ` +
          `RETURNING ${COLS}`,
        [
          tenantId,
          randomUUID(),
          next.mode,
          next.enabled,
          next.host,
          next.port,
          next.username,
          passwordEncrypted ?? null,
          next.encryption,
          next.fromEmail,
          next.fromName,
          passwordEncrypted !== undefined,
        ],
      );
      return rows[0] as unknown as SmtpConfigRow;
    });
  }
}
