import {
  computeEffectivePermissions,
  getRoleDefaultPermissions,
} from './effective-permissions';
import { getAllPermissions } from './registry';

/**
 * Phase 3 central-auth cutover — the ONE permission loader (plan §5 R-8).
 *
 * The call sites (the old tenant BA `customSession`, the central
 * session guard, `AuthService.computePermissionsForUser`) already
 * called the shared `computeEffectivePermissions` helper; the drift
 * was in the INPUTS and error handling, not the computation. The
 * tenant BA session path and the legacy DualModeAuthGuard are deleted
 * (identity collapse 2026-12-07).
 *
 * This loader unifies them: one DB re-read per call (never the
 * session object — the central BA session carries no tenant permission
 * data), via the injected tenant `PrismaService`, and DB errors
 * PROPAGATE. Callers decide the failure policy: the auth guards deny
 * (fail closed) on a loader error; `/auth/me` and the login response
 * surface the 500 as before.
 *
 * Two deliberate behaviours, preserved verbatim:
 * - the `role !== 'admin'` judgement call inside
 *   `computeEffectivePermissions` (effective-permissions.ts:131-133) is
 *   load-bearing for legacy admin override rows — do not "fix" it here;
 * - `overridePermissions` / `deniedPermissions` are read from the
 *   tenant-local `user_permission_overrides` table, keyed by the CENTRAL
 *   user id. They have NO home on the central BA user (the central user
 *   model carries no override fields). Identity collapse (2026-12-07):
 *   the old store — the deleted tenant-local `betterAuthUser` row — is
 *   gone; the loader reads the new table instead. See
 *   `employees.service.ts` (HR custom-access writes).
 *
 * The employee link is read DIRECTLY from the `Employee` table (by
 * `betterAuthUserId`) instead of through any identity row: users created
 * after the cutover have no tenant-DB identity row at all, but they do
 * have an `Employee` row — reading through an identity row would
 * silently drop their preset.
 */
export interface PermissionsLoaderInput {
  role?: string | null;
  betterAuthUserId?: string | null;
  /** Already-loaded module marks (guard profile) — skips a DB re-read. */
  moduleAccess?: unknown;
}

export interface PermissionsLoaderClient {
  userPermissionOverride: {
    findFirst(args: unknown): Promise<{
      overridePermissions?: unknown;
      deniedPermissions?: unknown;
    } | null>;
  };
  employee: {
    findFirst(args: unknown): Promise<{
      accessPresetId?: string | null;
      accessPreset?: { permissions: unknown } | null;
    } | null>;
  };
  /**
   * Staff row carrying module-access marks (normal User Management
   * toggles). Optional in the interface so hand-built test doubles
   * without it keep working; the real Prisma client always has it.
   */
  userProfile?: {
    findFirst(args: unknown): Promise<{
      moduleAccess?: unknown;
    } | null>;
  };
}

export async function loadEffectivePermissions(
  prisma: PermissionsLoaderClient,
  user: PermissionsLoaderInput,
): Promise<string[]> {
  const role = user.role || 'customer';
  // Owner rule 2026-10-24: superadmin is always all-open (Q1). Every
  // other role goes through the preset-supremacy computation — including
  // admins, whose linked preset now wins over the old "admin = all".
  if (role === 'superadmin') {
    return getAllPermissions();
  }
  if (role === 'customer') {
    return [];
  }
  // No BA link means no preset can exist for this account: fall back to
  // the shared role defaults (admin → all, employee → its four restored
  // keys, everyone else → nothing).
  if (!user.betterAuthUserId) {
    return getRoleDefaultPermissions(role);
  }
  const [overrides, employee, profile] = await Promise.all([
    prisma.userPermissionOverride.findFirst({
      where: { betterAuthUserId: user.betterAuthUserId },
      select: {
        overridePermissions: true,
        deniedPermissions: true,
      },
    }),
    prisma.employee.findFirst({
      where: { betterAuthUserId: user.betterAuthUserId },
      select: {
        accessPresetId: true,
        accessPreset: { select: { permissions: true } },
      },
    }),
    // Module-access marks live on the staff row. Read by central id like
    // the Employee row, for the same reason: post-cutover users may have no
    // tenant identity row but always have a UserProfile.
    user.moduleAccess !== undefined
      ? Promise.resolve({ moduleAccess: user.moduleAccess })
      : prisma.userProfile
        ? prisma.userProfile.findFirst({
          where: { betterAuthUserId: user.betterAuthUserId },
          select: { moduleAccess: true },
        })
      : Promise.resolve(null),
  ]);
  return computeEffectivePermissions({
    role,
    employeeLink: employee ?? null,
    overridePermissions: overrides?.overridePermissions,
    deniedPermissions: overrides?.deniedPermissions,
    moduleAccess: profile?.moduleAccess,
  });
}
