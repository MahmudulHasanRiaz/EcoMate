import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * No-hardcoding tripwire (design §4.6): margin/buffer values live in
 * CommercialConfig and are read through `getEffectiveConfig(at)` — the
 * single read path. This test is a TRIPWIRE, not proof: it catches the
 * obvious accident (a literal 30% margin or a direct assignment in a
 * pricing module) so it fails loudly in CI instead of silently
 * under-pricing a plan. It does not — and cannot — prove no value is
 * hardcoded anywhere; the review checklist (§4.6.3) is the other half.
 *
 * What it forbids, in non-spec files under src/pricing/:
 * - Decimal-fraction literals for the P1/P2/P3 defaults (0.30 / 0.10 /
 *   0.05). Percentages in this codebase are whole numbers (30 = 30%);
 *   a fraction literal here is almost certainly a hardcoded margin or
 *   buffer. (The seed file sets the bootstrap values by design and
 *   lives in prisma/seed.ts, outside this scan.)
 * - Direct assignments to the margin/buffer fields
 *   (`minimumMarginPct = …`). Values arrive via DTO → service input →
 *   CommercialConfig row; an assignment in module code is a hardcoded
 *   override. Comparisons (`===`) and object properties (`field:`)
 *   are NOT assignments and are allowed.
 *
 * Specs are excluded: fixtures use obviously-fake values (margin 99%)
 * and assert the bounds, which is the point of the tests.
 */
const PRICING_DIR = path.resolve(__dirname);

const FORBIDDEN_FRACTION = /\b0\.(30|10|05)\b/;
const DIRECT_ASSIGNMENT =
  /\b(minimumMarginPct|safetyBufferPct|tierMarginPct|absoluteMarginFloorPct)\s*=(?!=)/;

function pricingFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...pricingFiles(full));
    else if (entry.isFile() && full.endsWith('.ts') && !full.endsWith('.spec.ts')) {
      out.push(full);
    }
  }
  return out.sort();
}

describe('no-hardcoded-pricing-params (design §4.6 tripwire)', () => {
  it('finds no hardcoded margin/buffer literals or assignments in src/pricing/', () => {
    const files = pricingFiles(PRICING_DIR);
    // Guard against a broken glob silently passing: the scan must see
    // real modules (floor-engine, commercial-config, rate-card, …).
    expect(files.length).toBeGreaterThan(5);

    const violations: string[] = [];
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      const lines = text.split('\n');
      lines.forEach((line, index) => {
        const fraction = line.match(FORBIDDEN_FRACTION);
        if (fraction) {
          violations.push(
            `${path.relative(PRICING_DIR, file)}:${index + 1}: ` +
              `hardcoded fraction literal "${fraction[0]}" — margins/buffers live in CommercialConfig, read via getEffectiveConfig`,
          );
        }
        const assignment = line.match(DIRECT_ASSIGNMENT);
        if (assignment) {
          violations.push(
            `${path.relative(PRICING_DIR, file)}:${index + 1}: ` +
              `direct assignment to "${assignment[1]}" — margin/buffer values come from CommercialConfig, never module code`,
          );
        }
      });
    }
    expect(violations).toEqual([]);
  });
});
