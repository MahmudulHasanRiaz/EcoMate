import { BadRequestException } from '@nestjs/common';
import { DEPENDENCY_MAP } from '@ecomate/shared-types';

/**
 * Dependency-closure enforcement for feature grants.
 *
 * The catalogue declares prerequisites per feature (DEPENDENCY_MAP, derived
 * from FEATURES — the single source of truth). A grant that includes a
 * feature without its prerequisites is broken in both directions: the
 * tenant runtime's FeatureGuard checks only the single gated key, so the
 * child surface would work without the parent ever being bought, and the
 * parent surface the child builds on is missing.
 *
 * Rules enforced here:
 *  - Plan definitions must be dependency-closed (a plan is a standalone
 *    bundle; there is nothing else to satisfy a prerequisite).
 *  - An add-on definition may carry a child whose parent lives in the
 *    plan (the normal micro add-on shape), so closure for add-ons is
 *    enforced at ATTACH time against everything the tenant already holds.
 *  - The registry payload (effectiveTenantFeatures) prunes any feature
 *    whose prerequisites are not in the effective set, so a legacy or
 *    hand-edited grant can never leak a child without its parent.
 *
 * The '*' wildcard satisfies every prerequisite (it is the all-features
 * marker honoured by every feature check).
 */

function asKeySet(keys: Iterable<string> | null | undefined): Set<string> {
  return new Set(keys ?? []);
}

/**
 * Transitive prerequisites of `features` that are NOT present in `held`
 * (defaults to `features` itself). Returns sorted missing keys.
 */
export function missingFeatureDependencies(
  features: Iterable<string> | null | undefined,
  held?: Iterable<string> | null,
): string[] {
  const featureList = [...(features ?? [])];
  const heldSet = asKeySet(held ?? featureList);
  if (heldSet.has('*') || featureList.includes('*')) return [];
  const missing = new Set<string>();
  const visited = new Set<string>();
  const queue = [...featureList];
  while (queue.length > 0) {
    const key = queue.pop() as string;
    if (visited.has(key)) continue;
    visited.add(key);
    for (const dep of DEPENDENCY_MAP[key] ?? []) {
      if (!heldSet.has(dep)) missing.add(dep);
      // Walk through missing deps too: their own prerequisites are also
      // required before the child can work.
      queue.push(dep);
    }
  }
  return [...missing].sort();
}

/** Reject a standalone feature set (plan) that is not dependency-closed. */
export function assertFeatureDependencyClosure(
  features: string[] | undefined | null,
  context: string,
): void {
  if (!features || features.length === 0) return;
  const missing = missingFeatureDependencies(features);
  if (missing.length > 0) {
    throw new BadRequestException(
      `${context} is missing required feature dependencies: ${missing.join(', ')}. ` +
        'Add the prerequisite feature(s) or remove the feature(s) that need them.',
    );
  }
}

/**
 * Reject attaching an add-on whose features' prerequisites the tenant does
 * not already hold (plan + active add-ons + unlocks + this add-on itself).
 */
export function assertAttachDependencies(
  addOnFeatures: string[] | null | undefined,
  heldFeatures: Iterable<string>,
): void {
  const features = addOnFeatures ?? [];
  if (features.length === 0) return;
  const held = new Set([...heldFeatures, ...features]);
  const missing = missingFeatureDependencies(features, held);
  if (missing.length > 0) {
    throw new BadRequestException(
      `This add-on requires feature(s) the tenant does not have: ${missing.join(', ')}. ` +
        'Attach the prerequisite add-on (or a plan that includes it) first.',
    );
  }
}

/**
 * Drop every feature whose prerequisites are not in the set, transitively
 * (dropping a parent can orphan its children). Order is preserved; '*'
 * keeps everything. Unknown keys have no declared dependencies and pass
 * through (known-key validation happens at write time).
 */
export function pruneToDependencyClosure(features: string[]): string[] {
  if (features.includes('*')) return [...features];
  let current = [...features];
  for (;;) {
    const held = new Set(current);
    const next = current.filter((key) =>
      (DEPENDENCY_MAP[key] ?? []).every((dep) => held.has(dep)),
    );
    if (next.length === current.length) return next;
    current = next;
  }
}
