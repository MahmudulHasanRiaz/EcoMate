import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet47-C secret residue — 'storage.config-presence'
 * (flag OFF, fail-to-Prisma): GET /system-settings/storage
 * (SystemSettingsController.getStorageConfig), pinned on
 * Prisma in packet44-C's header. Today it calls
 * StorageService.getConfig(), which loads the live
 * storage_r2_secret_key value into the process, then masks
 * it out of the HTTP response (r2SecretKey: undefined +
 * r2SecretKeySet boolean). The response is presence-only;
 * the read behind it is not.
 *
 * SECRET RULE (stricter than Prisma): the secret value is
 * never selected. One aggregate statement returns the
 * non-secret config fields exactly as getConfig() maps
 * them (provider/endpoint/access-key/bucket/public-url —
 * r2AccessKey is in today's response and stays, pinned)
 * plus r2SecretKeySet computed in SQL
 * (value <> '' mirrors Boolean(value); value is NOT NULL).
 * Nothing logs; no error names a value. Golden sentinel
 * asserts the seeded secret appears in no result or log;
 * unit spec asserts the SQL shape.
 *
 * PINNED on Prisma (secret-returning by design, separate
 * Boss-gated design): StorageService.getConfig() itself
 * and every internal S3-client leg that needs the real
 * secret for the provider call ('storage.external-config'
 * already dual-paths that read), the storage_* write legs
 * (generic set() secret-write, packet44-C), testSmtp and
 * the getStorefrontConfig dump.
 *
 * Parity: absent key -> undefined (max() over no row is
 * NULL, mapped back), present empty string stays '' for
 * non-secret fields and secretSet=false, exactly
 * map.get()/Boolean() today. Provider entitlement +
 * incomplete-S3 throw stay in StorageService, shared
 * logic mirrored on presence inputs. Context-less /
 * flags-unwired stays Prisma (selector null); enabled-
 * but-unwired throws.
 *
 * SQL-first: parameterized pure SQL, explicit
 * tenant_id = $1 (defence in depth over withTenant RLS;
 * Prisma relies on RLS alone), read-only tx. Registry
 * entry + DRIZZLE_CLOSURE_STORAGE_CONFIG_PRESENCE
 * (+_TENANTS) companions are coordinator-owned at
 * integration; the ClosureKey cast goes away then.
 * Default OFF.
 */

export const STORAGE_CONFIG_PRESENCE_CLOSURE =
  'storage.config-presence';

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

/** Fixed allowlist — the only keys ever read; never caller input. */
export const STORAGE_CONFIG_PRESENCE_KEYS = [
  'storage_provider',
  'storage_r2_endpoint',
  'storage_r2_access_key',
  'storage_r2_secret_key',
  'storage_r2_bucket',
  'storage_r2_public_url',
] as const;

export interface StorageConfigPresenceRow {
  providerRaw: string | undefined;
  r2Endpoint: string | undefined;
  r2AccessKey: string | undefined;
  r2Bucket: string | undefined;
  r2PublicUrl: string | undefined;
  r2SecretKeySet: boolean;
}

type Row = Record<string, unknown>;
const undef = (v: unknown): string | undefined =>
  v === null || v === undefined ? undefined : (v as string);

export function selectStorageConfigPresence(
  flags: ClosureFlagsService | undefined,
  repository: StorageConfigPresenceDrizzleRepository | undefined,
): {
  repository: StorageConfigPresenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs stay Prisma (no tenant to scope withTenant to).
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(STORAGE_CONFIG_PRESENCE_CLOSURE, tenantId))
    return null;
  if (!repository) {
    throw new Error(
      'Closure "storage.config-presence" is enabled but ' +
        'DatabaseService is not wired into the StorageService ' +
        'module; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class StorageConfigPresenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Presence-only config read: secret value never selected. */
  async configPresence(
    tenantId: string,
  ): Promise<StorageConfigPresenceRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `SELECT ` +
            `max(value) FILTER (WHERE key = 'storage_provider') ` +
            `AS "providerRaw", ` +
            `max(value) FILTER (WHERE key = 'storage_r2_endpoint') ` +
            `AS "r2Endpoint", ` +
            `max(value) FILTER (WHERE key = 'storage_r2_access_key') ` +
            `AS "r2AccessKey", ` +
            `max(value) FILTER (WHERE key = 'storage_r2_bucket') ` +
            `AS "r2Bucket", ` +
            `max(value) FILTER (WHERE key = 'storage_r2_public_url') ` +
            `AS "r2PublicUrl", ` +
            `COALESCE(bool_or(key = 'storage_r2_secret_key' ` +
            `AND value <> ''), false) AS "r2SecretKeySet" ` +
            `FROM "SystemSetting" ` +
            `WHERE tenant_id = $1 AND key = ANY($2::text[])`,
          [tenantId, [...STORAGE_CONFIG_PRESENCE_KEYS]],
        )) as Row[];
        const r = rows[0] ?? {};
        return {
          providerRaw: undef(r.providerRaw),
          r2Endpoint: undef(r.r2Endpoint),
          r2AccessKey: undef(r.r2AccessKey),
          r2Bucket: undef(r.r2Bucket),
          r2PublicUrl: undef(r.r2PublicUrl),
          r2SecretKeySet: r.r2SecretKeySet === true,
        };
      },
      READ_OPTIONS,
    );
  }
}
