import { PERMISSIONS_KEY } from '../decorators/permissions.decorator';
import { ROLES_KEY } from '../decorators/roles.decorator';
import { PackingController } from '../../packing/packing.controller';
import { PosOrdersController } from '../../pos/pos-orders.controller';
import { SessionsController } from '../../pos/sessions.controller';
import { PosAnalyticsController } from '../../pos-analytics/pos-analytics.controller';

/**
 * Module controller gates (multi-app plan §4): packing/POS endpoints
 * check the module permission AND accept the employee role (module
 * marks resolve to the permission), while legacy cashier /
 * packing_assistant roles stay accepted for compatibility. Owner
 * (superadmin) is explicitly listed on POS.
 */
function handlerMeta(controller: any, method: string) {
  const fn = controller.prototype[method];
  return {
    roles: Reflect.getMetadata(ROLES_KEY, fn) as string[] | undefined,
    permissions: Reflect.getMetadata(PERMISSIONS_KEY, fn) as
      | string[]
      | undefined,
  };
}

describe('module controller permission gates', () => {
  it('packing queue requires manage_packing and accepts marked employees + legacy role', () => {
    const meta = handlerMeta(PackingController, 'getQueue');
    expect(meta.permissions).toEqual(['manage_packing']);
    expect(meta.roles).toEqual(
      expect.arrayContaining(['packing_assistant', 'employee', 'admin', 'superadmin']),
    );
  });

  it('packing locks stay admin/superadmin only', () => {
    const meta = handlerMeta(PackingController, 'getActiveLocks');
    expect(meta.roles).toEqual(['admin', 'superadmin']);
  });

  it('POS orders/sessions require manage_pos_sessions and accept owner', () => {
    for (const [controller, method] of [
      [PosOrdersController, 'create'],
      [SessionsController, 'open'],
    ] as const) {
      const meta = handlerMeta(controller, method as string);
      expect(meta.permissions).toEqual(['manage_pos_sessions']);
      expect(meta.roles).toEqual(
        expect.arrayContaining(['cashier', 'employee', 'admin', 'superadmin']),
      );
    }
  });

  it('POS analytics requires view_pos_analytics and accepts owner', () => {
    const meta = handlerMeta(PosAnalyticsController, 'overview');
    expect(meta.permissions).toEqual(['view_pos_analytics']);
    expect(meta.roles).toEqual(
      expect.arrayContaining(['cashier', 'employee', 'admin', 'superadmin']),
    );
  });
});
