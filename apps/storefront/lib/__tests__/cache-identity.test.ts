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

  it('keeps legacy tenant-only identity without a website', () => {
    expect(cacheNamespaceParams({ tenantScope: 't-1' })).toBe(
      '__tenant=t-1',
    );
    expect(scopedCacheTags({ tenantScope: 't-1' }, 'products')).toEqual([
      't:t-1:products',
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
