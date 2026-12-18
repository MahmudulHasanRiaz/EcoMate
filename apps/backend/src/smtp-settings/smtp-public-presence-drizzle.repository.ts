import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet65-C secret presence —
 * 'smtp-settings.public-presence' (flag OFF,
 * fail-to-Prisma): SmtpSettingsService.getSettings, the
 * tenant-admin SMTP page read. Today it calls resolve(),
 * which loads the full SmtpConfig row — passwordEncrypted
 * ciphertext included — and decrypts it, only for
 * toPublic() to strip the password and report the
 * hasPassword boolean. The response is presence-only;
 * the read behind it is not.
 *
 * SECRET RULE (stricter than Prisma): the ciphertext is
 * never selected. One read-only query returns exactly
 * the public projection (mode/enabled/host/port/
 * username/encryption/fromEmail/fromName) plus a
 * hasPassword boolean computed in SQL mirroring
 * `!!row.passwordEncrypted` (non-null, non-empty;
 * whitespace counts present, exactly as JS truthiness).
 * Nothing logs; no error names a value. Golden sentinel
 * asserts the seeded ciphertext appears in no
 * presence-path result or log; unit spec asserts the
 * SQL shape.
 *
 * Scope is exactly the getSettings public read, and
 * only its steady state: the service uses the probe
 * only when a row exists AND hasPassword is true —
 * precisely the case where resolve() has no side
 * effect (no create-from-legacy/default, no lazy
 * legacy-password migration) and its public view is
 * this projection. Missing row or absent/empty
 * password falls through to the unchanged resolve()
 * leg (Prisma, or 'smtp-settings.secret' Drizzle when
 * that flag is on — this key does not override it
 * there), so provisioning/migration semantics are
 * byte-identical. resolve() itself, updateSettings,
 * testEmail, sendViaRelay and every decrypt leg stay
 * as they are; no reveal path exists and none widens.
 *
 * Parity / pinned divergences (flag-ON only): (1) an
 * undecryptable stored password no longer emits
 * resolve()'s decrypt-failure error log on this read
 * (public view identical: hasPassword true either
 * way); the log still fires on every resolve() leg.
 * (2) Two-read rotation: a concurrent password clear
 * between probe and balance fetch reads hasPassword
 * true for this response — same class as today's
 * resolve-then-balance ordering. (3) Context rule
 * mirrors smtp-settings.secret: ALS tenant must equal
 * the explicit tenantId; context-less/mismatched stays
 * Prisma. Enabled-but-unwired throws.
 *
 * SQL-first: parameterized pure SQL, explicit
 * tenant_id = $1 (defence in depth over withTenant
 * RLS; Prisma relies on RLS alone), one short
 * read-only tx. Registry entry packet65 +
 * DRIZZLE_CLOSURE_SMTP_SETTINGS_PUBLIC_PRESENCE
 * (+_TENANTS) companions OFF on all four surfaces.
 * Default OFF.
 */

export const SMTP_SETTINGS_PUBLIC_PRESENCE_CLOSURE =
  'smtp-settings.public-presence';

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export interface SmtpPublicPresenceRow {
  mode: 'BYO' | 'SAAS';
  enabled: boolean;
  host: string | null;
  port: number | null;
  username: string | null;
  hasPassword: boolean;
  encryption: 'NONE' | 'STARTTLS' | 'SSL';
  fromEmail: string | null;
  fromName: string | null;
}

type Row = Record<string, unknown>;

export function selectSmtpPublicPresence(
  repository: SmtpPublicPresenceDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
  explicitTenantId: string,
): {
  repository: SmtpPublicPresenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less/mismatched legs stay Prisma (packet32-E rule).
  if (!tenantId || tenantId !== explicitTenantId) return null;
  if (
    !flags.isClosureEnabled(SMTP_SETTINGS_PUBLIC_PRESENCE_CLOSURE, tenantId)
  )
    return null;
  if (!repository) {
    throw new Error(
      'Closure "smtp-settings.public-presence" is ' +
        'enabled but DatabaseService is not wired into ' +
        'SmtpSettingsModule; refusing to silently fall ' +
        'back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class SmtpPublicPresenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Public SMTP settings projection, password-presence only. */
  async findPublicPresence(
    tenantId: string,
  ): Promise<SmtpPublicPresenceRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `SELECT mode, enabled, host, port, username, ` +
            `("passwordEncrypted" IS NOT NULL ` +
            `AND "passwordEncrypted" <> '') AS "hasPassword", ` +
            `encryption, "fromEmail", "fromName" ` +
            `FROM "SmtpConfig" WHERE tenant_id = $1`,
          [tenantId],
        )) as Row[];
        const r = rows[0];
        if (!r) return null;
        return {
          mode: r.mode as 'BYO' | 'SAAS',
          enabled: r.enabled === true,
          host: (r.host as string | null) ?? null,
          port: (r.port as number | null) ?? null,
          username: (r.username as string | null) ?? null,
          hasPassword: r.hasPassword === true,
          encryption: r.encryption as 'NONE' | 'STARTTLS' | 'SSL',
          fromEmail: (r.fromEmail as string | null) ?? null,
          fromName: (r.fromName as string | null) ?? null,
        };
      },
      READ_OPTIONS,
    );
  }
}
