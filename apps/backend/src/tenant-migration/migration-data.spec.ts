import {
  chunkCount,
  chunkSha256,
  collapseDelta,
  decodeBundle,
  deltaKey,
  encodeBundle,
  mergeSlug,
  missingChunkIndexes,
  rewriteCopyBodyTenant,
  rewriteCopyLineTenant,
} from './migration-data';

describe('migration data plane (pure)', () => {
  it('bundle round-trips table + file segments byte-exact', () => {
    const segments = [
      { kind: 'table' as const, name: 'Product', body: Buffer.from('1\t\\N\ta\\tb\n') },
      { kind: 'file' as const, name: 'tenants/x/a.jpg', body: Buffer.from([0, 1, 2, 255]) },
      { kind: 'table' as const, name: 'Empty', body: Buffer.alloc(0) },
    ];
    expect(decodeBundle(encodeBundle(segments))).toEqual(segments);
  });

  it('bundle rejects truncation', () => {
    const buf = encodeBundle([
      { kind: 'table', name: 'T', body: Buffer.from('x\n') },
    ]);
    expect(() => decodeBundle(buf.subarray(0, buf.length - 1))).toThrow(
      /truncated/,
    );
  });

  it('tenant rewrite stamps target tenant, preserves secrets', () => {
    const line = 'id1\tsrc-tenant\tsecret-value\t\\N';
    expect(
      rewriteCopyLineTenant(line, ['id', 'tenant_id', 'apiKey', 'note'], 'dst'),
    ).toBe('id1\tdst\tsecret-value\t\\N');
    expect(() =>
      rewriteCopyLineTenant('a\tb', ['id', 'tenant_id', 'x'], 'dst'),
    ).toThrow(/fields/);
  });

  it('body rewrite counts rows, empty body stays empty', () => {
    const { body, rows } = rewriteCopyBodyTenant(
      Buffer.from('1\tsrc\n2\tsrc\n'),
      ['id', 'tenant_id'],
      'dst',
    );
    expect(rows).toBe(2);
    expect(body.toString()).toBe('1\tdst\n2\tdst\n');
    expect(rewriteCopyBodyTenant(Buffer.alloc(0), ['id'], 'dst').rows).toBe(0);
  });

  it('chunk resume bitmap', () => {
    expect(chunkCount(0, 8)).toBe(0);
    expect(chunkCount(17, 8)).toBe(3);
    expect(missingChunkIndexes(17, 8, new Set([0, 2]))).toEqual([1]);
    expect(chunkSha256(Buffer.from('abc'))).toHaveLength(64);
  });

  it('delta collapse: latest wins, delete is tombstone', () => {
    const rows = new Map([[deltaKey('Product', ['1']), '1\tnew']]);
    const out = collapseDelta(
      [
        { table: 'Product', op: 'I', pk: ['1'] },
        { table: 'Product', op: 'U', pk: ['1'] },
        { table: 'Product', op: 'I', pk: ['2'] },
        { table: 'Product', op: 'D', pk: ['2'] },
      ],
      rows,
    );
    expect(out).toEqual([
      { table: 'Product', op: 'U', pk: ['1'], row: '1\tnew' },
      { table: 'Product', op: 'D', pk: ['2'], row: null },
    ]);
  });

  it('merge slug suffixes', () => {
    expect(mergeSlug('shoe', new Set())).toBe('shoe');
    expect(mergeSlug('shoe', new Set(['shoe', 'shoe-2']))).toBe('shoe-3');
  });
});
