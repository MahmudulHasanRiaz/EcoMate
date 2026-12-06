import { FEATURE_KEY, REQUIRES_FEATURE_KEY } from '@ecomate/feature-flags';
import { InboxController } from '../inbox.controller';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import {
  PERMISSIONS_KEY,
  PERMISSIONS_ANY_KEY,
} from '../../common/decorators/permissions.decorator';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';
import { isCatalogueKey } from '../../permissions/permission-catalogue';

describe('InboxController metadata', () => {
  it('is gated by the admin_unified_inbox feature', () => {
    expect(Reflect.getMetadata(REQUIRES_FEATURE_KEY, InboxController)).toBe(
      'admin_unified_inbox',
    );
    expect(Reflect.getMetadata(FEATURE_KEY, InboxController)).toEqual({
      feature: 'admin_unified_inbox',
      dependencies: [],
    });
  });

  it('requires superadmin/admin/employee and is never public', () => {
    expect(Reflect.getMetadata(ROLES_KEY, InboxController)).toEqual([
      'superadmin',
      'admin',
      'employee',
    ]);
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, InboxController)).toBeUndefined();
  });

  it.each([
    ['overview', ['view_inbox']],
    ['realtimeTicket', ['view_inbox']],
    ['listChannels', ['view_inbox']],
    ['enableWebsite', ['manage_channels_inbox']],
    ['disableWebsite', ['manage_channels_inbox']],
    ['connectIntent', ['manage_channels_inbox']],
    ['listChannelEntities', ['view_inbox']],
    ['createChannelEntity', ['manage_channels_inbox']],
    ['linkConnectionEntity', ['manage_channels_inbox']],
    ['staffCandidates', ['view_inbox']],
    ['staffPerformance', ['view_inbox']],
    ['listConversations', ['view_inbox']],
    ['getConversation', ['view_inbox']],
    ['postMessage', ['create_inbox']],
    ['addConversationTag', ['edit_inbox']],
    ['removeConversationTag', ['edit_inbox']],
    ['createSavedReply', ['create_inbox']],
    ['updateSavedReply', ['edit_inbox']],
    ['deleteSavedReply', ['delete_inbox']],
    ['createAutoReplyRule', ['create_inbox']],
    ['updateAutoReplyRule', ['edit_inbox']],
    ['deleteAutoReplyRule', ['delete_inbox']],
  ])('%s requires %j', (method, permissions) => {
    const proto = InboxController.prototype as never;
    expect(Reflect.getMetadata(PERMISSIONS_KEY, proto[method])).toEqual(
      permissions,
    );
  });

  it('bulk conversations accepts edit_inbox or assign_inbox', () => {
    expect(
      Reflect.getMetadata(
        PERMISSIONS_ANY_KEY,
        InboxController.prototype.bulkConversations,
      ),
    ).toEqual(['edit_inbox', 'assign_inbox']);
  });

  it('conversation PATCH accepts edit_inbox or assign_inbox', () => {
    expect(
      Reflect.getMetadata(
        PERMISSIONS_ANY_KEY,
        InboxController.prototype.updateConversation,
      ),
    ).toEqual(['edit_inbox', 'assign_inbox']);
  });

  it('every inbox permission key is grantable via the catalogue', () => {
    for (const key of [
      'view_inbox',
      'create_inbox',
      'edit_inbox',
      'delete_inbox',
      'assign_inbox',
      'manage_channels_inbox',
    ]) {
      expect(isCatalogueKey(key)).toBe(true);
    }
  });
});
