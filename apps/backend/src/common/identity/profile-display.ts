/**
 * Display-name resolution for staff rows (identity collapse 2026-12-07).
 *
 * The tenant DB no longer has a Better Auth user row, so the old
 * `Employee.betterAuthUser.{name,email,image}` relation selects are gone.
 * The tenant-local source for a person's display name/email is the thin
 * UserProfile, keyed by the CENTRAL user id (`betterAuthUserId`). These
 * helpers batch that lookup so list/report queries stay at one extra
 * round-trip instead of N.
 *
 * Avatar: there is no tenant-local avatar anymore (the old BA `image`
 * column is deleted with the table). Callers use
 * `Employee.profilePictureUrl` where an avatar is needed.
 */
export interface ProfileDisplay {
  /** Central user id (the UserProfile.betterAuthUserId value). */
  centralUserId: string;
  name: string;
  email: string;
}

interface ProfileRow {
  betterAuthUserId: string | null;
  firstName: string;
  lastName: string;
  email: string;
}

interface ProfileReader {
  userProfile: {
    findMany(args: unknown): Promise<ProfileRow[]>;
  };
}

function toDisplay(row: ProfileRow): ProfileDisplay {
  return {
    centralUserId: row.betterAuthUserId as string,
    name: `${row.firstName ?? ''} ${row.lastName ?? ''}`.trim(),
    email: row.email ?? '',
  };
}

/** Batch: central ids → display rows (missing ids are simply absent). */
export async function loadProfileDisplays(
  prisma: ProfileReader,
  centralIds: string[],
): Promise<Map<string, ProfileDisplay>> {
  const out = new Map<string, ProfileDisplay>();
  const ids = [...new Set(centralIds.filter(Boolean))];
  if (ids.length === 0) return out;
  const rows = await prisma.userProfile.findMany({
    where: { betterAuthUserId: { in: ids } },
    select: {
      betterAuthUserId: true,
      firstName: true,
      lastName: true,
      email: true,
    },
  });
  for (const row of rows) {
    if (!row.betterAuthUserId) continue;
    out.set(row.betterAuthUserId, toDisplay(row));
  }
  return out;
}

/** Single: display row for one central id, or null. */
export async function loadProfileDisplay(
  prisma: ProfileReader,
  centralId: string | null | undefined,
): Promise<ProfileDisplay | null> {
  if (!centralId) return null;
  const map = await loadProfileDisplays(prisma, [centralId]);
  return map.get(centralId) ?? null;
}

/**
 * Batch by email (case-insensitive match is the DB's job — callers pass
 * the emails as stored; the map is keyed by the stored email lower-cased).
 * Used where an actor arrives as an email address (timeline `performedBy`).
 */
export async function loadProfileDisplaysByEmail(
  prisma: ProfileReader,
  emails: string[],
): Promise<Map<string, ProfileDisplay>> {
  const out = new Map<string, ProfileDisplay>();
  const list = [...new Set(emails.filter(Boolean))];
  if (list.length === 0) return out;
  const rows = await prisma.userProfile.findMany({
    where: { email: { in: list, mode: 'insensitive' } },
    select: {
      betterAuthUserId: true,
      firstName: true,
      lastName: true,
      email: true,
    },
  });
  for (const row of rows) {
    if (!row.betterAuthUserId) continue;
    out.set(row.email.toLowerCase(), toDisplay(row));
  }
  return out;
}
