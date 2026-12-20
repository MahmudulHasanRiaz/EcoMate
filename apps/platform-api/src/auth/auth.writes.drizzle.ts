import {
  BadRequestException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type {
  PlatformClosureKey,
  PlatformPurpose,
  PlatformTx,
} from '../database';

/**
 * Coordinator integration (P5-D, registered): closure
 * 'auth.writes' + PLATFORM_DRIZZLE_CLOSURE_AUTH_WRITES OFF, purpose
 * 'auth.write' (SUPERADMIN/BILLING/SUPPORT/READONLY — own-profile
 * writes for every role; operationClass 'write'). Casts are kept
 * so this file compiles against any registry snapshot.
 */
export const AUTH_WRITES = 'auth.writes' as PlatformClosureKey;
export const AUTH_WRITE_PURPOSE = 'auth.write' as PlatformPurpose;

/**
 * Drizzle/SQL-first write path for platform auth (auth.writes
 * closure, P5-D; blog.writes pattern). Pure functions on a
 * PlatformTx minted via withPlatform under purpose 'auth.write',
 * operationClass 'write'. Parameterized pure SQL only.
 *
 * SAFE subset only: updateMe's avatar write and (P10-C)
 * markBackupCodesPresented's exactly-once audit marker — the two
 * non-secret auth mutations. PINNED on Prisma — password/MFA/
 * session/lockout are never converted and their columns are never
 * selected here: login/completeMfaLogin (passwordHash compare,
 * failedLoginCount/lockedUntil, lastLoginAt), issueTokens/
 * refresh/logout/logoutCentral (refresh-token create/rotate/
 * revoke, tokenHash), changePassword(+Central), every secret
 * MfaService write (mfaSecret/mfaPendingSecret/mfaRecoveryCodes,
 * session revoke). Guards' identity reads also stay Prisma
 * (pre-context session validation; secret-purpose design, P10-C
 * report). Self-reads live in auth.reads.drizzle.ts.
 *
 * avatarKey note: the key is a capability token for the public
 * avatar serve endpoint. It is selected only from MediaAsset (to
 * store it) and returned only to the authenticated owner in the
 * /me shape — exactly the Prisma path. The pre-read selects
 * presence (`IS NOT NULL`) only, and the audit descriptor carries
 * presence booleans, never the key value.
 *
 * Audit: AuthService passes the descriptor to withPlatform (D1
 * in-tx fail-closed); the Prisma path keeps post-commit
 * audit.record(), never both. The no-op branch (avatarAssetId
 * omitted) stays on the Prisma me() read — no write, no audit.
 *
 * Parity: same exception order/messages as AuthService.updateMe
 * (user 401 → asset 404 → mime 400); updatedAt wall-time bind
 * bumps like Prisma @updatedAt; the /me view comes from the
 * UPDATE ... RETURNING row (atomic; Prisma re-read after update).
 */

function wallTime(value: Date): string {
  return value.toISOString().replace(/Z$/, '');
}

function toDateOrNull(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(
    text,
  );
  return new Date(naive ? `${text.replace(' ', 'T')}Z` : text);
}

export interface UpdateAvatarResult {
  me: {
    id: string;
    email: string;
    name: string;
    role: string;
    status: string;
    avatarKey: string | null;
    lastLoginAt: Date | null;
    mfaEnabled: boolean;
    mfaRequired: boolean;
  };
  beforeAvatarSet: boolean;
  afterAvatarSet: boolean;
}

export async function updatePlatformUserAvatar(
  tx: PlatformTx,
  input: { userId: string; avatarAssetId: string | null },
): Promise<UpdateAvatarResult> {
  const current = await tx.query(
    'SELECT ("avatarKey" IS NOT NULL) AS "avatarSet" ' +
      'FROM "PlatformUser" WHERE id = $1 FOR UPDATE',
    [input.userId],
  );
  if (current.length === 0) {
    throw new UnauthorizedException('Platform account not found');
  }
  const beforeAvatarSet = current[0].avatarSet === true;

  let avatarKey: string | null = null;
  if (input.avatarAssetId !== null) {
    const assets = await tx.query(
      'SELECT "objectKey", "mimeType" FROM "MediaAsset" WHERE id = $1',
      [input.avatarAssetId],
    );
    if (assets.length === 0) {
      throw new NotFoundException('Media asset not found');
    }
    const mimeType = assets[0].mimeType as string;
    if (!mimeType.toLowerCase().startsWith('image/')) {
      throw new BadRequestException('Avatar must be an image');
    }
    avatarKey = assets[0].objectKey as string;
  }

  const updated = await tx.query(
    'UPDATE "PlatformUser" SET "avatarKey" = $2, "updatedAt" = $3 ' +
      'WHERE id = $1 RETURNING id, email, name, role::text AS role, ' +
      'status::text AS status, "avatarKey", ' +
      '("lastLoginAt" AT TIME ZONE \'UTC\') AS "lastLoginAt", ' +
      '("mfaEnabledAt" IS NOT NULL) AS "mfaEnabled"',
    [input.userId, avatarKey, wallTime(new Date())],
  );
  const row = updated[0];
  const role = row.role as string;
  return {
    me: {
      id: row.id as string,
      email: row.email as string,
      name: row.name as string,
      role,
      status: row.status as string,
      avatarKey: row.avatarKey as string | null,
      lastLoginAt: toDateOrNull(row.lastLoginAt),
      mfaEnabled: row.mfaEnabled === true,
      mfaRequired: role === 'SUPERADMIN',
    },
    beforeAvatarSet,
    afterAvatarSet: avatarKey !== null,
  };
}

/**
 * Sentinel: the backup-codes marker already exists. Thrown inside
 * the withPlatform tx so it rolls back with NO second audit row
 * (gated-audit pattern, P9-D deposit sweep); MfaService catches it
 * outside and returns the original presentation timestamp.
 */
export class BackupCodesAlreadyPresentedError extends Error {
  constructor(readonly presentedAt: string | null) {
    super('Backup codes already presented');
    this.name = 'BackupCodesAlreadyPresentedError';
  }
}

/**
 * Mark fresh BA backup codes presented (P10-C). The marker IS the
 * D1 audit row the caller passes as descriptor (action
 * 'auth.mfa.backup-codes.presented', after { presentedAt }) —
 * this function only proves absence atomically: a tx-scoped
 * advisory lock keyed by operator+action serialises concurrent
 * marks (Prisma's check-then-insert could duplicate the marker),
 * then the existence re-check runs under that lock. Exactly one
 * marker row can ever commit per operator. No secret material is
 * read or written.
 */
export async function markBackupCodesPresentedRow(
  tx: PlatformTx,
  input: { userId: string; action: string; presentedAt: string },
): Promise<{ presented: true; presentedAt: string }> {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `${input.action}:${input.userId}`,
  ]);
  const rows = await tx.query(
    'SELECT ("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
      '("after"->>\'presentedAt\') AS "presentedAt" ' +
      'FROM "AuditLog" WHERE "actorId" = $1 AND action = $2 ' +
      'ORDER BY "createdAt" ASC, id ASC LIMIT 1',
    [input.userId, input.action],
  );
  if (rows.length > 0) {
    // Original timestamp = the presentedAt stored in the marker's
    // after payload (what the first call returned); the audit
    // row's DB-default createdAt is a few ms later, so returning
    // it made a re-fire disagree with the first call. Fall back
    // to createdAt only for a marker without a parseable payload.
    const stored =
      typeof rows[0].presentedAt === 'string'
        ? toDateOrNull(rows[0].presentedAt)
        : null;
    const at =
      stored && !Number.isNaN(stored.getTime())
        ? stored
        : toDateOrNull(rows[0].createdAt);
    throw new BackupCodesAlreadyPresentedError(
      at && !Number.isNaN(at.getTime()) ? at.toISOString() : null,
    );
  }
  return { presented: true, presentedAt: input.presentedAt };
}
