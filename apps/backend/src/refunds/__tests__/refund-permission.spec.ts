import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { ForbiddenException } from '@nestjs/common';
import { ExecutionContext } from '@nestjs/common';
import { RefundPermissionGuard } from '../refund-permission.guard';
import { OrdersController } from '../../orders/orders.controller';

/**
 * Owner decision (2026-10-21): refund creation is not admin-only.
 *
 * THE GATE IT REPLACES: the refund endpoints required the static
 * `@Permissions('approve_payments')`. The role decorator already allowed
 * employees, but the permission did not — staff managed through User
 * Management (not HR) do not hold `approve_payments`, so every
 * cancel-with-refund failed with "Insufficient permissions" and the cancel
 * looked broken.
 *
 * CONTRACT (Payment Settings → "Staff can process refunds",
 * `payments.staffRefundsAllowed`, DEFAULT ON), clarified 2026-12-11:
 *  - admin/superadmin: always allowed;
 *  - employee + ON: allowed, preset or not, NO extra permission key — the
 *    setting alone governs (regression: the old guard also demanded one of
 *    six permission keys a preset-less employee does not hold);
 *  - employee + OFF: refused with a clear message — the CANCEL itself is
 *    never blocked by this gate (it is a different endpoint);
 *  - cashier/packing_assistant/customer: refused even with the setting ON.
 */
describe('RefundPermissionGuard', () => {
  const makeCtx = (user: any): ExecutionContext =>
    ({
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
    }) as unknown as ExecutionContext;

  const prismaWith = (rows: Array<{ key: string; value: string }>) =>
    ({
      systemSetting: {
        findMany: jest.fn().mockResolvedValue(rows),
      },
    }) as any;

  it('lets an ADMIN record a refund even when the staff toggle is OFF', async () => {
    const guard = new RefundPermissionGuard(attachSqlFake(prismaWith([{ key: 'payments.staffRefundsAllowed', value: 'false' }])), attachSqlFake(prismaWith([{ key: 'payments.staffRefundsAllowed', value: 'false' }])) as never);
    await expect(
      guard.canActivate(makeCtx({ role: 'admin', permissions: [] })),
    ).resolves.toBe(true);
  });

  it('lets a SUPERADMIN record a refund even when the staff toggle is OFF', async () => {
    const guard = new RefundPermissionGuard(attachSqlFake(prismaWith([{ key: 'payments.staffRefundsAllowed', value: 'false' }])), attachSqlFake(prismaWith([{ key: 'payments.staffRefundsAllowed', value: 'false' }])) as never);
    await expect(
      guard.canActivate(makeCtx({ role: 'superadmin', permissions: [] })),
    ).resolves.toBe(true);
  });

  it('DEFAULT (no setting row) lets a preset-less EMPLOYEE record a refund with no permission keys', async () => {
    const guard = new RefundPermissionGuard(attachSqlFake(prismaWith([])), attachSqlFake(prismaWith([])) as never);
    await expect(
      guard.canActivate(makeCtx({ role: 'employee', permissions: [] })),
    ).resolves.toBe(true);
  });

  it('REGRESSION: toggle ON lets a preset-less EMPLOYEE refund — no extra permission key required', async () => {
    const guard = new RefundPermissionGuard(attachSqlFake(prismaWith([{ key: 'payments.staffRefundsAllowed', value: 'true' }])), attachSqlFake(prismaWith([{ key: 'payments.staffRefundsAllowed', value: 'true' }])) as never);
    // No permissions field at all (User-Management-only employee).
    await expect(
      guard.canActivate(makeCtx({ role: 'employee' })),
    ).resolves.toBe(true);
    await expect(
      guard.canActivate(makeCtx({ role: 'employee', permissions: ['view_orders'] })),
    ).resolves.toBe(true);
  });

  it('refuses STAFF with a clear message when the toggle is OFF', async () => {
    const guard = new RefundPermissionGuard(attachSqlFake(prismaWith([{ key: 'payments.staffRefundsAllowed', value: 'false' }])), attachSqlFake(prismaWith([{ key: 'payments.staffRefundsAllowed', value: 'false' }])) as never);
    await expect(
      guard.canActivate(
        makeCtx({ role: 'employee', permissions: ['change_status_orders'] }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      guard.canActivate(
        makeCtx({ role: 'employee', permissions: ['change_status_orders'] }),
      ),
    ).rejects.toThrow(/restricted to administrators/i);
  });

  it('refuses cashier/packing_assistant/customer even when the toggle is ON', async () => {
    const guard = new RefundPermissionGuard(attachSqlFake(prismaWith([{ key: 'payments.staffRefundsAllowed', value: 'true' }])), attachSqlFake(prismaWith([{ key: 'payments.staffRefundsAllowed', value: 'true' }])) as never);
    for (const role of ['cashier', 'packing_assistant', 'customer']) {
      await expect(
        guard.canActivate(makeCtx({ role, permissions: ['refund_orders'] })),
      ).rejects.toThrow(/Insufficient permissions/);
    }
  });

  it('never gates the ORDER cancel — the refund gate must not block a cancel without a refund', () => {
    // The order status change (→ Cancelled) is a different endpoint and
    // carries no refund guard: a staff member can still cancel an order
    // without recording a refund, whatever the refund toggle says.
    const guards = Reflect.getMetadata(
      '__guards__',
      OrdersController.prototype.updateStatus,
    ) as unknown[] | undefined;
    const names = (guards ?? []).map((g: any) => g?.name ?? g?.constructor?.name);
    expect(names).not.toContain('RefundPermissionGuard');
  });

  it('refuses an unauthenticated request', async () => {
    const guard = new RefundPermissionGuard(attachSqlFake(prismaWith([])), attachSqlFake(prismaWith([])) as never);
    await expect(guard.canActivate(makeCtx(undefined))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
});
