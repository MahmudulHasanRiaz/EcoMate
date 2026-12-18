import { formatDecimal2 } from '../order-sms-exactly-once-drizzle.repository';

/** Packet29-E unit: exact money formatting (no float path). */
describe('packet29e formatDecimal2', () => {
  it.each([
    ['0', '0.00'], ['0.1', '0.10'], ['10.10', '10.10'],
    ['99999999.99', '99999999.99'], ['1.005', '1.01'],
    ['1.994', '1.99'], ['1.999', '2.00'], ['-5.5', '-5.50'],
    ['-0.001', '0.00'], ['0007.5', '7.50'],
    ['123456789012345678.90', '123456789012345678.90'],
  ])('%s -> %s', (input, expected) => {
    expect(formatDecimal2(input)).toBe(expected);
  });
  it('rejects non-decimal', () => {
    expect(() => formatDecimal2('1e3')).toThrow();
    expect(() => formatDecimal2('')).toThrow();
  });
});
