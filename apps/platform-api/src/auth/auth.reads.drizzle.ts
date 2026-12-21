import { UnauthorizedException } from '@nestjs/common';
import type { PlatformTx } from '../database';

/**
 * Better Auth only: identity/password/MFA/sessions live in the
 * central auth service. This file is the SQL leg for the operator
 * profile row only; no credential/MFA/session column is selected
 * or written here.
 */

export const AUTH_READS = 'auth.reads' as const;
export const AUTH_READ_PURPOSE = 'auth.read' as const;

/** Authenticated operator identity for dual-path context minting. */
export interface AuthActor {
  id: string;
  role: string;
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

export interface PlatformMeRow {
  id: string;
  email: string;
  name: string;
  role: string;
  status: string;
  avatarKey: string | null;
  lastLoginAt: Date | null;
  /** Better Auth MFA state, filled by the service from the BA session. */
  mfaEnabled: boolean;
  mfaRequired: boolean;
}

/** GET /auth/me row — safe columns only, MFA as presence. */
export async function platformMeRow(
  tx: PlatformTx,
  userId: string,
): Promise<PlatformMeRow> {
  const rows = await tx.query(
    'SELECT id, email, name, role::text AS role, ' +
      'status::text AS status, "avatarKey", ' +
      '("lastLoginAt" AT TIME ZONE \'UTC\') AS "lastLoginAt" ' +
      'FROM "PlatformUser" WHERE id = $1',
    [userId],
  );
  if (rows.length === 0) {
    throw new UnauthorizedException('Platform account not found');
  }
  const row = rows[0];
  const role = row.role as string;
  return {
    id: row.id as string,
    email: row.email as string,
    name: row.name as string,
    role,
    status: row.status as string,
    avatarKey: row.avatarKey as string | null,
    lastLoginAt: toDateOrNull(row.lastLoginAt),
    mfaEnabled: false,
    mfaRequired: role === 'SUPERADMIN',
  };
}
