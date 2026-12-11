import {
  ORDER_REF_RE,
  extractOrderReference,
  isOrderReference,
} from './packing-scan';

describe('packing-scan', () => {
  describe('ORDER_REF_RE', () => {
    it('matches ORD- and RTN- references, case-insensitively', () => {
      expect(ORDER_REF_RE.test('ORD-261129-0001')).toBe(true);
      expect(ORDER_REF_RE.test('rtn-261129-0001')).toBe(true);
      expect(ORDER_REF_RE.test('SKU-001')).toBe(false);
      expect(ORDER_REF_RE.test('ORD-261129-001')).toBe(false);
    });
  });

  describe('extractOrderReference', () => {
    it('returns a plain order id upper-cased', () => {
      expect(extractOrderReference('ord-261129-0001')).toBe('ORD-261129-0001');
    });

    it('extracts the id from a storefront order URL path', () => {
      expect(
        extractOrderReference('https://www.avelto.bd/orders/ORD-261021-0023'),
      ).toBe('ORD-261021-0023');
    });

    it('extracts the id from a query param', () => {
      expect(
        extractOrderReference('https://shop.example/order?id=ORD-261021-0023'),
      ).toBe('ORD-261021-0023');
    });

    it('returns null for a product SKU', () => {
      expect(extractOrderReference('SKU-001')).toBeNull();
    });

    it('returns null for an empty or non-URL value', () => {
      expect(extractOrderReference('')).toBeNull();
      expect(extractOrderReference('not a url')).toBeNull();
    });
  });

  describe('isOrderReference', () => {
    it('is true for order ids and URLs, false for SKUs', () => {
      expect(isOrderReference('ORD-261129-0001')).toBe(true);
      expect(
        isOrderReference('https://shop.example/orders/ORD-261129-0001'),
      ).toBe(true);
      expect(isOrderReference('SKU-001')).toBe(false);
    });
  });
});
