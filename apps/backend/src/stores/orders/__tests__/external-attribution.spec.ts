import {
  attributionIdentifierKeys,
  extractExternalAttribution,
} from '../external-attribution';

describe('extractExternalAttribution', () => {
  it('reads the custom-bridge attribution object', () => {
    expect(
      extractExternalAttribution({
        attribution: { fbp: 'fb.1.2', ttclid: 'tt1', utm_source: 'meta', junk: 'x' },
      }),
    ).toEqual({ fbp: 'fb.1.2', ttclid: 'tt1', utmSource: 'meta' });
  });

  it('reads Woo meta_data with _ecomate_ prefixes', () => {
    expect(
      extractExternalAttribution({
        meta_data: [
          { key: '_ecomate_fbc', value: 'fb.1.click' },
          { key: '_ecomate_gclid', value: 'g1' },
          { key: '_billing_foo', value: 'no' },
        ],
      }),
    ).toEqual({ fbc: 'fb.1.click', gclid: 'g1' });
  });

  it('reads Shopify note_attributes; explicit object wins over lists', () => {
    expect(
      extractExternalAttribution({
        attribution: { fbp: 'explicit' },
        note_attributes: [
          { name: 'fbp', value: 'list' },
          { name: 'session_id', value: 's1' },
        ],
      }),
    ).toEqual({ fbp: 'explicit', sessionId: 's1' });
  });

  it('returns null when nothing usable arrived (no intake unit)', () => {
    expect(extractExternalAttribution({})).toBeNull();
    expect(extractExternalAttribution({ attribution: { fbp: '  ' } })).toBeNull();
    expect(attributionIdentifierKeys(null)).toEqual([]);
  });
});
