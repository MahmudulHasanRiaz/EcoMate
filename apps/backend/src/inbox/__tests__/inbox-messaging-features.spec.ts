import { attachSqlFake, installTenantContext } from './sql-fake';
import {
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { InboxService } from '../inbox.service';
import { realtimeMessage } from '../inbox-events.service';
import {
  contentMetadata,
  parseAttachment,
  parseQuickReplies,
  parseTemplate,
  richPreview,
} from '../inbox-message-content';
import {
  classifyChatMedia,
  validateChatMediaFile,
} from '../chat-media';
import { runWithTenant } from '../../tenancy/tenant-context';

const TENANT = '11111111-1111-4111-8111-111111111111';
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn) as Promise<T>;

function mockPrisma() {
  return {
    inboxConversation: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest
        .fn()
        .mockImplementation(async ({ where, data }: any) => ({
          id: where.id,
          tags: [],
          ...data,
        })),
    },
    inboxChannelConnection: {
      findFirst: jest.fn().mockResolvedValue({ status: 'CONNECTED' }),
    },
    inboxMessage: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest
        .fn()
        .mockImplementation(async ({ data }: any) => ({
          id: 'msg-new',
          createdAt: new Date('2026-12-10T10:00:00Z'),
          ...data,
        })),
      update: jest
        .fn()
        .mockImplementation(async ({ where, data }: any) => ({
          id: where.id,
          conversationId: 'conv-1',
          direction: 'OUTBOUND',
          body: 'old',
          status: 'SENT',
          senderUserId: 'user-1',
          createdAt: new Date('2026-12-10T09:00:00Z'),
          ...data,
        })),
    },
    inboxMessageReaction: {
      findMany: jest.fn().mockResolvedValue([]),
      upsert: jest
        .fn()
        .mockImplementation(async ({ create }: any) => ({ id: 'r-1', ...create })),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    inboxAutoReplyRule: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    userProfile: {
      findFirst: jest.fn().mockResolvedValue({ id: 'user-2' }),
      findMany: jest.fn().mockResolvedValue([]),
    },
  } as any;
}

function makeService(prisma = mockPrisma(), channels: any = undefined, events: any = undefined) {
  prisma.user = prisma.userProfile;
  const svc = new InboxService( attachSqlFake(prisma) as never, channels, events);
  return { prisma, svc };
}

const websiteConv = { id: 'conv-1', channel: 'WEBSITE', lastMessagePreview: 'hi' };
const staffMessage = {
  id: 'msg-1',
  conversationId: 'conv-1',
  direction: 'OUTBOUND',
  body: 'hello',
  status: 'SENT',
  senderUserId: 'user-1',
  externalMessageId: null,
  deletedAt: null,
  createdAt: new Date('2026-12-10T09:00:00Z'),
};

installTenantContext(TENANT);

describe('reactions', () => {
  it('upserts one staff reaction and publishes inbox.reaction', async () => {
    const events = { publish: jest.fn() };
    const { prisma, svc } = makeService(mockPrisma(), undefined, events);
    prisma.inboxConversation.findFirst.mockResolvedValue(websiteConv);
    prisma.inboxMessage.findFirst.mockResolvedValue(staffMessage);
    prisma.inboxMessageReaction.findMany.mockResolvedValue([
      { messageId: 'msg-1', emoji: '👍', actorType: 'STAFF', actorKey: 'user-1', actorUserId: 'user-1' },
    ]);
    const result = await inTenant(() =>
      svc.reactToMessage('conv-1', 'msg-1', { emoji: '👍' }, 'user-1'),
    );
    // No channels seam in this setup: local upsert path.
    expect(prisma.inboxMessageReaction.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          tenantId_messageId_actorKey: {
            tenantId: TENANT,
            messageId: 'msg-1',
            actorKey: 'user-1',
          },
        },
      }),
    );
    expect(result.providerDelivered).toBe(true);
    expect(result.reactions).toHaveLength(1);
    expect(events.publish).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'inbox.reaction', messageId: 'msg-1' }),
    );
  });

  it('empty emoji removes the reaction', async () => {
    const { prisma, svc } = makeService();
    prisma.inboxConversation.findFirst.mockResolvedValue(websiteConv);
    prisma.inboxMessage.findFirst.mockResolvedValue(staffMessage);
    const result = await inTenant(() =>
      svc.reactToMessage('conv-1', 'msg-1', { emoji: '' }, 'user-1'),
    );
    expect(prisma.inboxMessageReaction.deleteMany).toHaveBeenCalled();
    expect(result.emoji).toBeNull();
  });

  it('external channel sends via seam; without seam providerDelivered=false', async () => {
    const channels = { sendReaction: jest.fn().mockResolvedValue({}) };
    const { prisma, svc } = makeService(mockPrisma(), channels);
    prisma.inboxConversation.findFirst.mockResolvedValue({
      ...websiteConv,
      channel: 'WHATSAPP',
    });
    prisma.inboxMessage.findFirst.mockResolvedValue({
      ...staffMessage,
      externalMessageId: 'wamid.1',
    });
    const result = await inTenant(() =>
      svc.reactToMessage('conv-1', 'msg-1', { emoji: '❤️' }, 'user-1'),
    );
    expect(channels.sendReaction).toHaveBeenCalledWith(
      'conv-1',
      'msg-1',
      '❤️',
      'user-1',
    );
    // Seam records the row itself — no double local upsert.
    expect(prisma.inboxMessageReaction.upsert).not.toHaveBeenCalled();
    expect(result.providerDelivered).toBe(true);

    const bare = makeService();
    bare.prisma.inboxConversation.findFirst.mockResolvedValue({
      ...websiteConv,
      channel: 'WHATSAPP',
    });
    bare.prisma.inboxMessage.findFirst.mockResolvedValue({
      ...staffMessage,
      externalMessageId: 'wamid.1',
    });
    const local = await inTenant(() =>
      bare.svc.reactToMessage('conv-1', 'msg-1', { emoji: '❤️' }, 'user-1'),
    );
    expect(local.providerDelivered).toBe(false);
  });

  it('rejects reacting to a deleted message and multi-word emoji', async () => {
    const { prisma, svc } = makeService();
    prisma.inboxConversation.findFirst.mockResolvedValue(websiteConv);
    prisma.inboxMessage.findFirst.mockResolvedValue({
      ...staffMessage,
      deletedAt: new Date(),
    });
    await expect(
      inTenant(() => svc.reactToMessage('conv-1', 'msg-1', { emoji: '👍' }, 'user-1')),
    ).rejects.toThrow(BadRequestException);
    await expect(
      inTenant(() => svc.reactToMessage('conv-1', 'msg-1', { emoji: 'not emoji' }, 'user-1')),
    ).rejects.toThrow(BadRequestException);
  });
});

describe('edit / delete (website only)', () => {
  it('edits own website message, stamps editedAt, publishes message-updated', async () => {
    const events = { publish: jest.fn() };
    const { prisma, svc } = makeService(mockPrisma(), undefined, events);
    prisma.inboxConversation.findFirst.mockResolvedValue(websiteConv);
    prisma.inboxMessage.findFirst
      .mockResolvedValueOnce(staffMessage)
      .mockResolvedValueOnce({ id: 'msg-1' });
    const wire = await inTenant(() =>
      svc.editMessage('conv-1', 'msg-1', { body: 'edited' }, 'user-1'),
    );
    expect(prisma.inboxMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ body: 'edited', editedAt: expect.any(Date) }),
      }),
    );
    expect(wire.body).toBe('edited');
    expect(wire.editedAt).toBeTruthy();
    expect(events.publish).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'inbox.message-updated' }),
    );
  });

  it('external channel edit/delete are honest 400s', async () => {
    const { prisma, svc } = makeService();
    prisma.inboxConversation.findFirst.mockResolvedValue({
      ...websiteConv,
      channel: 'MESSENGER',
    });
    prisma.inboxMessage.findFirst.mockResolvedValue(staffMessage);
    await expect(
      inTenant(() => svc.editMessage('conv-1', 'msg-1', { body: 'x' }, 'user-1')),
    ).rejects.toThrow(/not supported on MESSENGER/);
    await expect(
      inTenant(() => svc.deleteMessage('conv-1', 'msg-1', 'user-1')),
    ).rejects.toThrow(/not supported on MESSENGER/);
    expect(prisma.inboxMessage.update).not.toHaveBeenCalled();
  });

  it('only the author can edit/delete; delete clears body + stamps deletedAt', async () => {
    const { prisma, svc } = makeService();
    prisma.inboxConversation.findFirst.mockResolvedValue(websiteConv);
    prisma.inboxMessage.findFirst.mockResolvedValue(staffMessage);
    await expect(
      inTenant(() => svc.editMessage('conv-1', 'msg-1', { body: 'x' }, 'user-2')),
    ).rejects.toThrow(ForbiddenException);

    prisma.inboxMessage.findFirst
      .mockResolvedValueOnce(staffMessage)
      .mockResolvedValueOnce({ id: 'other' });
    const wire = await inTenant(() =>
      svc.deleteMessage('conv-1', 'msg-1', 'user-1'),
    );
    expect(prisma.inboxMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ body: '', deletedAt: expect.any(Date) }),
      }),
    );
    expect(wire.body).toBe('');
    expect(wire.deletedAt).toBeTruthy();
  });
});

describe('typing + handover', () => {
  it('typing publishes realtime and uses provider seam externally', async () => {
    const events = { publish: jest.fn() };
    const channels = { sendTyping: jest.fn().mockResolvedValue({ providerDelivered: true }) };
    const { prisma, svc } = makeService(mockPrisma(), channels, events);
    prisma.inboxConversation.findFirst.mockResolvedValue({
      id: 'conv-1',
      channel: 'WHATSAPP',
    });
    const result = await inTenant(() =>
      svc.sendTyping('conv-1', { typing: true }, 'user-1'),
    );
    expect(channels.sendTyping).toHaveBeenCalled();
    expect(result.providerDelivered).toBe(true);
    expect(events.publish).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'inbox.typing', typing: true }),
    );
  });

  it('handover: internal assign works on website; provider pass is 400 there', async () => {
    const { prisma, svc } = makeService();
    prisma.inboxConversation.findFirst.mockResolvedValue({
      id: 'conv-1',
      channel: 'WEBSITE',
    });
    const assigned = await inTenant(() =>
      svc.handoverConversation('conv-1', { assignedToUserId: 'user-2' }, 'user-1'),
    );
    expect(assigned.assignedToUserId).toBe('user-2');
    await expect(
      inTenant(() =>
        svc.handoverConversation('conv-1', { action: 'pass', targetAppId: 'app-1' }, 'user-1'),
      ),
    ).rejects.toThrow(/not supported on website/);
  });

  it('handover: external pass goes through the seam', async () => {
    const channels = {
      handover: jest.fn().mockResolvedValue({}),
      audit: jest.fn().mockResolvedValue(undefined),
    };
    const { prisma, svc } = makeService(mockPrisma(), channels);
    prisma.inboxConversation.findFirst.mockResolvedValue({
      id: 'conv-1',
      channel: 'MESSENGER',
    });
    const result = await inTenant(() =>
      svc.handoverConversation('conv-1', { action: 'pass', targetAppId: 'app-9' }, 'user-1'),
    );
    expect(channels.handover).toHaveBeenCalledWith(
      'conv-1',
      'pass',
      'app-9',
      'user-1',
    );
    expect(result.providerDelivered).toBe(true);
  });
});

describe('quick replies + template postMessage', () => {
  it('stores quickReplies in metadata', async () => {
    const { prisma, svc } = makeService();
    prisma.inboxConversation.findFirst.mockResolvedValue({
      id: 'conv-1',
      channel: 'WEBSITE',
      connectionId: 'conn-1',
      firstResponseAt: null,
      assignedToUserId: null,
    });
    await inTenant(() =>
      svc.postMessage(
        'conv-1',
        { direction: 'OUTBOUND', body: 'Pick one', quickReplies: [' Price ', 'Price', 'Delivery'] },
        'user-1',
      ),
    );
    expect(prisma.inboxMessage.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          metadata: expect.objectContaining({ quickReplies: ['Price', 'Delivery'] }),
        }),
      }),
    );
  });

  it('template is WhatsApp-only and can stand alone without body', async () => {
    const { prisma, svc } = makeService();
    prisma.inboxConversation.findFirst.mockResolvedValue({
      id: 'conv-1',
      channel: 'WEBSITE',
      connectionId: 'conn-1',
      firstResponseAt: null,
    });
    await expect(
      inTenant(() =>
        svc.postMessage('conv-1', {
          direction: 'OUTBOUND',
          template: { name: 'order_update', language: 'en' },
        }),
      ),
    ).rejects.toThrow(/WhatsApp-only/);

    prisma.inboxConversation.findFirst.mockResolvedValue({
      id: 'conv-1',
      channel: 'WHATSAPP',
      connectionId: 'conn-1',
      firstResponseAt: new Date(),
      assignedToUserId: 'user-1',
    });
    await inTenant(() =>
      svc.postMessage('conv-1', {
        direction: 'OUTBOUND',
        template: { name: 'order_update', language: 'en', parameters: ['#42'] },
      }),
    );
    expect(prisma.inboxMessage.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'QUEUED',
          metadata: expect.objectContaining({
            template: { name: 'order_update', language: 'en', parameters: ['#42'] },
          }),
        }),
      }),
    );
  });

  it('parseQuickReplies / parseTemplate validate caps', () => {
    expect(parseQuickReplies(undefined)).toBeNull();
    expect(() => parseQuickReplies(Array(14).fill('x').map((v, i) => `${v}${i}`))).toThrow(
      BadRequestException,
    );
    expect(() => parseTemplate({ name: 'x' })).toThrow(BadRequestException);
    expect(contentMetadata({ quickReplies: ['A'] })).toEqual({ quickReplies: ['A'] });
  });
});

describe('maybeAutoReply', () => {
  const rule = {
    id: 'rule-1',
    triggerKeywords: ['price', 'dam'],
    replyBody: 'Prices are on the product page.',
    channel: null,
    isEnabled: true,
  };

  function autoSetup() {
    const { prisma, svc } = makeService();
    prisma.inboxAutoReplyRule.findMany.mockResolvedValue([rule]);
    prisma.inboxMessage.findMany.mockResolvedValue([]);
    prisma.inboxConversation.findFirst.mockResolvedValue({
      id: 'conv-1',
      channel: 'WEBSITE',
      connectionId: 'conn-1',
      firstResponseAt: null,
      assignedToUserId: null,
    });
    return { prisma, svc };
  }

  it('sends the tenant-configured reply on keyword match, stamped with rule id', async () => {
    const { prisma, svc } = autoSetup();
    const result = await inTenant(() =>
      svc.maybeAutoReply('conv-1', 'What is the PRICE please?', 'WEBSITE'),
    );
    expect(result).toEqual(
      expect.objectContaining({ sent: true, ruleId: 'rule-1', messageId: expect.any(String) }),
    );
    expect(prisma.inboxMessage.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          direction: 'OUTBOUND',
          body: rule.replyBody,
          metadata: expect.objectContaining({ autoReplyRuleId: 'rule-1' }),
        }),
      }),
    );
  });

  it('no match / cooldown / disconnected never throw into ingest', async () => {
    const { prisma, svc } = autoSetup();
    expect(
      await inTenant(() => svc.maybeAutoReply('conv-1', 'hello there', 'WEBSITE')),
    ).toEqual({ sent: false, reason: 'no-match' });

    prisma.inboxMessage.findMany.mockResolvedValue([
      { createdAt: new Date(), metadata: { autoReplyRuleId: 'rule-1' } },
    ]);
    expect(
      await inTenant(() => svc.maybeAutoReply('conv-1', 'price?', 'WEBSITE')),
    ).toEqual(expect.objectContaining({ sent: false, reason: 'cooldown' }));

    prisma.inboxMessage.findMany.mockResolvedValue([]);
    prisma.inboxChannelConnection.findFirst.mockResolvedValue(null);
    const failed = await inTenant(() =>
      svc.maybeAutoReply('conv-1', 'price?', 'WEBSITE'),
    );
    expect(failed.sent).toBe(false);
    expect(failed.reason).toBeTruthy();
  });
});

describe('attachment kinds file/sticker/location/contact', () => {
  it('parses file + sticker with mime/size guardrails', () => {
    expect(
      parseAttachment({
        kind: 'file',
        url: '/media/invoice.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 1024,
        name: 'invoice.pdf',
      }),
    ).toEqual(expect.objectContaining({ kind: 'file', name: 'invoice.pdf' }));
    expect(() =>
      parseAttachment({
        kind: 'file',
        url: '/media/x.exe',
        mimeType: 'application/x-msdownload',
      }),
    ).toThrow(BadRequestException);
    expect(() =>
      parseAttachment({
        kind: 'file',
        url: '/media/big.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 17 * 1024 * 1024,
      }),
    ).toThrow(/too large/);
    expect(
      parseAttachment({ kind: 'sticker', url: '/media/s.webp', mimeType: 'image/webp' }),
    ).toEqual(expect.objectContaining({ kind: 'sticker' }));
    expect(() =>
      parseAttachment({ kind: 'sticker', url: '/media/s.gif', mimeType: 'image/gif' }),
    ).toThrow(BadRequestException);
  });

  it('parses location + contact structured payloads, rejects bad ones', () => {
    expect(
      parseAttachment({ kind: 'location', latitude: 23.81, longitude: 90.41, name: 'Shop' }),
    ).toEqual(expect.objectContaining({ kind: 'location', latitude: 23.81 }));
    expect(() =>
      parseAttachment({ kind: 'location', latitude: 123, longitude: 90 }),
    ).toThrow(BadRequestException);
    expect(
      parseAttachment({
        kind: 'contact',
        contact: { name: 'Ayesha', phone: '+8801711111111' },
      }),
    ).toEqual(
      expect.objectContaining({
        kind: 'contact',
        contact: expect.objectContaining({ name: 'Ayesha' }),
      }),
    );
    expect(() => parseAttachment({ kind: 'contact', contact: { name: 'A' } })).toThrow(
      BadRequestException,
    );
    expect(richPreview({ attachment: { kind: 'location', name: 'Shop' } })).toBe(
      'Location · Shop',
    );
    // Provider placeholder body never leaks into the list preview
    expect(
      richPreview({ body: '[image]', attachment: { kind: 'image', url: '/x' } }),
    ).toBe('Photo');
    expect(richPreview({ body: '[video]' })).toBe('');
  });

  it('chat-media classifies documents and checks PDF magic bytes', () => {
    expect(classifyChatMedia('application/pdf')).toBe('file');
    expect(classifyChatMedia('image/webp')).toBe('image');
    const pdf = Buffer.from('%PDF-1.7 fake');
    expect(
      validateChatMediaFile({ buffer: pdf, mimetype: 'application/pdf', size: pdf.length }),
    ).toBe('file');
    expect(() =>
      validateChatMediaFile({
        buffer: Buffer.from('not a pdf'),
        mimetype: 'application/pdf',
        size: 9,
      }),
    ).toThrow(/Invalid file signature/);
    const webp = Buffer.concat([
      Buffer.from('RIFF'),
      Buffer.from([0, 0, 0, 0]),
      Buffer.from('WEBP'),
    ]);
    expect(
      validateChatMediaFile({
        buffer: webp,
        mimetype: 'image/webp',
        size: webp.length,
        kind: 'sticker',
      }),
    ).toBe('sticker');
  });
});

describe('realtimeMessage wire', () => {
  it('carries reactions/editedAt/deletedAt/quickReplies/template; deleted hides content', () => {
    const wire = realtimeMessage({
      id: 'msg-1',
      conversationId: 'conv-1',
      direction: 'OUTBOUND',
      body: 'secret',
      status: 'SENT',
      editedAt: new Date('2026-12-10T10:00:00Z'),
      deletedAt: new Date('2026-12-10T11:00:00Z'),
      reactions: [
        { emoji: '👍', actorType: 'STAFF', actorKey: 'user-1', actorUserId: 'user-1' },
      ],
      metadata: {
        quickReplies: ['Yes'],
        template: { name: 'order_update', language: 'en' },
        attachment: { kind: 'image', url: '/x.png' },
      },
      createdAt: new Date('2026-12-10T09:00:00Z'),
    });
    expect(wire.body).toBe('');
    expect(wire.attachment).toBeNull();
    expect(wire.editedAt).toBe('2026-12-10T10:00:00.000Z');
    expect(wire.deletedAt).toBe('2026-12-10T11:00:00.000Z');
    expect(wire.reactions).toHaveLength(1);
    expect(wire.quickReplies).toEqual(['Yes']);
    expect(wire.template?.name).toBe('order_update');
  });
});

describe('read receipts', () => {
  it('markCustomerRead stamps monotonically and publishes inbox.read', async () => {
    const events = { publish: jest.fn() };
    const { prisma, svc } = makeService(mockPrisma(), undefined, events);
    prisma.inboxConversation.findFirst.mockResolvedValue({
      id: 'conv-1',
      channel: 'WEBSITE',
      customerReadThroughAt: null,
    });
    const at = new Date('2026-12-10T12:00:00Z');
    const result = await inTenant(() => svc.markCustomerRead('conv-1', at));
    expect(result.customerReadThroughAt).toBe(at.toISOString());
    expect(prisma.inboxConversation.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { customerReadThroughAt: at } }),
    );
    expect(events.publish).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'inbox.read', actor: 'visitor' }),
    );
  });
});
