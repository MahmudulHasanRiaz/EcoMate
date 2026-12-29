import { describe, expect, it } from 'vitest';
import {
  cacheNamespaceParams,
  purgeTag,
  scopedCacheTags,
} from '../cache-identity';

const a = {
  tenantScope: 't-1',
  websiteId: 'w-a',
  templateId: 'classic',
  templateVersion: '1',
};
const b = { ...a, websiteId: 'w-b', templateId: 'essential' };

describe('website cache identity', () => {
  it('never collides across websites or templates', () => {
    expect(cacheNamespaceParams(a)).not.toBe(cacheNamespaceParams(b));
    expect(cacheNamespaceParams(a)).toContain('__website=w-a');
    expect(cacheNamespaceParams(b)).toContain('__template=essential%401');
    expect(scopedCacheTags(a, 'config')).toEqual([
      't:t-1:config',
      't:t-1:w:w-a:config',
      't:t-1:w:w-a:tpl:classic@1:config',
    ]);
    expect(scopedCacheTags(b, 'config')).not.toContain(
      't:t-1:w:w-a:config',
    );
  });

  it('never falls back to a tenant-only identity', () => {
    // The tenant-only key was the isolation hole: first warm
    // won for every website of the tenant.
    expect(cacheNamespaceParams({ tenantScope: 't-1' })).toBe(
      '__tenant=t-1&__website=unresolved&__template=classic%40unversioned',
    );
    expect(scopedCacheTags({ tenantScope: 't-1' }, 'products')).toEqual([
      't:t-1:products',
      't:t-1:w:unresolved:products',
      't:t-1:w:unresolved:tpl:classic@unversioned:products',
    ]);
    // Unresolved verdicts are host-scoped by api-server, so
    // website A and B hosts still never share an entry.
    const hostA = { tenantScope: 't-1', websiteId: 'host:a.example.com' };
    const hostB = { tenantScope: 't-1', websiteId: 'host:b.example.com' };
    expect(cacheNamespaceParams(hostA)).not.toBe(cacheNamespaceParams(hostB));
  });

  it('A/B warm order never cross-serves (both orders)', () => {
    // Simulate the Next Data Cache: key = namespaced URL,
    // first warm wins for that key.
    const warm = (order: Array<[string, typeof a]>) => {
      const cache = new Map<string, string>();
      const served: Record<string, string> = {};
      for (const [label, identity] of order) {
        const key = `/system-settings/storefront?${cacheNamespaceParams(identity)}`;
        if (!cache.has(key)) cache.set(key, `config-of-${label}`);
        served[label] = cache.get(key)!;
      }
      return served;
    };
    expect(warm([['a', a], ['b', b]])).toEqual({
      a: 'config-of-a',
      b: 'config-of-b',
    });
    expect(warm([['b', b], ['a', a]])).toEqual({
      a: 'config-of-a',
      b: 'config-of-b',
    });
    // Same website, template change: no stale-template serve.
    const aFood = { ...a, templateId: 'food' };
    expect(warm([['a', a], ['b', aFood]])).toEqual({
      a: 'config-of-a',
      b: 'config-of-b',
    });
  });

  it('resolved Classic default namespace is identical to before', () => {
    expect(
      cacheNamespaceParams({
        tenantScope: 't-1',
        websiteId: 'w-a',
        templateId: 'classic',
      }),
    ).toBe('__tenant=t-1&__website=w-a&__template=classic%40unversioned');
    expect(scopedCacheTags(a, 'config')).toEqual([
      't:t-1:config',
      't:t-1:w:w-a:config',
      't:t-1:w:w-a:tpl:classic@1:config',
    ]);
  });

  it('purge narrows to website/template and rejects foreign scope', () => {
    const allowed = ['products', 'config'];
    expect(purgeTag('config', 't-1', allowed)).toBe('t:t-1:config');
    expect(purgeTag('config', 't-1', allowed, 'w-b')).toBe(
      't:t-1:w:w-b:config',
    );
    expect(
      purgeTag('config', 't-1', allowed, 'w-b', 'essential@1'),
    ).toBe('t:t-1:w:w-b:tpl:essential@1:config');
    expect(purgeTag('t:t-1:w:w-a:config', 't-1', allowed, 'w-b')).toBeNull();
    expect(purgeTag('t:t-2:w:w-b:config', 't-1', allowed, 'w-b')).toBeNull();
    expect(purgeTag('orders', 't-1', allowed, 'w-b')).toBeNull();
  });
});
