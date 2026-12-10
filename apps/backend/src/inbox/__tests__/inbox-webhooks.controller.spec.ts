jest.mock('../inbox-channels.service', () => ({
  InboxChannelsService: class {},
}));
jest.mock('../channel-apps.client', () => ({
  ChannelAppsClient: class {},
}));

import { InboxWebhooksController } from '../inbox-webhooks.controller';

/**
 * Shadow parity (2026-12-10): Go go-api answers provider webhook
 * POSTs with 200; Nest's POST default is 201. Every inbox channel
 * webhook must explicitly pin 200 so Node and Go are interchangeable
 * behind the same provider callback URL.
 */
describe('InboxWebhooksController status parity', () => {
  it.each(['metaEvents', 'whatsappEvents', 'tiktokEvents'])(
    '%s answers HTTP 200, not the Nest POST default 201',
    (method) => {
      const proto = InboxWebhooksController.prototype as never;
      expect(Reflect.getMetadata('__httpCode__', proto[method])).toBe(200);
    },
  );
});
