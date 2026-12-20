import {
  CLOSURE_KEY_PATTERN,
  PLATFORM_CLOSURE_REGISTRY,
  closureOverrideEnvName,
} from './closure-flags.registry';

/**
 * ClosureFlagsService was removed with the Prisma paths (SQL-only);
 * the registry remains as the closure catalogue. These tests pin its
 * shape so a malformed entry cannot land silently.
 */
describe('platform closure registry', () => {
  it('every key matches the closure key pattern', () => {
    for (const key of Object.keys(PLATFORM_CLOSURE_REGISTRY)) {
      expect(key).toMatch(CLOSURE_KEY_PATTERN);
    }
  });

  it('every entry names an owner, description and expiry', () => {
    for (const def of Object.values(PLATFORM_CLOSURE_REGISTRY)) {
      expect(def.owner).toBeTruthy();
      expect(def.description).toBeTruthy();
      expect(def.expiry).toBeTruthy();
    }
  });

  it('derives the env override name mechanically', () => {
    expect(closureOverrideEnvName('leads.reads')).toBe(
      'PLATFORM_DRIZZLE_CLOSURE_LEADS_READS',
    );
  });
});
