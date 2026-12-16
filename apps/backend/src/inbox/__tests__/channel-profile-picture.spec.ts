import { ChannelProfilePictureService } from '../channel-profile-picture.service';

const apps = {
  stored: true,
  meta: {
    enabled: true, appId: 'app', appSecret: 'secret', configId: 'cfg',
    verifyToken: 'v', graphVersion: 'v23.0',
  },
  whatsapp: { enabled: true, configId: 'wa' },
  tiktok: { enabled: true, clientId: 'tt', clientSecret: null, authUrl: 'https://www.tiktok.com/v2/auth/authorize/' },
} as never;

function harness() {
  const prisma = {
    inboxChannelConnection: {
      update: jest.fn(async () => ({})),
      findMany: jest.fn(async () => []),
    },
    salesChannelEntity: { updateMany: jest.fn(async () => ({ count: 1 })) },
  };
  const svc = new ChannelProfilePictureService(
    prisma as never,
    { getApps: jest.fn(async () => apps) } as never,
    { decrypt: jest.fn(() => 'page-token') } as never,
  );
  return { prisma, svc };
}

const connected = {
  id: 'conn-1',
  channel: 'MESSENGER',
  status: 'CONNECTED',
  externalAccountId: 'page-1',
  accessTokenEnc: 'enc',
  salesChannelEntityId: 'entity-1',
  metadata: {},
};

describe('ChannelProfilePictureService backfill', () => {
  it('already-connected account without picture: fetches, stores metadata, mirrors entity logo', async () => {
    const { prisma, svc } = harness();
    global.fetch = jest.fn(async () => ({
      ok: true, status: 200,
      json: async () => ({ picture: { data: { url: 'https://cdn.example/zammam.jpg' } } }),
    })) as never;
    const pictures = await svc.backfill([connected], apps);
    expect(pictures.get('conn-1')).toBe('https://cdn.example/zammam.jpg');
    expect(prisma.inboxChannelConnection.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'conn-1' },
        data: {
          metadata: expect.objectContaining({
            profilePictureUrl: 'https://cdn.example/zammam.jpg',
          }),
        },
      }),
    );
    // Entity logo only when empty or previous provider picture.
    expect(prisma.salesChannelEntity.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'entity-1',
        OR: [{ logoUrl: null }, { logoUrl: '' }],
      },
      data: { logoUrl: 'https://cdn.example/zammam.jpg' },
    });
  });

  it('fresh picture is not refetched; disconnected/website skipped', async () => {
    const { svc } = harness();
    global.fetch = jest.fn(async () => {
      throw new Error('must not fetch');
    }) as never;
    const pictures = await svc.backfill(
      [
        {
          ...connected,
          metadata: {
            profilePictureUrl: 'https://cdn.example/fresh.jpg',
            profilePictureFetchedAt: new Date().toISOString(),
          },
        },
        { ...connected, id: 'conn-2', status: 'DISCONNECTED' },
        { ...connected, id: 'conn-3', channel: 'WEBSITE' },
      ],
      apps,
    );
    expect(pictures.get('conn-1')).toBe('https://cdn.example/fresh.jpg');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('provider failure leaves letter avatar and throttles retry', async () => {
    const { prisma, svc } = harness();
    global.fetch = jest.fn(async () => ({
      ok: false, status: 400,
      json: async () => ({ error: { message: 'nope' } }),
    })) as never;
    const first = await svc.backfill([connected], apps);
    expect(first.has('conn-1')).toBe(false);
    await svc.backfill([connected], apps);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(prisma.inboxChannelConnection.update).not.toHaveBeenCalled();
  });
});
