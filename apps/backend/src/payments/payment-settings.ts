/**
 * Task 5 — payment ledger settings (S1/S2).
 *
 * Canonical reader + parser for the `payments.*` SystemSetting keys.
 * Task 7 seeds UI + values later; until then these code defaults apply:
 *   payments.staffAutoVerified = true  (S1 ON)
 *   payments.editAllowed        = false (S2 OFF)
 *
 * Pure functions (no DI) so both PaymentsService and OrdersService can use
 * them without creating a circular provider dependency — each service
 * performs its own `systemSetting.findMany` (inside its tx where relevant)
 * and parses via `parsePaymentSettings`.
 */
import type { SystemSettingFindManyArgs } from '../database/shared-types';

export const PAYMENT_SETTING_KEYS = [
  'payments.staffAutoVerified',
  'payments.editAllowed',
  'payments.staffRefundsAllowed',
] as const;

export interface PaymentSettings {
  /** S1: staff manual entries skip the verification queue (PAID directly). */
  staffAutoVerified: boolean;
  /** S2: staff may directly edit recorded payment rows (with audit). */
  editAllowed: boolean;
  /**
   * Staff may process refunds (recording a refund row + the money movement,
   * including the atomic cancel-with-refund). DEFAULT ON.
   *
   * Owner decision (2026-10-21): refund creation is not admin-only — staff
   * managed through User Management were blocked with "Insufficient
   * permission" and the whole cancel appeared broken. When this is OFF the
   * refund endpoints are restricted to admin/superadmin again; the cancel
   * itself is NEVER blocked by the refund gate.
   */
  staffRefundsAllowed: boolean;
}

export function parsePaymentSettings(
  rows: Array<{ key: string; value: string }>,
): PaymentSettings {
  const map = new Map((rows ?? []).map((r) => [r.key, r.value]));
  const staffRaw = map.get('payments.staffAutoVerified');
  const editRaw = map.get('payments.editAllowed');
  const refundsRaw = map.get('payments.staffRefundsAllowed');
  return {
    staffAutoVerified: staffRaw === undefined ? true : staffRaw === 'true',
    editAllowed: editRaw === undefined ? false : editRaw === 'true',
    // DEFAULT ON — refunds are not admin-only.
    staffRefundsAllowed: refundsRaw === undefined ? true : refundsRaw === 'true',
  };
}

// The findMany arg is typed with Prisma's own args type (not `unknown`):
// Prisma's generic delegate method is not assignable to
// `(args: unknown) => ...` under strictFunctionTypes (TypeScript 6
// strict-by-default), while this shape still accepts both the real
// PrismaClient delegate and the structural fakes used in tests.
export async function readPaymentSettings(db: {
  systemSetting: {
    findMany: (
      args?: SystemSettingFindManyArgs,
    ) => Promise<Array<{ key: string; value: string }>>;
  };
}): Promise<PaymentSettings> {
  const rows = await db.systemSetting.findMany({
    where: { key: { in: [...PAYMENT_SETTING_KEYS] } },
  });
  return parsePaymentSettings(rows ?? []);
}

/**
 * D (owner-locked): per-gateway tri-state overrides over the two global
 * defaults. Effective value for gateway G = explicit per-gateway override if
 * set (true/false), else the global SystemSetting value. `null` override =
 * "use global default" (the default state of every gateway).
 */
export interface GatewayPaymentOverrides {
  staffAutoVerified: boolean | null;
  editAllowed: boolean | null;
}

export interface EffectivePaymentSettings extends PaymentSettings {
  /** The gateway these values were resolved for (null = global only). */
  gatewayCode: string | null;
  /** The raw global defaults (before any override). */
  global: PaymentSettings;
  /** Raw per-gateway overrides (null when no gateway row / no overrides). */
  overrides: GatewayPaymentOverrides | null;
}

export async function resolveEffectivePaymentSettings(
  db: {
    systemSetting: {
      findMany: (args: unknown) => Promise<Array<{ key: string; value: string }>>;
    };
    paymentGateway?: {
      findFirst: (args: unknown) => Promise<{
        staffAutoVerifiedOverride?: boolean | null;
        editAllowedOverride?: boolean | null;
      } | null>;
    };
  },
  gatewayCode?: string | null,
): Promise<EffectivePaymentSettings> {
  const global = await readPaymentSettings(db);
  if (!gatewayCode) {
    return { ...global, gatewayCode: null, global, overrides: null };
  }
  let gw: {
    staffAutoVerifiedOverride?: boolean | null;
    editAllowedOverride?: boolean | null;
  } | null = null;
  try {
    gw =
      (await db.paymentGateway?.findFirst?.({
        where: { code: gatewayCode },
        select: {
          staffAutoVerifiedOverride: true,
          editAllowedOverride: true,
        },
      })) ?? null;
  } catch {
    gw = null;
  }
  const overrides: GatewayPaymentOverrides = {
    staffAutoVerified: gw?.staffAutoVerifiedOverride ?? null,
    editAllowed: gw?.editAllowedOverride ?? null,
  };
  return {
    staffAutoVerified:
      overrides.staffAutoVerified ?? global.staffAutoVerified,
    editAllowed: overrides.editAllowed ?? global.editAllowed,
    // No per-gateway override for refunds — the toggle is global only.
    staffRefundsAllowed: global.staffRefundsAllowed,
    gatewayCode,
    global,
    overrides: gw ? overrides : null,
  };
}
