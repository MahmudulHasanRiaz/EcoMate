import type { PlatformTx } from '../database';
import {
  domainConfigSettingValue,
  upsertDomainConfigSetting,
} from './domain-config.drizzle';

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

describe('config.drizzle domains setting', () => {
  it('binds the domains key, value/null parity', async () => {
    const a = fakeTx([[{ value: { primaryDomain: 'ecomate.bd' } }]]);
    await expect(domainConfigSettingValue(a.tx)).resolves.toEqual({
      primaryDomain: 'ecomate.bd',
    });
    expect(a.calls[0].params).toEqual(['domains']);
    const b = fakeTx([[]]);
    await expect(domainConfigSettingValue(b.tx)).resolves.toBeNull();
  });
});

describe('config.drizzle writes (P4-D)', () => {
  it('upserts only the fixed domains key', async () => {
    const { tx, calls } = fakeTx([[]]);
    await upsertDomainConfigSetting(
      tx, { primaryDomain: 'ecomate.bd' },
      new Date('2026-12-17T10:00:00.000Z'),
    );
    expect(calls[0].text).toContain("VALUES ('domains', $1::jsonb, $2)");
    expect(calls[0].params).toEqual([
      '{"primaryDomain":"ecomate.bd"}',
      '2026-12-17T10:00:00.000',
    ]);
  });
});
