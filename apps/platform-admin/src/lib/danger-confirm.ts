/**
 * Typed confirmation for tenant danger-zone actions (console
 * P0, 2026-12-27): Cancel subscription and Delete tenant sit in
 * an isolated danger zone and require typing the tenant slug —
 * a stray click beside routine actions can no longer cancel or
 * delete a tenant. Matching is exact after trimming; slugs are
 * lowercase by construction, so no case folding (typing the
 * wrong tenant's slug must never match).
 */
export function typedConfirmMatches(typed: string, expected: string): boolean {
  const want = expected.trim();
  return want !== '' && typed.trim() === want;
}
