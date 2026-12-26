import type { Plan, PlanVersion } from '../types';

/**
 * Plan catalogue guards (console P0, 2026-12-27). Pure so the
 * rules are unit-tested without rendering the page; the Rust
 * API enforces the same signup-default rule server-side.
 */

/** Synthetic/test plans stay out of the main list: inactive plans, and
 *  clearly-marked test/demo plans priced at ৳1 or less. A real ৳0/৳1
 *  public plan is NOT hidden — price alone is not proof of test data. */
export function isArchivedOrTestPlan(plan: Plan): boolean {
  if (!plan.isActive) return true;
  const marked = /\b(test|synthetic|demo|sample|seed)\b/i.test(
    `${plan.slug} ${plan.name}`,
  );
  const version = plan.currentVersion ?? plan.versions[0] ?? null;
  const price = version ? Number(version.price) : Number.NaN;
  return marked && Number.isFinite(price) && price <= 1;
}

/** An inactive (or archived-version) plan can never be signup default. */
export function signupDefaultBlockReason(
  plan: Plan,
  version: PlanVersion,
): string | null {
  if (!plan.isActive) {
    return 'Activate the plan before making it the signup default.';
  }
  if (version.archivedAt) {
    return 'This version is archived and cannot be the signup default.';
  }
  return null;
}

/** True when any version of the plan is the signup default. */
export function isSignupDefaultPlan(plan: Plan): boolean {
  return plan.versions.some((version) => version.isDefault);
}

/**
 * Why Archive is unavailable for this plan, or null when it may
 * be archived. Archiving the signup-default plan would leave
 * new signups with no version to provision onto — the operator
 * must move the default first. Already-archived plans get
 * Restore instead of Archive (see planCardAction).
 */
export function archiveBlockReason(plan: Plan): string | null {
  if (!plan.isActive) return 'This plan is already archived.';
  if (isSignupDefaultPlan(plan)) {
    return 'Signup-default plan — set another version as the signup default before archiving.';
  }
  return null;
}

/** The lifecycle action a plan card offers. */
export function planCardAction(plan: Plan): 'archive' | 'restore' {
  return plan.isActive ? 'archive' : 'restore';
}
