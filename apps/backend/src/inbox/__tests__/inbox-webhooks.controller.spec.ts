jest.mock('../inbox-channels.service', () => ({
  InboxChannelsService: class {},
}));
jest.mock('../channel-apps.client', () => ({
  ChannelAppsClient: class {},
}));

import { createHmac } from 'crypto';
import {
  InboxWebhooksController,
  audioMimeFromUrl,
  metaAttachment,
} from '../inbox-webhooks.controller';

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

describe('voice attachment normalization (Boss 2026-12-16)', () => {
  it('Meta audio becomes kind voice with mime guessed from the URL', () => {
    expect(
      metaAttachment({
        type: 'audio',
        payload: { url: 'https://cdn.example/voice.mp4?sig=abc' },
      }),
    ).toMatchObject({ kind: 'voice', mimeType: 'audio/mp4' });
    expect(
      metaAttachment({ type: 'audio', payload: { url: 'https://cdn.example/a.ogg' } }),
    ).toMatchObject({ kind: 'voice', mimeType: 'audio/ogg' });
    // No extension to guess from: still voice, mime honestly null.
    expect(
      metaAttachment({ type: 'audio', payload: { url: 'https://cdn.example/12345' } }),
    ).toMatchObject({ kind: 'voice', mimeType: null });
  });

  it('non-audio Meta attachments are untouched', () => {
    expect(metaAttachment({ type: 'image', payload: { url: 'https://x/y.jpg' } })).toEqual({
      kind: 'image',
      url: 'https://x/y.jpg',
    });
  });

  it('audioMimeFromUrl covers the provider containers', () => {
    expect(audioMimeFromUrl('https://x/a.m4a')).toBe('audio/x-m4a');
    expect(audioMimeFromUrl('https://x/a.mp3?x=1')).toBe('audio/mpeg');
    expect(audioMimeFromUrl('https://x/a.wav')).toBe('audio/wav');
    expect(audioMimeFromUrl('https://x/a.aac')).toBe('audio/aac');
    expect(audioMimeFromUrl('https://x/a.bin')).toBeNull();
  });

  it('WhatsApp audio becomes kind voice', async () => {
    const ingestInbound = jest.fn().mockResolvedValue(undefined);
    const controller = new InboxWebhooksController(
      { ingestInbound } as never,
      {} as never,
    );
    await (controller as never as {
      handleWhatsAppMessage: (c: string, m: unknown, n: string) => Promise<void>;
    }).handleWhatsAppMessage(
      'conn-1',
      {
        id: 'wamid.1',
        from: '8801700000000',
        type: 'audio',
        audio: { id: 'media-1', mime_type: 'audio/ogg; codecs=opus', voice: true },
      },
      'Customer',
    );
    expect(ingestInbound).toHaveBeenCalledWith(
      expect.objectContaining({
        body: '[voice]',
        metadata: expect.objectContaining({
          attachment: expect.objectContaining({
            kind: 'voice',
            mimeType: 'audio/ogg; codecs=opus',
          }),
        }),
      }),
    );
  });

  it('TikTok audio becomes kind voice with mime guessed from the URL', async () => {
    const ingestInbound = jest.fn().mockResolvedValue(undefined);
    const secret = 'tiktok-secret';
    const controller = new InboxWebhooksController(
      { ingestInbound } as never,
      {
        getApps: jest.fn().mockResolvedValue({ tiktok: { clientSecret: secret } }),
        resolveBinding: jest
          .fn()
          .mockResolvedValue({ tenantId: 'tenant-1', connectionId: 'conn-1' }),
      } as never,
    );
    const body = {
      event: 'im_receive_msg',
      data: {
        business_id: 'biz-1',
        conversation_id: 'conv-1',
        message_id: 'msg-1',
        message_type: 'AUDIO',
        audio: { url: 'https://cdn.example/voice.m4a', duration: 7 },
      },
    };
    const raw = Buffer.from(JSON.stringify(body));
    const t = String(Math.floor(Date.now() / 1000));
    const sig = createHmac('sha256', secret).update(`${t}.`).update(raw).digest('hex');
    await controller.tiktokEvents(
      { 'tiktok-signature': `t=${t},s=${sig}` },
      { rawBody: raw },
      body,
    );
    expect(ingestInbound).toHaveBeenCalledWith(
      expect.objectContaining({
        body: '[voice]',
        metadata: expect.objectContaining({
          attachment: expect.objectContaining({
            kind: 'voice',
            mimeType: 'audio/x-m4a',
          }),
        }),
      }),
    );
  });
});
