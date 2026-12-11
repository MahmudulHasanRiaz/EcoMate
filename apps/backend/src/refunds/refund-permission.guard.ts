import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { readPaymentSettings } from '../payments/payment-settings';

/**
 * Who may record a refund (owner decision, 2026-10-21; clarified
 * 2026-12-11 after the same defect was fixed in EcoMate-Web).
 *
 * THE SETTING ALONE GOVERNS EMPLOYEES (Payment Settings → "Staff can
 * process refunds", `payments.staffRefundsAllowed`, DEFAULT ON):
 *  - admin/superadmin: always allowed.
 *  - employee + the setting ON: allowed — preset or not, with NO extra
 *    permission key required. The previous contract additionally demanded
 *    one of six order/payment permission keys, so a preset-less employee
 *    managed through User Management (who holds none of them by default)
 *    still died with "Insufficient permissions" even with the setting ON.
 *  - employee + the setting OFF: refused with a clear message. The CANCEL
 *    itself is never blocked by this gate: the order status change is a
 *    separate endpoint and stays available.
 *  - any other role (cashier, packing_assistant, customer, …): refused.
 *    The refund endpoints' @Roles already excludes them; the guard repeats
 *    the check so widening an endpoint later cannot silently grant refunds.
 */
@Injectable()
export class RefundPermissionGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const user = request.user as { role?: string } | undefined;

    if (!user) {
      throw new ForbiddenException('Sign in to record a refund.');
    }

    const role = user.role;
    if (role === 'superadmin' || role === 'admin') return true;

    if (role !== 'employee') {
      throw new ForbiddenException('Insufficient permissions');
    }

    const settings = await readPaymentSettings(this.prisma);
    if (!settings.staffRefundsAllowed) {
      throw new ForbiddenException(
        'Refunds are restricted to administrators — ask an admin to record this refund. ' +
          'The order can still be cancelled without a refund record.',
      );
    }

    return true;
  }
}
