import type { PlatformTx } from '../database';
import { domainConfigSettingValue } from './domain-config.drizzle';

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
