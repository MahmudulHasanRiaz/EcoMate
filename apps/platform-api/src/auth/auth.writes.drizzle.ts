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
 * Better Auth only: identity/password/MFA/sessions live in the
 * central auth service. This file is the SQL leg for the operator
 * profile row only; no credential/MFA/session column is selected
 * or written here.
 */
export const AUTH_WRITES = 'auth.writes' as PlatformClosureKey;
export const AUTH_WRITE_PURPOSE = 'auth.write' as PlatformPurpose;

/**
 * Avatar write leg: updateMe's avatarKey update only. The key is a
 * capability token for the public avatar serve endpoint; it is
 * selected only from MediaAsset (to store it) and returned only to
 * the authenticated owner in the /me shape. The pre-read selects
 * presence (`IS NOT NULL`) only, and the audit descriptor carries
 * presence booleans, never the key value.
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
      '("lastLoginAt" AT TIME ZONE \'UTC\') AS "lastLoginAt"',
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
      mfaEnabled: false,
      mfaRequired: role === 'SUPERADMIN',
    },
    beforeAvatarSet,
    afterAvatarSet: avatarKey !== null,
  };
}
