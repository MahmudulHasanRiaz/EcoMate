import {
  InboxClaimOutboxDrizzleRepository,
  inboxSendDoneKeys,
  inboxSendPartRecords,
  normalizeInboxSendParts,
  INBOX_CLAIM_LEASE_SECONDS,
} from '../inbox-claim-outbox-drizzle.repository';

/**
 * Packet37-A inbox claim core (Boss D1-D8 all A, flag OFF):
 * D1 lease 120s, D3 Go parts shape {index,externalId}+key,
 * key-exact resume, conditional claim SQL. Golden embedded-PG
 * concurrency: packet37a-inbox-claim-core.golden.spec.ts.
 */
describe('packet37-A inbox claim core', () => {
  it('lease is 120s (D1, Go parity)', () => {
    expect(INBOX_CLAIM_LEASE_SECONDS).toBe(120);
  });

  it('normalize: legacy strings + records -> sorted deduped records', () => {
    expect(
      normalizeInboxSendParts([
        { index: 2, externalId: 'ext-2', key: 'text:0' },
        'attachment',
        { index: 2, externalId: 'ext-2b', key: 'text:0' },
        { index: -1, externalId: 'bad' },
      ]),
    ).toEqual([
      { index: 1, externalId: '', key: 'attachment' },
      { index: 2, externalId: 'ext-2b', key: 'text:0' },
    ]);
  });

  it('doneKeys: legacy + keyed records; index-only Go records never skip', () => {
    expect(
      inboxSendDoneKeys({
        send: {
          parts: [
            'attachment',
            { index: 1, externalId: 'e1', key: 'catalog:0' },
            { index: 2, externalId: 'go-e2' },
          ],
        },
      }),
    ).toEqual(new Set(['attachment', 'catalog:0']));
    expect(inboxSendDoneKeys({})).toEqual(new Set());
    expect(inboxSendDoneKeys({ send: { parts: 'nope' } })).toEqual(new Set());
  });

  it('partRecords: keyed records kept with externalId, Go index-only dropped', () => {
    expect(
      inboxSendPartRecords({
        send: {
          parts: [
            { index: 0, externalId: 'e0', key: 'attachment' },
            { index: 1, externalId: 'go-e1' },
          ],
        },
      }),
    ).toEqual([{ index: 0, externalId: 'e0', key: 'attachment' }]);
  });

  it('claim SQL: conditional QUEUED+OUTBOUND+no-live-foreign-lease, tenant-scoped', async () => {
    const message = {
      tenantId: 't', id: 'm1', conversationId: 'c1', direction: 'OUTBOUND',
      body: 'hi', senderUserId: 'u1', replyToMessageId: null,
      quotedBody: null, quotedDirection: null, quotedSenderLabel: null,
      externalMessageId: null, status: 'QUEUED', attempts: 0,
      lastError: null, metadata: {}, mediaStatus: 'ACTIVE',
      mediaExpiredAt: null, editedAt: null, deletedAt: null,
      createdAt: new Date(), updatedAt: new Date(),
    };
    const conversation = {
      tenantId: 't', id: 'c1', connectionId: 'conn', channel: 'WHATSAPP',
      externalThreadId: 'th', customerId: null, customerName: null,
      customerPhone: null, status: 'OPEN', assignedToUserId: null,
      unreadCount: 0, lastMessageAt: null, lastMessagePreview: null,
      firstResponseAt: null, resolvedAt: null, customerReadThroughAt: null,
      staffReadThroughAt: null, createdAt: new Date(), updatedAt: new Date(),
    };
    const calls: Array<[string, unknown[]]> = [];
    const query = jest.fn(async (text: string, params: unknown[]) => {
      calls.push([text, params]);
      if (text.includes('dbNow')) return [{ dbNow: new Date() }];
      if (text.startsWith('SELECT') && text.includes('InboxMessage')) return [message];
      if (text.includes('InboxConversation')) return [conversation];
      return [{ id: 'm1' }];
    });
    const repo = new InboxClaimOutboxDrizzleRepository({
      withTenant: async (_t: string, fn: never) =>
        (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
    } as never);
    const result = await repo.claimSend(
      '11111111-1111-4111-8111-111111111111', 'm1', 'node:owner',
    );
    expect(result.outcome).toBe('claimed');
    const update = calls.find(([t]) => t.startsWith('UPDATE'));
    expect(update?.[0]).toMatch(/tenant_id = \$1/);
    expect(update?.[0]).toMatch(/status = 'QUEUED'/);
    expect(update?.[0]).toMatch(/direction = 'OUTBOUND'/);
    // Packet53-D: NOT LIVE_CLAIM with no same-owner
    // exemption (was claimOwner <> $4 pre-p53); $4 is now
    // the Packet50-D attempts budget.
    expect(update?.[0]).toMatch(/AND NOT \(/);
    expect(update?.[0]).not.toMatch(/claimOwner' <>/);
    expect(update?.[0]).not.toMatch(/accessTokenEnc/);
    expect(update?.[1][3]).toBe(5);
    const stamp = JSON.parse(String(update?.[1][2]));
    const leaseMs = Date.parse(stamp.claimUntil) - Date.parse(stamp.updatedAt);
    expect(leaseMs).toBe(120_000);
  });

  it('recordPartProgress SQL: owner-fenced, DB-clock lease extend, records patch', async () => {
    const calls: Array<[string, unknown[]]> = [];
    const query = jest.fn(async (text: string, params: unknown[]) => {
      calls.push([text, params]);
      return [{ id: 'm1' }];
    });
    const repo = new InboxClaimOutboxDrizzleRepository({
      withTenant: async (_t: string, fn: never) =>
        (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
    } as never);
    await expect(
      repo.recordPartProgress(
        '11111111-1111-4111-8111-111111111111', 'm1', 'node:owner',
        [{ index: 0, externalId: 'e0', key: 'attachment' }], 'e0',
      ),
    ).resolves.toBe(true);
    const [text, params] = calls[0];
    expect(text).toMatch(/tenant_id = \$1/);
    expect(text).toMatch(/claimOwner' = \$3/);
    expect(text).toMatch(/make_interval\(secs => \$6\)/);
    expect(params[5]).toBe(120);
    expect(JSON.parse(String(params[4]))).toEqual({
      parts: [{ index: 0, externalId: 'e0', key: 'attachment' }],
    });
  });
});
