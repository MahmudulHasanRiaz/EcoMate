import type { PlatformTx } from '../database';
import {
  NON_SECRET_SETTING_KEYS,
  nonSecretSettingValue,
  upsertNonSecretSetting,
} from './settings.drizzle';

function fakeTx(responses: Array<Array<Record<string, unknown>>>) {
  const calls: Array<{ text: string; params: unknown[] }> = [];
  const queue = [...responses];
  const tx = {
    query: async (text: string, params: readonly unknown[] = []) => {
      calls.push({ text, params: [...params] });
      return queue.shift() ?? [];
    },
  };
  return { tx: tx as unknown as PlatformTx, calls };
}

describe('settings.drizzle secret rule', () => {
  it('allowlist contains no secret-bearing key', () => {
    for (const secretKey of [
      'smtp',
      'sms_gateway',
      'oauth',
      'shopify_oauth',
      'inbox_channel_apps',
      'marketing_attribution_apps',
      'ad_tracking',
      'own_tracking',
      'domains',
    ]) {
      expect(NON_SECRET_SETTING_KEYS.has(secretKey)).toBe(false);
    }
  });

  it('refuses a secret key before any query runs', async () => {
    const { tx, calls } = fakeTx([]);
    await expect(nonSecretSettingValue(tx, 'smtp')).rejects.toThrow(
      'not allowlisted',
    );
    await expect(nonSecretSettingValue(tx, 'ad_tracking')).rejects.toThrow(
      'not allowlisted',
    );
    expect(calls).toHaveLength(0);
  });

  it('allowlisted value + absent -> null parity', async () => {
    const a = fakeTx([[{ value: { enabled: true, message: 'hi' } }]]);
    await expect(nonSecretSettingValue(a.tx, 'maintenance')).resolves.toEqual(
      { enabled: true, message: 'hi' },
    );
    const b = fakeTx([[]]);
    await expect(nonSecretSettingValue(b.tx, 'tax')).resolves.toBeNull();
    const c = fakeTx([[{ value: '{"ratePercent":5}' }]]);
    await expect(nonSecretSettingValue(c.tx, 'tax')).resolves.toEqual({
      ratePercent: 5,
    });
  });
});

describe('settings.drizzle writes secret rule (P4-D)', () => {
  it('upserts an allowlisted key with JSON + updatedAt bound', async () => {
    const { tx, calls } = fakeTx([[]]);
    await upsertNonSecretSetting(
      tx, 'maintenance', { enabled: true, message: 'hi' },
      new Date('2026-12-17T10:00:00.000Z'),
    );
    expect(calls[0].text).toContain('ON CONFLICT (key) DO UPDATE');
    expect(calls[0].params).toEqual([
      'maintenance',
      '{"enabled":true,"message":"hi"}',
      '2026-12-17T10:00:00.000',
    ]);
  });

  it('refuses secret keys before any query runs', async () => {
    const { tx, calls } = fakeTx([]);
    for (const key of ['smtp', 'sms_gateway', 'oauth', 'ad_tracking', 'domains']) {
      await expect(
        upsertNonSecretSetting(tx, key, { secret: 'x' }, new Date()),
      ).rejects.toThrow('not allowlisted');
    }
    expect(calls).toHaveLength(0);
  });
});
