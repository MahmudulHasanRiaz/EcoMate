// The gate metadata under test lives on the controller; stub the service
// so the spec does not pull the queue/pg dependency graph.
jest.mock('./tenant-backup.service', () => ({
  TenantBackupService: class TenantBackupService {},
}));

import { REQUIRES_FEATURE_KEY } from '@ecomate/feature-flags';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { IS_PUBLIC_KEY } from '../common/decorators/public.decorator';
import { TenantBackupController } from './tenant-backup.controller';

describe('TenantBackupController gates', () => {
  it('is gated with RequiresFeature(db_backup) at the class level', () => {
    expect(
      Reflect.getMetadata(REQUIRES_FEATURE_KEY, TenantBackupController),
    ).toBe('db_backup');
  });

  it.each([
    'create',
    'list',
    'get',
    'remove',
    'downloadTicket',
    'restore',
    'lock',
  ] as const)('%s requires admin/superadmin roles', (method) => {
    expect(
      Reflect.getMetadata(ROLES_KEY, TenantBackupController.prototype[method]),
    ).toEqual(['admin', 'superadmin']);
    expect(
      Reflect.getMetadata(
        IS_PUBLIC_KEY,
        TenantBackupController.prototype[method],
      ),
    ).toBeUndefined();
  });

  it('download is ticket-public (HMAC is the credential), no roles', () => {
    expect(
      Reflect.getMetadata(IS_PUBLIC_KEY, TenantBackupController.prototype.download),
    ).toBe(true);
    expect(
      Reflect.getMetadata(ROLES_KEY, TenantBackupController.prototype.download),
    ).toBeUndefined();
  });
});
