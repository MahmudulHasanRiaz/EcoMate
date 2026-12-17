import { compareResults, hashIdentifier } from '../shadow-compare';

const SENTINEL = 'SENTINEL-SECRET-DO-NOT-LEAK';

describe('compareResults canonical equality', () => {
  it('equal nested results, key order irrelevant', () => {
    const a = { data: [{ id: '1', name: 'Ops', meta: { total: 2 } }], page: 1 };
    const b = { page: 1, data: [{ meta: { total: 2 }, name: 'Ops', id: '1' }] };
    const result = compareResults(a, b);
    expect(result.equal).toBe(true);
    expect(result.diffCount).toBe(0);
    expect(result.prismaHash).toBe(result.drizzleHash);
  });

  it('array order is significant', () => {
    const result = compareResults(
      [{ id: 1 }, { id: 2 }],
      [{ id: 2 }, { id: 1 }],
    );
    expect(result.equal).toBe(false);
    expect(result.diffs.map((d) => d.path)).toContain(
      '$.[0].id'.replace('.[', '['),
    );
  });

  it('null vs undefined vs missing are distinct', () => {
    expect(compareResults({ a: null }, { a: undefined }).equal).toBe(false);
    expect(compareResults({ a: null }, {}).diffs[0].kind).toBe(
      'missing-in-drizzle',
    );
    expect(compareResults({}, { a: null }).diffs[0].kind).toBe(
      'missing-in-prisma',
    );
  });

  it('length diff recorded once plus shared-prefix diffs', () => {
    const result = compareResults([1, 2, 3], [1, 9]);
    expect(result.diffs.some((d) => d.kind === 'length')).toBe(true);
    expect(result.diffs.some((d) => d.path === '$[1]')).toBe(true);
  });

  it('Date equals Date, differs from ISO string unless opted in', () => {
    const date = new Date('2026-12-17T10:00:00.000Z');
    expect(compareResults({ at: date }, { at: new Date(date) }).equal).toBe(
      true,
    );
    expect(compareResults({ at: date }, { at: date.toISOString() }).equal).toBe(
      false,
    );
    expect(
      compareResults(
        { at: date },
        { at: date.toISOString() },
        { dateAsIsoString: true },
      ).equal,
    ).toBe(true);
  });

  it('bigint differs from string unless opted in', () => {
    expect(compareResults({ n: 5n }, { n: '5' }).equal).toBe(false);
    expect(
      compareResults({ n: 5n }, { n: '5' }, { bigintAsString: true }).equal,
    ).toBe(true);
    expect(compareResults({ n: 5n }, { n: 5n }).equal).toBe(true);
  });

  it('decimal-like values compare numerically, string only on opt-in', () => {
    // bignumber.js shape (DEC-13) without importing the lib here.
    const dec = (s: string) => ({
      _isBigNumber: true,
      toString: () => s,
    });
    expect(compareResults({ p: dec('1.50') }, { p: dec('1.5') }).equal).toBe(
      true,
    );
    expect(compareResults({ p: dec('1.50') }, { p: '1.50' }).equal).toBe(false);
    expect(
      compareResults(
        { p: dec('1.50') },
        { p: '1.5' },
        { decimalAsString: true },
      ).equal,
    ).toBe(true);
    expect(compareResults({ p: dec('-0.00') }, { p: dec('0') }).equal).toBe(
      true,
    );
  });

  it('NaN/Infinity/-0 canonicalise like JSON-plus', () => {
    expect(compareResults({ n: NaN }, { n: NaN }).equal).toBe(true);
    expect(compareResults({ n: -0 }, { n: 0 }).equal).toBe(true);
    expect(compareResults({ n: Infinity }, { n: -Infinity }).equal).toBe(false);
  });

  it('circular structures do not throw', () => {
    const a: Record<string, unknown> = { id: 1 };
    a.self = a;
    const b: Record<string, unknown> = { id: 1 };
    b.self = b;
    expect(compareResults(a, b).equal).toBe(true);
  });
});

describe('compareResults never leaks raw values', () => {
  it('diff entries carry hashes, not values', () => {
    const result = compareResults(
      { email: SENTINEL, token: SENTINEL },
      { email: 'other@example.com', token: 'x' },
    );
    expect(result.equal).toBe(false);
    const serialised = JSON.stringify(result);
    expect(serialised).not.toContain(SENTINEL);
    expect(serialised).not.toContain('other@example.com');
    for (const diff of result.diffs) {
      expect(diff.prismaHash).toMatch(/^[0-9a-f]{16}$/);
      expect(diff.drizzleHash).toMatch(/^[0-9a-f]{16}$/);
    }
  });

  it('non-identifier map keys are hashed in paths', () => {
    const result = compareResults({ [SENTINEL]: 1 }, { [SENTINEL]: 2 });
    expect(JSON.stringify(result)).not.toContain(SENTINEL);
    expect(result.diffs[0].path).toMatch(/^\$\[#[0-9a-f]{16}\]$/);
  });

  it('byte buffers are hashed, never copied', () => {
    const a = { enc: Buffer.from(SENTINEL) };
    const b = { enc: Buffer.from('different') };
    const result = compareResults(a, b);
    expect(result.equal).toBe(false);
    expect(JSON.stringify(result)).not.toContain(SENTINEL);
    expect(compareResults(a, { enc: Buffer.from(SENTINEL) }).equal).toBe(true);
  });

  it('hashIdentifier is one-way and stable', () => {
    expect(hashIdentifier('tenant-1')).toBe(hashIdentifier('tenant-1'));
    expect(hashIdentifier('tenant-1')).not.toContain('tenant-1');
  });
});

describe('compareResults caps', () => {
  it('diff entries capped, count keeps going, truncated set', () => {
    const a = Array.from({ length: 100 }, (_, i) => i);
    const b = Array.from({ length: 100 }, (_, i) => i + 1000);
    const result = compareResults(a, b, { maxDiffEntries: 5 });
    expect(result.diffs).toHaveLength(5);
    expect(result.diffCount).toBe(100);
    expect(result.truncated).toBe(true);
    expect(result.equal).toBe(false);
  });

  it('node cap truncates and can never claim equal', () => {
    const a = Array.from({ length: 1000 }, (_, i) => ({ i }));
    const result = compareResults(a, a, { maxNodes: 10 });
    expect(result.truncated).toBe(true);
    expect(result.equal).toBe(false);
  });
});
