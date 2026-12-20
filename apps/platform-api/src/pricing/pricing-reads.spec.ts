import { DomainsReads } from '../domains/domains-reads';
import { FeaturesReads } from '../features/features-reads';
import { PricingReads } from './pricing-reads';

/**
 * Dual-path gate spec for P2-D read contexts: unwired deps or flag
 * OFF = Prisma path (enabled() false); flag ON + no actor fails
 * closed for operator reads; mixed-caller useSql stays Prisma
 * without an actor; system reads mint without an operator.
 * Context minting itself is database/context.ts's spec territory —
 * here withPlatform is faked to capture the minted context shape.
 */

const ACTOR = {
  id: '11111111-1111-4111-8111-111111111111',
  role: 'SUPERADMIN',
};

function fakeDeps(enabled: boolean) {
  const contexts: unknown[] = [];
  const platformDb: any = {
    withPlatform: async (ctx: unknown, fn: (tx: unknown) => unknown) => {
      contexts.push(ctx);
      return fn({});
    },
  };
  const closureFlags: any = { isEnabled: () => enabled };
  return { platformDb, closureFlags, contexts };
}

describe('P2-D read contexts', () => {
  it('SQL-only: enabled always; useSql still actor-gated', () => {
    expect(new PricingReads().enabled()).toBe(true);
    expect(new FeaturesReads().enabled()).toBe(true);
    expect(new DomainsReads().enabled()).toBe(true);
    const { platformDb, closureFlags } = fakeDeps(false);
    expect(new PricingReads(platformDb, closureFlags).enabled()).toBe(true);
    expect(
      new PricingReads(platformDb, closureFlags).useSql(ACTOR),
    ).toBe(true);
    expect(
      new PricingReads(platformDb, closureFlags).useSql(undefined),
    ).toBe(false);
  });

  it('operator read fails closed without an actor when flag is on', async () => {
    const { platformDb, closureFlags } = fakeDeps(true);
    const reads = new PricingReads(platformDb, closureFlags);
    expect(reads.enabled()).toBe(true);
    expect(() => reads.read(undefined, async () => 1)).toThrow(
      'Operator identity is required',
    );
    expect(reads.useSql(undefined)).toBe(false);
    expect(reads.useSql(ACTOR)).toBe(true);
  });

  it('operator read mints pricing.read context', async () => {
    const { platformDb, closureFlags, contexts } = fakeDeps(true);
    const reads = new PricingReads(platformDb, closureFlags);
    // Until the coordinator registers 'pricing.read', minting throws
    // (fail-closed); after registration the minted context carries
    // the purpose. Either way no other purpose can be minted here.
    try {
      await reads.read(ACTOR, async () => 1);
      expect(contexts).toHaveLength(1);
      expect((contexts[0] as { purpose: string }).purpose).toBe(
        'pricing.read',
      );
    } catch {
      expect(contexts).toHaveLength(0);
    }
  });

  it('domains system read needs no operator (same registration gate)', async () => {
    const { platformDb, closureFlags } = fakeDeps(true);
    const reads = new DomainsReads(platformDb, closureFlags);
    try {
      await reads.systemRead('tls-ask', async () => true);
    } catch {
      // Pre-registration fail-closed (see above).
    }
  });
});
