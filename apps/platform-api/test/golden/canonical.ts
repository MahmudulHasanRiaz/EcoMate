/**
 * Canonical JSON comparison for golden equivalence (PLAN-v3 §5):
 * object keys sorted recursively, Dates -> ISO strings, BigInt -> tagged
 * string (JSON.stringify would throw), undefined object values dropped
 * (JSON semantics). Array order is significant — ordering is part of the
 * contract being proven. Zero diff required; any diff throws with the
 * first differing lines so a failure is diagnosable from CI output alone.
 */
export function canonicalize(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'bigint') return `bigint:${value.toString()}`;
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonicalize(v);
    }
    return out;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value), null, 2);
}

/** Throws with a line diff unless old/new canonical JSON are identical. */
export function assertZeroDiff(label: string, oldShape: unknown, newShape: unknown): void {
  const a = canonicalJson(oldShape);
  const b = canonicalJson(newShape);
  if (a === b) return;
  const aLines = a.split('\n');
  const bLines = b.split('\n');
  const diffs: string[] = [];
  for (let i = 0; i < Math.max(aLines.length, bLines.length) && diffs.length < 20; i++) {
    if (aLines[i] !== bLines[i]) {
      diffs.push(`  line ${i + 1}:\n    old: ${aLines[i] ?? '<missing>'}\n    new: ${bLines[i] ?? '<missing>'}`);
    }
  }
  throw new Error(
    `Golden diff in "${label}" (old-shape vs Drizzle-path):\n${diffs.join('\n')}\n` +
      `--- old ---\n${a}\n--- new ---\n${b}`,
  );
}
