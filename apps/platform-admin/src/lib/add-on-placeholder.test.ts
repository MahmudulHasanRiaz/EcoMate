import { describe, expect, it } from 'vitest';
import {
  isPlaceholderPricedAddOn,
  placeholderPricedAddOnIds,
} from './add-on-placeholder';
import type { AddOn } from '../types';

function addOn(patch: Partial<AddOn>): AddOn {
  return {
    id: patch.id ?? 'a1',
    slug: 'x',
    name: 'X',
    description: 'Real, specific copy about this module.',
    price: 499,
    currency: 'BDT',
    interval: 'MONTHLY',
    features: [],
    limits: {},
    isActive: true,
    isPublic: true,
    sortOrder: 0,
    createdAt: '',
    updatedAt: '',
    ...patch,
  } as AddOn;
}

describe('placeholder-priced add-on heuristic', () => {
  it('flags flat 149 with empty or template description', () => {
    expect(
      isPlaceholderPricedAddOn(addOn({ price: 149, description: '' })),
    ).toBe(true);
    expect(
      isPlaceholderPricedAddOn(
        addOn({ price: '149', description: 'Unlock this feature for your store.' }),
      ),
    ).toBe(true);
  });

  it('never flags on price alone or description alone', () => {
    expect(
      isPlaceholderPricedAddOn(
        addOn({ price: 149, description: 'Courier booking with live tracking.' }),
      ),
    ).toBe(false);
    expect(
      isPlaceholderPricedAddOn(addOn({ price: 499, description: '' })),
    ).toBe(false);
    expect(
      isPlaceholderPricedAddOn(
        addOn({ price: 149, interval: 'YEARLY', description: '' }),
      ),
    ).toBe(false);
    expect(
      isPlaceholderPricedAddOn(
        addOn({ price: 149, currency: 'USD', description: '' }),
      ),
    ).toBe(false);
  });

  it('flags duplicated seed descriptions across the catalogue', () => {
    const seed = 'Powerful tools to grow your business faster.';
    const catalogue = [
      addOn({ id: '1', price: 149, description: seed }),
      addOn({ id: '2', price: 149, description: seed }),
      addOn({ id: '3', price: 149, description: seed }),
      addOn({ id: '4', price: 149, description: 'Unique real copy.' }),
      addOn({ id: '5', price: 299, description: seed }),
    ];
    expect([...placeholderPricedAddOnIds(catalogue)].sort()).toEqual([
      '1',
      '2',
      '3',
    ]);
  });
});
