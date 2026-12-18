import { createHash } from 'node:crypto';

/**
 * Canonical comparison for DEC-27 shadow/soak dual-runs (packet33-A).
 *
 * Compares the Prisma-path result (live truth) with the Drizzle-path
 * result for the same read closure and reports structural diffs
 * WITHOUT ever emitting a raw value: every diff entry carries only a
 * path, a kind, the two type tags and truncated SHA-256 hashes of the
 * canonical forms. Tenant ids, names, emails, ciphertexts, tokens —
 * none can reach a log line through this module, because no code path
 * here serialises a leaf value into an output string. (Object KEYS do
 * appear in paths; a key that is not a short identifier — i.e. could
 * be user data used as a map key — is hashed instead, see pathSegment.)
 *
 * Canonicalisation is deliberately strict by default: bigint 5 and
 * "5", Decimal "1.50" and string "1.50", Date and its ISO string are
 * DIFFERENT, because a representation change at flip time is a real
 * behavioural diff a caller can observe. A closure whose two paths are
 * known (and Boss-approved) to differ only in representation opts in
 * per-closure via CompareOptions; the soak then proves everything
 * else is zero-diff. Array order is significant (list order is
 * customer-visible); there is no unordered mode.
 */

export interface CompareOptions {
  /** Equate bigint 5 with string "5" (node-pg int8 vs Prisma BigInt). */
  bigintAsString?: boolean;
  /** Equate Decimal/BigNumber with its plain string form. */
  decimalAsString?: boolean;
  /** Equate Date with its ISO-8601 string form. */
  dateAsIsoString?: boolean;
  /** Max diff entries captured (default 50); counting continues. */
  maxDiffEntries?: number;
  /** Max canonical nodes visited before truncating (default 100_000). */
  maxNodes?: number;
}

export type DiffKind =
  | 'missing-in-drizzle'
  | 'missing-in-prisma'
  | 'type'
  | 'value'
  | 'length';

export interface ShadowDiffEntry {
  /** e.g. "$.data[3].name"; non-identifier keys are hashed. */
  path: string;
  kind: DiffKind;
  prismaType: string;
  drizzleType: string;
  /** Truncated SHA-256 of the canonical subtree; never the value. */
  prismaHash?: string;
  drizzleHash?: string;
}

export interface CompareResult {
  equal: boolean;
  /** Total diffs found (may exceed diffs.length when capped). */
  diffCount: number;
  diffs: readonly ShadowDiffEntry[];
  /** True when maxDiffEntries or maxNodes cut capture short. */
  truncated: boolean;
  /** Whole-result canonical hashes, for sampled diff capture. */
  prismaHash: string;
  drizzleHash: string;
}

const DEFAULT_MAX_DIFF_ENTRIES = 50;
const DEFAULT_MAX_NODES = 100_000;
const HASH_HEX_CHARS = 16;

/** Truncated SHA-256 hex. One-way; safe for PII/secret-bearing input. */
export function hashCanonical(canonicalJson: string): string {
  return createHash('sha256')
    .update(canonicalJson)
    .digest('hex')
    .slice(0, HASH_HEX_CHARS);
}

/** Hash an opaque identifier (tenant id) for logs/metrics labels. */
export function hashIdentifier(id: string): string {
  return hashCanonical(`id:${id}`);
}

export type Canonical =
  | null
  | boolean
  | number
  | string
  | Canonical[]
  | { [key: string]: Canonical };

function isDecimalLike(value: object): boolean {
  const v = value as Record<string, unknown>;
  // decimal.js / Prisma.Decimal instances and bignumber.js (DEC-13).
  return (
    v._isBigNumber === true ||
    (typeof v.toFixed === 'function' &&
      typeof v.s === 'number' &&
      typeof v.e === 'number' &&
      Array.isArray(v.d))
  );
}

/** "1.500" -> "1.5", "-0.00" -> "0", "100" -> "100" (numeric equality). */
function normalizeDecimalString(raw: string): string {
  if (!/^-?\d+(\.\d+)?$/.test(raw)) return raw; // exponent forms: as-is
  const negative = raw.startsWith('-');
  const [int, frac = ''] = raw.replace('-', '').split('.');
  const intNorm = int.replace(/^0+(?=\d)/, '');
  const fracNorm = frac.replace(/0+$/, '');
  const body = fracNorm ? `${intNorm}.${fracNorm}` : intNorm;
  return negative && body !== '0' ? `-${body}` : body;
}

export function canonicalize(
  value: unknown,
  options: CompareOptions = {},
  seen: WeakSet<object> = new WeakSet(),
): Canonical {
  if (value === null) return null;
  if (value === undefined) return { $undefined: true };
  switch (typeof value) {
    case 'boolean':
    case 'string':
      return value;
    case 'number':
      if (Number.isNaN(value)) return { $number: 'NaN' };
      if (!Number.isFinite(value))
        return { $number: value > 0 ? 'Infinity' : '-Infinity' };
      return value === 0 ? 0 : value; // -0 == 0, as in JSON
    case 'bigint':
      return options.bigintAsString
        ? value.toString()
        : { $bigint: value.toString() };
    case 'function':
    case 'symbol':
      return { $type: typeof value };
    case 'object':
      break;
    default:
      return { $type: typeof value };
  }

  if (value instanceof Date) {
    const iso = Number.isNaN(value.getTime())
      ? 'Invalid Date'
      : value.toISOString();
    return options.dateAsIsoString ? iso : { $date: iso };
  }
  if (value instanceof Uint8Array) {
    // Bytes (ciphertext, hashes) are hashed, never copied out.
    return {
      $bytes: createHash('sha256').update(value).digest('hex').slice(0, 16),
      length: value.length,
    };
  }
  if (isDecimalLike(value)) {
    const normalized = normalizeDecimalString(String(value));
    return options.decimalAsString
      ? normalized
      : { $decimal: normalized };
  }
  if (seen.has(value)) return { $circular: true };
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => canonicalize(item, options, seen));
    }
    const out: { [key: string]: Canonical } = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalize(
        (value as Record<string, unknown>)[key],
        options,
        seen,
      );
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function typeTag(canonical: Canonical): string {
  if (canonical === null) return 'null';
  if (Array.isArray(canonical)) return 'array';
  if (typeof canonical === 'object') {
    for (const marker of [
      '$undefined',
      '$bigint',
      '$date',
      '$decimal',
      '$bytes',
      '$number',
      '$circular',
      '$type',
    ]) {
      if (marker in canonical) return marker.slice(1);
    }
    return 'object';
  }
  return typeof canonical;
}

const IDENTIFIER_KEY = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;

/** Field names pass through; anything else (possible user data) hashes. */
function pathSegment(key: string): string {
  return IDENTIFIER_KEY.test(key) ? `.${key}` : `[#${hashCanonical(key)}]`;
}

interface DiffState {
  entries: ShadowDiffEntry[];
  count: number;
  nodes: number;
  truncated: boolean;
  maxEntries: number;
  maxNodes: number;
}

function record(
  state: DiffState,
  entry: ShadowDiffEntry,
): void {
  state.count += 1;
  if (state.entries.length < state.maxEntries) {
    state.entries.push(entry);
  } else {
    state.truncated = true;
  }
}

function diffInto(
  prisma: Canonical,
  drizzle: Canonical,
  path: string,
  state: DiffState,
): void {
  state.nodes += 1;
  if (state.nodes > state.maxNodes) {
    state.truncated = true;
    return;
  }
  if (prisma === drizzle) return; // identical scalars / null

  const prismaType = typeTag(prisma);
  const drizzleType = typeTag(drizzle);
  // Marker objects ($date/$decimal/$bigint/$bytes/...) are leaves:
  // equal canonical JSON means equal, no structural recursion.
  if (
    prismaType !== 'object' &&
    drizzleType !== 'object' &&
    !Array.isArray(prisma) &&
    !Array.isArray(drizzle) &&
    JSON.stringify(prisma) === JSON.stringify(drizzle)
  ) {
    return;
  }
  // Hashes are computed only for recorded diffs, never per node:
  // stringifying every subtree would make list compares quadratic.
  const hashed = (kind: DiffKind): ShadowDiffEntry => ({
    path,
    kind,
    prismaType,
    drizzleType,
    prismaHash: hashCanonical(JSON.stringify(prisma)),
    drizzleHash: hashCanonical(JSON.stringify(drizzle)),
  });

  if (Array.isArray(prisma) && Array.isArray(drizzle)) {
    if (prisma.length !== drizzle.length) record(state, hashed('length'));
    const shared = Math.min(prisma.length, drizzle.length);
    for (let i = 0; i < shared; i += 1) {
      diffInto(prisma[i], drizzle[i], `${path}[${i}]`, state);
    }
    return;
  }

  if (
    prismaType === 'object' &&
    drizzleType === 'object' &&
    !Array.isArray(prisma) &&
    !Array.isArray(drizzle)
  ) {
    const prismaObj = prisma as { [key: string]: Canonical };
    const drizzleObj = drizzle as { [key: string]: Canonical };
    const keys = new Set([...Object.keys(prismaObj), ...Object.keys(drizzleObj)]);
    for (const key of [...keys].sort()) {
      const childPath = path + pathSegment(key);
      if (!(key in drizzleObj)) {
        record(state, {
          path: childPath,
          kind: 'missing-in-drizzle',
          prismaType: typeTag(prismaObj[key]),
          drizzleType: 'missing',
          prismaHash: hashCanonical(JSON.stringify(prismaObj[key])),
        });
      } else if (!(key in prismaObj)) {
        record(state, {
          path: childPath,
          kind: 'missing-in-prisma',
          prismaType: 'missing',
          drizzleType: typeTag(drizzleObj[key]),
          drizzleHash: hashCanonical(JSON.stringify(drizzleObj[key])),
        });
      } else {
        diffInto(prismaObj[key], drizzleObj[key], childPath, state);
      }
    }
    return;
  }

  record(state, hashed(prismaType === drizzleType ? 'value' : 'type'));
}

/**
 * Compare a Prisma-path result with a Drizzle-path result. Pure and
 * total: any JS value on either side yields a CompareResult, never a
 * throw (a comparator crash must not become a shadow-path error that
 * masks the real diff signal).
 */
export function compareResults(
  prismaResult: unknown,
  drizzleResult: unknown,
  options: CompareOptions = {},
): CompareResult {
  return compareCanonicalPrisma(
    canonicalize(prismaResult, options),
    drizzleResult,
    options,
  );
}

/**
 * Compare a Prisma result canonicalised EARLIER (packet40-B snapshot)
 * with a Drizzle result. runRead() canonicalises the live result
 * synchronously before returning it, so caller-side enrichment that
 * mutates the returned rows (products availableStock/strip, order
 * transforms) can never race the detached shadow compare and invent
 * diffs. The canonical form is a fresh plain-data copy; no raw value
 * is retained beyond it.
 */
export function compareCanonicalPrisma(
  prismaCanonical: Canonical,
  drizzleResult: unknown,
  options: CompareOptions = {},
): CompareResult {
  const drizzleCanonical = canonicalize(drizzleResult, options);
  const state: DiffState = {
    entries: [],
    count: 0,
    nodes: 0,
    truncated: false,
    maxEntries: options.maxDiffEntries ?? DEFAULT_MAX_DIFF_ENTRIES,
    maxNodes: options.maxNodes ?? DEFAULT_MAX_NODES,
  };
  diffInto(prismaCanonical, drizzleCanonical, '$', state);
  return {
    equal: state.count === 0 && !state.truncated,
    diffCount: state.count,
    diffs: state.entries,
    truncated: state.truncated,
    prismaHash: hashCanonical(JSON.stringify(prismaCanonical)),
    drizzleHash: hashCanonical(JSON.stringify(drizzleCanonical)),
  };
}
