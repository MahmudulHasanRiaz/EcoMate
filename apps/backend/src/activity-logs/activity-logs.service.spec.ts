import {
  categorizePath,
  sanitizeMetadata,
  summarize,
} from './activity-logs.service';

describe('activity log recording helpers', () => {
  it('redacts sensitive keys and caps strings', () => {
    const out = sanitizeMetadata({
      password: 'x',
      apiKey: 'y',
      price: 500,
      name: 'a'.repeat(300),
      nested: { token: 'z', ok: 1 },
    })!;
    expect(out.password).toBe('[redacted]');
    expect(out.apiKey).toBe('[redacted]');
    expect(out.price).toBe(500);
    expect(String(out.name).length).toBeLessThan(210);
    expect((out.nested as any).token).toBe('[redacted]');
  });

  it('summarizes order status change', () => {
    const s = summarize('PATCH', '/api/orders/123e4567-e89b-12d3-a456-426614174000/status', {
      status: 'Delivered',
    });
    expect(s.category).toBe('Orders');
    expect(s.summary).toContain('status → Delivered');
    expect(s.entityId).toContain('123e4567');
  });

  it('categorizes settings and products', () => {
    expect(categorizePath('/api/system-settings/general')).toBe('Settings');
    expect(categorizePath('/api/products/1')).toBe('Products');
    expect(categorizePath('/api/unknown-thing')).toBe('Admin');
  });

  it('returns null metadata for non-objects', () => {
    expect(sanitizeMetadata(null)).toBeNull();
    expect(sanitizeMetadata([1, 2])).toBeNull();
  });
});
