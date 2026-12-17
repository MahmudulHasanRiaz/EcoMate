/**
 * Platform closure-flag registry (PLATFORM-INFRA-DESIGN §6, D3/D4).
 *
 * Per-app copy of the backend shape with the PLATFORM_DRIZZLE_* env
 * prefix, so a backend closure name and a platform closure name can
 * never collide in the shared compose/portainer env. No tenant-cohort
 * dimension: platform has no tenant cohort, a flip is all-operators
 * after staging soak.
 *
 * One flag per conversion unit — the tx/call closure, never per-file
 * or per-query. Adding a closure = one entry here + its env
 * pass-throughs (PLATFORM_DRIZZLE_CLOSURE_<KEY>, and the key in
 * PLATFORM_DRIZZLE_CLOSURES) in docker-compose.yml, .env.example,
 * apps/platform-api/.env.example and portainer/portainer-stack.json,
 * in the same change (change-completeness). Deleting a closure's
 * Prisma path (L3) removes its entry, flag check and env
 * pass-throughs together.
 *
 * Drift-check counts platform closures separately — never merged into
 * the backend number (design §6).
 */
export interface ClosureDefinition {
  /** Named owner of the flip decision. */
  owner: string;
  /** Conversion packet that owns this closure, once cut. */
  packetId?: string;
  /** What the closure covers; reads/writes split only at closure grain. */
  description: string;
  /** Closures that must also be enabled for this one to take effect. */
  requires?: readonly string[];
  /** Expiry: tied to L3 Prisma-path deletion for this closure. */
  expiry: string;
}

/**
 * Known platform closures. Keys are `<module>.<closure>` lower-case
 * dot paths; the env override name derives mechanically
 * (leads.reads -> PLATFORM_DRIZZLE_CLOSURE_LEADS_READS). Unknown keys
 * never enable anything: throw in dev/test, warn + fail-to-Prisma in
 * production.
 */
export const PLATFORM_CLOSURE_REGISTRY = {
  'leads.reads': {
    owner: 'drizzle-migration',
    description:
      'Leads module read closures (list/detail/assignees/export rows) ' +
      'served by Drizzle instead of Prisma (platform pilot, design §9.2).',
    expiry: 'Remove with the leads Prisma read path at L3.',
  },
} as const satisfies Record<string, ClosureDefinition>;

/** Backend-shape alias for mechanical parity with the backend facade. */
export const CLOSURE_REGISTRY = PLATFORM_CLOSURE_REGISTRY;

export type PlatformClosureKey = keyof typeof PLATFORM_CLOSURE_REGISTRY;
export type ClosureKey = PlatformClosureKey;

/** `<segment>.<segment>[.<segment>...]`, lower-case, hyphen allowed. */
export const CLOSURE_KEY_PATTERN =
  /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;

/** leads.reads -> PLATFORM_DRIZZLE_CLOSURE_LEADS_READS */
export function closureOverrideEnvName(key: string): string {
  return `PLATFORM_DRIZZLE_CLOSURE_${key
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')}`;
}
