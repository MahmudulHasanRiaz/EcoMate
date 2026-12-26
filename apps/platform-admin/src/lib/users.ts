import type {
  Page,
  PlatformSession,
  PlatformUser,
  PlatformUserInvite,
  RoleMatrixEntry,
} from '../types';
import {
  asBoolean,
  asNullableString,
  asRecord,
  asString,
  humanizeKey,
  listFrom,
  normalizePage,
  pick,
} from './lane-a-guards';

export const PLATFORM_ROLES = [
  'SUPERADMIN',
  'BILLING',
  'SUPPORT',
  'READONLY',
] as const;

const ROLE_LABELS: Record<string, string> = {
  SUPERADMIN: 'Superadmin',
  BILLING: 'Billing',
  SUPPORT: 'Support',
  READONLY: 'Read-only',
};

export function roleLabel(role: string): string {
  return ROLE_LABELS[role] ?? humanizeKey(role, 'Unknown role');
}

const ACCESS_LABELS: Record<string, string> = {
  none: 'None',
  read: 'Read',
  write: 'Write',
  full: 'Full',
};

export function accessLabel(access: string): string {
  return ACCESS_LABELS[access] ?? humanizeKey(access, 'Unknown');
}

const OS_LABELS: Array<[RegExp, string]> = [
  [/iPhone|iPad|iOS/i, 'iOS'],
  [/Android/i, 'Android'],
  [/Windows NT/i, 'Windows'],
  [/Macintosh|Mac OS X/i, 'macOS'],
  [/Linux/i, 'Linux'],
];

const BROWSER_LABELS: Array<[RegExp, string]> = [
  [/Edg\/([\d.]+)/i, 'Edge'],
  [/OPR\/([\d.]+)/i, 'Opera'],
  [/Chrome\/([\d.]+)/i, 'Chrome'],
  [/Firefox\/([\d.]+)/i, 'Firefox'],
  [/Version\/([\d.]+).*Safari/i, 'Safari'],
];

/**
 * Short device label for a session's User-Agent, e.g. "Chrome 120 · macOS".
 * Unknown agents fall back to a truncated raw string; missing agents to
 * "Unknown device".
 */
export function sessionDeviceLabel(userAgent?: string | null): string {
  if (!userAgent) return 'Unknown device';
  const browser = BROWSER_LABELS.find(([pattern]) => pattern.test(userAgent));
  const os = OS_LABELS.find(([pattern]) => pattern.test(userAgent));
  const parts: string[] = [];
  if (browser) {
    const version = userAgent.match(browser[0])?.[1]?.split('.')[0];
    parts.push(version ? `${browser[1]} ${version}` : browser[1]);
  }
  if (os) parts.push(os[1]);
  if (parts.length > 0) return parts.join(' · ');
  return userAgent.length > 48
    ? `${userAgent.slice(0, 45)}…`
    : userAgent;
}

/* ------------------------------------------------------------------ */
/* Data-boundary normalisation (Lane A, 2026-12-26). Users rendered   */
/* "Internal server error" as content and cast three endpoints        */
/* unchecked; one failing endpoint (Promise.all) blanked all three.   */
/* ------------------------------------------------------------------ */

export function normalizePlatformUser(rowInput: unknown): PlatformUser {
  const row = asRecord(rowInput);
  const email = asString(row.email, '');
  return {
    ...(row as Partial<PlatformUser>),
    id: asString(row.id, ''),
    email,
    name: asString(row.name, '').trim() || email || 'Unnamed user',
    role: asString(row.role, 'SUPPORT') || 'SUPPORT',
    status: asString(row.status, 'ACTIVE') || 'ACTIVE',
    avatarKey: asNullableString(row.avatarKey),
    lastLoginAt: asNullableString(row.lastLoginAt),
    createdAt: asString(row.createdAt, ''),
  } as PlatformUser;
}

export function normalizeUsersPage(payload: unknown): Page<PlatformUser> {
  return normalizePage(payload, (row) => normalizePlatformUser(row), ['users']);
}

export function normalizeUserInvites(payload: unknown): PlatformUserInvite[] {
  return listFrom(payload, ['invites'])
    .map((row) => ({
      id: asString(row.id, ''),
      email: asString(row.email, ''),
      name: asString(row.name, '').trim() || asString(row.email, 'Invited user'),
      role: asString(row.role, 'SUPPORT') || 'SUPPORT',
      expiresAt: asString(row.expiresAt, ''),
      createdAt: asString(row.createdAt, ''),
    }))
    .filter((row) => row.id.length > 0 || row.email.length > 0);
}

export function normalizeRoleMatrix(payload: unknown): RoleMatrixEntry[] {
  return listFrom(payload, ['roles']).map((row) => ({
    role: asString(row.role, ''),
    description: asString(row.description, ''),
    capabilities: listFrom(row.capabilities).map((capability) => ({
      area: humanizeKey(asString(capability.area, ''), 'General'),
      access: (['none', 'read', 'write', 'full'].includes(
        asString(capability.access, ''),
      )
        ? asString(capability.access, 'none')
        : 'none') as RoleMatrixEntry['capabilities'][number]['access'],
      note: asString(capability.note, '') || undefined,
    })),
  }));
}

export function normalizePlatformSessions(
  payload: unknown,
): PlatformSession[] {
  return listFrom(payload, ['sessions'])
    .map((row) => ({
      id: asString(row.id, ''),
      userAgent: asNullableString(pick(row, ['userAgent', 'ua'])),
      ipAddress: asNullableString(pick(row, ['ipAddress', 'ip'])),
      createdAt: asNullableString(row.createdAt),
      lastUsedAt: asNullableString(pick(row, ['lastUsedAt', 'updatedAt'])),
      expiresAt: asNullableString(row.expiresAt),
      revoked: asBoolean(row.revoked),
      current:
        asBoolean(pick(row, ['current', 'isCurrent', 'currentSession'])) ||
        undefined,
    }))
    .filter((row) => row.id.length > 0);
}


/** Active own sessions other than the current one — the only rows
 *  "revoke other sessions" may touch. The current session is never
 *  in this list, so it can never be revoked from the UI. */
export function otherActiveSessions(
  sessions: PlatformSession[] | null | undefined,
): PlatformSession[] {
  return (sessions ?? []).filter((row) => !row.revoked && !row.current);
}

export function canRevokeOtherSessions(
  sessions: PlatformSession[] | null | undefined,
): boolean {
  return otherActiveSessions(sessions).length > 0;
}
