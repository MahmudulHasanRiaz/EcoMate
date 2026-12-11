// Identity collapse (2026-12-07) — the ONE permission loader (plan §5 R-8).
// The loader unifies the former call sites: one DB re-read per call via
// the injected tenant PrismaService (never the session object), DB errors
// PROPAGATE (callers decide the failure policy). Overrides live on the
// tenant-local `user_permission_overrides` table keyed by the CENTRAL
// user id (the tenant `betterAuthUser` row is deleted).
import { loadEffectivePermissions } from './permissions-loader';
import { getAllPermissions } from './registry';

function makePrisma(overrides: {
  overrideRow?: {
    overridePermissions?: unknown;
    deniedPermissions?: unknown;
  } | null;
  employee?: { accessPresetId?: string | null; accessPreset?: { permissions: unknown } | null } | null;
  overrideError?: Error;
  employeeError?: Error;
  profile?: { moduleAccess?: unknown } | null;
} = {}) {
  return {
    userPermissionOverride: {
      findFirst: jest.fn(async () => {
        if (overrides.overrideError) throw overrides.overrideError;
        return overrides.overrideRow ?? null;
      }),
    },
    employee: {
      findFirst: jest.fn(async () => {
        if (overrides.employeeError) throw overrides.employeeError;
        return overrides.employee ?? null;
      }),
    },
    userProfile: {
      findFirst: jest.fn(async () => overrides.profile ?? null),
    },
  };
}

describe('loadEffectivePermissions (the ONE loader)', () => {
  it('superadmin is always all-open with no DB calls', async () => {
    const prisma = makePrisma();
    const perms = await loadEffectivePermissions(prisma, {
      role: 'superadmin',
      betterAuthUserId: 'ba-1',
    });
    expect(perms).toEqual(getAllPermissions());
    expect(prisma.userPermissionOverride.findFirst).not.toHaveBeenCalled();
    expect(prisma.employee.findFirst).not.toHaveBeenCalled();
  });

  it('customer gets [] with no DB calls', async () => {
    const prisma = makePrisma();
    const perms = await loadEffectivePermissions(prisma, {
      role: 'customer',
      betterAuthUserId: 'ba-1',
    });
    expect(perms).toEqual([]);
    expect(prisma.userPermissionOverride.findFirst).not.toHaveBeenCalled();
    expect(prisma.employee.findFirst).not.toHaveBeenCalled();
  });

  it('no BA link falls back to role defaults with no DB calls', async () => {
    const prisma = makePrisma();
    const perms = await loadEffectivePermissions(prisma, {
      role: 'employee',
      betterAuthUserId: null,
    });
    expect(perms).toEqual([
      'view_media',
      'view_customer_reviews',
      'approve_customer_reviews',
      'view_cod_mismatch',
    ]);
    expect(prisma.userPermissionOverride.findFirst).not.toHaveBeenCalled();
    expect(prisma.employee.findFirst).not.toHaveBeenCalled();
  });

  it('reads overrides from user_permission_overrides and the preset DIRECTLY from the Employee table (not through any identity row)', async () => {
    const prisma = makePrisma({
      overrideRow: { overridePermissions: ['view_orders'], deniedPermissions: [] },
      employee: {
        accessPresetId: 'preset-1',
        accessPreset: { permissions: ['view_customers'] },
      },
    });
    const perms = await loadEffectivePermissions(prisma, {
      role: 'employee',
      betterAuthUserId: 'ba-1',
    });
    expect(prisma.userPermissionOverride.findFirst).toHaveBeenCalledWith({
      where: { betterAuthUserId: 'ba-1' },
      select: {
        overridePermissions: true,
        deniedPermissions: true,
      },
    });
    expect(prisma.employee.findFirst).toHaveBeenCalledWith({
      where: { betterAuthUserId: 'ba-1' },
      select: {
        accessPresetId: true,
        accessPreset: { select: { permissions: true } },
      },
    });
    expect(perms).toEqual(['view_customers', 'view_orders']);
  });

  it('denied permissions are removed from the granted set', async () => {
    const prisma = makePrisma({
      overrideRow: {
        overridePermissions: ['view_orders'],
        deniedPermissions: ['view_customers'],
      },
      employee: {
        accessPresetId: 'preset-1',
        accessPreset: { permissions: ['view_customers', 'view_products'] },
      },
    });
    const perms = await loadEffectivePermissions(prisma, {
      role: 'employee',
      betterAuthUserId: 'ba-1',
    });
    expect(perms).toEqual(['view_products', 'view_orders']);
  });

  it("JUDGEMENT CALL (effective-permissions.ts:131-133): an admin's override alone does NOT count as a preset in use — admin stays all-open", async () => {
    // Legacy admin rows carry stray overrides (the old user dialog wrote
    // them as no-op extras). Treating override-alone as a preset would
    // silently strip such an admin down to that list on deploy.
    const prisma = makePrisma({
      overrideRow: {
        overridePermissions: ['view_orders'],
        deniedPermissions: [],
      },
      employee: null,
    });
    const perms = await loadEffectivePermissions(prisma, {
      role: 'admin',
      betterAuthUserId: 'ba-1',
    });
    expect(perms).toEqual(getAllPermissions());
  });

  it('an admin WITH a linked preset gets exactly the preset (preset supremacy)', async () => {
    const prisma = makePrisma({
      overrideRow: { overridePermissions: [], deniedPermissions: [] },
      employee: {
        accessPresetId: 'preset-1',
        accessPreset: { permissions: ['view_orders'] },
      },
    });
    const perms = await loadEffectivePermissions(prisma, {
      role: 'admin',
      betterAuthUserId: 'ba-1',
    });
    expect(perms).toEqual(['view_orders']);
  });

  it('an employee preset applies even when the override row is missing', async () => {
    const prisma = makePrisma({
      overrideRow: null,
      employee: {
        accessPresetId: 'preset-1',
        accessPreset: { permissions: ['view_orders'] },
      },
    });
    const perms = await loadEffectivePermissions(prisma, {
      role: 'employee',
      betterAuthUserId: 'ba-1',
    });
    expect(perms).toEqual(['view_orders']);
  });

  it('DB errors PROPAGATE (callers decide the failure policy)', async () => {
    const prisma = makePrisma({ overrideError: new Error('db down') });
    await expect(
      loadEffectivePermissions(prisma, {
        role: 'employee',
        betterAuthUserId: 'ba-1',
      }),
    ).rejects.toThrow('db down');
  });
});

describe('loadEffectivePermissions module-access marks (Boss rule 2026-12-02)', () => {
  it('non-listed employee with a packing mark gets only packing keys', async () => {
    const prisma = makePrisma({ profile: { moduleAccess: ['packing'] } });
    const perms = await loadEffectivePermissions(prisma, {
      role: 'employee',
      betterAuthUserId: 'ba-1',
    });
    expect(prisma.userProfile.findFirst).toHaveBeenCalledWith({
      where: { betterAuthUserId: 'ba-1' },
      select: { moduleAccess: true },
    });
    expect(perms).toEqual(['manage_packing']);
  });

  it('listed employee with no preset gets [] even with module marks', async () => {
    const prisma = makePrisma({
      employee: { accessPresetId: null, accessPreset: null },
      profile: { moduleAccess: ['packing'] },
    });
    const perms = await loadEffectivePermissions(prisma, {
      role: 'employee',
      betterAuthUserId: 'ba-1',
    });
    expect(perms).toEqual([]);
  });
});
