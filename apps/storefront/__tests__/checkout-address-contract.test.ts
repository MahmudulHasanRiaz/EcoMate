import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Contract: backend order-create reads shippingAddress.fullAddress.
// Guest and logged-in share this payload builder; sending only
// addressLine made every checkout fail address validation.
describe('checkout address payload contract', () => {
  it('sends fullAddress alongside addressLine', () => {
    const src = readFileSync(join(__dirname, '../components/checkout/useCheckoutEngine.ts'), 'utf8');
    expect(src).toContain('shippingAddress: { district, thana, addressLine, fullAddress: addressLine }');
  });
});
