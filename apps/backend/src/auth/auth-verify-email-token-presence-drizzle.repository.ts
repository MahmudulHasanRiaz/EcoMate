import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet59-C secret residue —
 * 'auth.verify-email-token-presence' (flag OFF,
 * fail-to-Prisma): the verifyEmail() token-match probe
 * behind AuthService.verifyEmail. Today the Prisma probe
 * is findFirst({ where: { token: hashed, type:
 * 'EMAIL_VERIFICATION', usedAt: null, expiresAt:
 * { gt: now } } }) with no select, so the full
 * VerificationToken row — the stored token hash
 * included — loads into the process only to answer
 * "is there a live verification token for this hash,
 * and whose email / row id is it?" (missing -> the
 * existing BadRequestException; matched -> the Prisma
 * profile update, central mirror and token-consume
 * legs). No caller consumes the stored hash value:
 * the hash the caller computed is only a predicate.
 *
 * SECRET RULE (stricter than Prisma): the stored token
 * hash is never selected. It appears only as the $2
 * predicate parameter and inside the hasToken presence
 * boolean computed in SQL (IS NOT NULL AND <> '');
 * the projection is exactly id + email + the boolean,
 * kept internal (API responses unchanged). Nothing
 * logs; no error names a value. Golden sentinel
 * asserts the seeded hash appears in no probe result
 * or log; unit spec asserts the SQL shape.
 *
 * Scope is exactly that probe: sendVerificationEmail
 * (token generation + create), the profile
 * emailVerified update, the central mirror and the
 * usedAt consume update stay Prisma, exactly as
 * separate as the Prisma statements were (the probe
 * was never in a tx with them; a token consumed or
 * expiring between probe and consume races
 * identically on both paths). PINNED remainder:
 * sendVerificationEmail, changePassword existence
 * probe (no secret column on UserProfile), and every
 * central-auth leg stay as they are; no reveal path
 * is widened.
 *
 * Parity: live unused unexpired token -> same id +
 * email into the unchanged Prisma legs; missing /
 * used / expired / other-tenant token -> same
 * BadRequestException, profile/consume/central legs
 * never reached. Prisma's probe had no orderBy; the
 * hash predicate + type/used/expiry filters are
 * copied exactly, LIMIT 1. Context-less /
 * flags-unwired stays Prisma (selector null);
 * enabled-but-unwired throws (on the probe leg only).
 *
 * SQL-first: parameterized pure SQL, explicit
 * tenant_id = $1 (defence in depth over withTenant
 * RLS; Prisma relies on RLS + the hash predicate),
 * one short read-only tx. Registry entry packet59 +
 * DRIZZLE_CLOSURE_AUTH_VERIFY_EMAIL_TOKEN_PRESENCE
 * (+_TENANTS) companions OFF on all four surfaces.
 * Default OFF.
 */

export const AUTH_VERIFY_EMAIL_TOKEN_PRESENCE_CLOSURE =
  'auth.verify-email-token-presence';

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

/** Presence boolean in SQL; the hash is never a column. */
const EXISTENCE_COLUMNS = [
  'v.id',
  'v.email',
  `(v.token IS NOT NULL AND v.token <> '') AS "hasToken"`,
].join(', ');

export interface VerificationTokenExistenceRow {
  id: string;
  email: string;
  hasToken: boolean;
}

type Row = Record<string, unknown>;

export function selectAuthVerifyEmailTokenPresence(
  repository: AuthVerifyEmailTokenPresenceDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: AuthVerifyEmailTokenPresenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs stay Prisma (no tenant to scope withTenant to).
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled(AUTH_VERIFY_EMAIL_TOKEN_PRESENCE_CLOSURE, tenantId)
  )
    return null;
  if (!repository) {
    throw new Error(
      'Closure "auth.verify-email-token-presence" is enabled but ' +
        'DatabaseService is not wired into AuthModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class AuthVerifyEmailTokenPresenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** verifyEmail() probe, presence-only; null = no live token. */
  async findLiveVerificationToken(
    tenantId: string,
    hashedToken: string,
    now: Date,
  ): Promise<VerificationTokenExistenceRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `SELECT ${EXISTENCE_COLUMNS} FROM "VerificationToken" v ` +
            `WHERE v.tenant_id = $1 AND v.token = $2 ` +
            `AND v.type = 'EMAIL_VERIFICATION' ` +
            `AND v."usedAt" IS NULL AND v."expiresAt" > $3 LIMIT 1`,
          [tenantId, hashedToken, now],
        )) as Row[];
        if (rows.length === 0) return null;
        const row = rows[0];
        return {
          id: row.id as string,
          email: row.email as string,
          hasToken: row.hasToken === true,
        };
      },
      READ_OPTIONS,
    );
  }
}
