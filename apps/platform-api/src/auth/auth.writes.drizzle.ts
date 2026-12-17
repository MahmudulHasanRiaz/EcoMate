import {
  BadRequestException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first write path for platform auth (auth.writes
 * closure, P5-D; blog.writes pattern). Pure functions on a
 * PlatformTx minted via withPlatform under purpose 'auth.write',
 * operationClass 'write'. Parameterized pure SQL only.
 *
 * SAFE subset only: updateMe's avatar write (the one non-secret
 * auth mutation). PINNED on Prisma — password/MFA/session/lockout
 * are never converted and their columns are never selected here:
 * login/completeMfaLogin (passwordHash compare, failedLoginCount/
 * lockedUntil, lastLoginAt), issueTokens/refresh/logout/
 * logoutCentral (refresh-token create/rotate/revoke, tokenHash),
 * changePassword(+Central), every MfaService write (mfaSecret/
 * mfaPendingSecret/mfaRecoveryCodes, session revoke) and
 * markBackupCodesPresented (exactly-once audit marker). Guards'
 * identity reads also stay Prisma (session validation is not a
 * write closure).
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
