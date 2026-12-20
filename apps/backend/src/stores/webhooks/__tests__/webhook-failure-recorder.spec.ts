/**
 * G-08/G-09 skip recorder — visible IGNORED rows in B's
 * `StoreWebhookFailure` table (landed: `deliveryKey @unique`). The
 * recorder stays defensive: it must no-op (never throw) when the
 * delegate is absent (e.g. a stale generated client).
 */
import { buildSkipDeliveryKey, recordWebhookSkip } from '../webhook-failure-recorder';

function fakeRepo(queryImpl?: jest.Mock) {
  const query = queryImpl ?? jest.fn().mockResolvedValue([]);
  return {
    query,
    write: async (_t: string, fn: any) => fn({ query }),
  } as any;
}

describe('buildSkipDeliveryKey', () => {
  it('builds a deterministic store+reason+day bucket key', () => {
    expect(buildSkipDeliveryKey('store-1', 'AUTO_SYNC_DISABLED', new Date('2026-11-23T10:00:00Z'))).toBe(
      'skip:store-1:AUTO_SYNC_DISABLED:2026-11-23',
    );
    expect(
      buildSkipDeliveryKey('store-1', 'ORDER_SYNC_SCOPE_DISABLED', new Date('2026-11-23T10:00:00Z')),
    ).toBe('skip:store-1:ORDER_SYNC_SCOPE_DISABLED:2026-11-23');
    expect(
      buildSkipDeliveryKey('store-1', 'PRODUCT_SYNC_SCOPE_DISABLED', new Date('2026-11-23T10:00:00Z')),
    ).toBe('skip:store-1:PRODUCT_SYNC_SCOPE_DISABLED:2026-11-23');
    expect(
      buildSkipDeliveryKey('store-1', 'PRODUCT_SYNC_DIRECTION_DISABLED', new Date('2026-11-23T10:00:00Z')),
    ).toBe('skip:store-1:PRODUCT_SYNC_DIRECTION_DISABLED:2026-11-23');
  });

  it('defaults the bucket to today (UTC date)', () => {
    const key = buildSkipDeliveryKey('store-1', 'AUTO_SYNC_DISABLED');
    expect(key).toMatch(/^skip:store-1:AUTO_SYNC_DISABLED:\d{4}-\d{2}-\d{2}$/);
  });
});

describe('recordWebhookSkip', () => {
  it('upserts by the real deliveryKey with reason + IGNORED status', async () => {
    const repo = fakeRepo();
    const ok = await recordWebhookSkip(repo, {
      tenantId: 'tenant-1',
      storeId: 'store-1',
      deliveryKey: 'abc123',
      topic: 'order.created',
      reason: 'AUTO_SYNC_DISABLED',
    });
    expect(ok).toBe(true);
    expect(repo.query).toHaveBeenCalledTimes(1);
    const [sql, params] = repo.query.mock.calls[0];
    expect(sql).toContain('ON CONFLICT ("deliveryKey")');
    expect(sql).toContain('occurrences = "StoreWebhookFailure".occurrences + 1');
    expect(params).toEqual(
      expect.arrayContaining([
        'tenant-1',
        'store-1',
        'abc123',
        'order.created',
        'AUTO_SYNC_DISABLED',
        'IGNORED',
      ]),
    );
  });

  it('uses the day-bucket key when no deliveryKey is available', async () => {
    const repo = fakeRepo();
    const ok = await recordWebhookSkip(repo, {
      tenantId: 'tenant-1',
      storeId: 'store-1',
      reason: 'ORDER_SYNC_SCOPE_DISABLED',
    });
    expect(ok).toBe(true);
    const params = repo.query.mock.calls[0][1];
    expect(params).toContainEqual(
      expect.stringMatching(
        /^skip:store-1:ORDER_SYNC_SCOPE_DISABLED:\d{4}-\d{2}-\d{2}$/,
      ),
    );
  });

  it('returns false (never throws) when the table has not landed yet', async () => {
    await expect(
      recordWebhookSkip({} as any, { storeId: 'store-1', reason: 'AUTO_SYNC_DISABLED' }),
    ).resolves.toBe(false);
    await expect(
      recordWebhookSkip(undefined, {
        storeId: 'store-1',
        reason: 'AUTO_SYNC_DISABLED',
      }),
    ).resolves.toBe(false);
    await expect(
      recordWebhookSkip(null, { storeId: 'store-1', reason: 'AUTO_SYNC_DISABLED' }),
    ).resolves.toBe(false);
  });

  it('returns false (never throws) when the upsert itself fails', async () => {
    const repo = fakeRepo(jest.fn().mockRejectedValue(new Error('db down')));
    await expect(
      recordWebhookSkip(repo, {
        tenantId: 'tenant-1',
        storeId: 'store-1',
        reason: 'AUTO_SYNC_DISABLED',
      }),
    ).resolves.toBe(false);
  });
});
