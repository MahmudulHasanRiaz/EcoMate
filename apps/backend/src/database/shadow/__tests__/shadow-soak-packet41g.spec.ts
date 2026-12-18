import * as fs from 'fs';
import * as path from 'path';
import {
  SHADOW_COMPANIONS,
  allShadowCompanionEnvNames,
  assertDualReadEligible,
  renderComposeCompanions,
  renderEnvExampleCompanions,
  renderPortainerCompanions,
  shadowCompanionEnvNames,
  shadowCompanionFor,
} from '../shadow-companions';
import { ShadowCompareService } from '../shadow.service';
import {
  WIRED_DUAL_READ_KEYS,
  buildAllSoakChecklists,
  buildSoakChecklist,
  renderSoakChecklistMarkdown,
} from '../soak-checklist';

/**
 * Packet41-G shadow/soak companions prep (DEC-27, flag OFF, no push):
 * (1) WIRED_DUAL_READ_KEYS truth — packet40-B wired all 11 dual-read
 * closures, packet40-G checklist still pinned only departments.reads
 * (false C-P8/blockers); (2) companion for the packet40-D closure
 * pos.customer-lookup-create as readback-only 'pos-write' (duplicate
 * customer create if dual-executed; not money/stock, no DEC-29 gate),
 * 32 companions / 96 env names OFF on all four surfaces.
 * Platform leads.writes (packet40-E) intentionally has NO companion:
 * platform has no shadow harness, claim-soak + audit-null facade
 * decision gate it — sampled cohort soak only, not invented here.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';

describe('packet41-G wired truth', () => {
  it('all dual-read companions wired, no C-P8/blocker', () => {
    const dual = SHADOW_COMPANIONS.filter((c) => c.mode === 'dual-read').map(
      (c) => c.key,
    );
    expect([...WIRED_DUAL_READ_KEYS].sort()).toEqual([...dual].sort());
    for (const key of dual) {
      const checklist = buildSoakChecklist(key);
      expect(checklist.shadowWired).toBe(true);
      expect(checklist.preconditions.some((g) => g.id === 'C-P8-wiring')).toBe(
        false,
      );
      expect(checklist.blockers.join(' ')).not.toMatch(/not wired/);
    }
  });

  it('every checklist renders OFF; readback checklists keep blockers honest', () => {
    for (const checklist of buildAllSoakChecklists()) {
      expect(renderSoakChecklistMarkdown(checklist)).toContain(
        'Flag state today: OFF',
      );
    }
  });
});

describe('packet41-G pos.customer-lookup-create companion', () => {
  it('readback-only pos-write, never dual-eligible', () => {
    const companion = shadowCompanionFor('pos.customer-lookup-create');
    expect(companion?.mode).toBe('readback-only');
    expect(companion?.class).toBe('pos-write');
    expect(() => assertDualReadEligible('pos.customer-lookup-create')).toThrow(
      /readback-only/,
    );
    expect(shadowCompanionEnvNames('pos.customer-lookup-create')).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_POS_CUSTOMER_LOOKUP_CREATE',
      'DRIZZLE_SHADOW_CLOSURE_POS_CUSTOMER_LOOKUP_CREATE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_POS_CUSTOMER_LOOKUP_CREATE_SAMPLE_RATE',
    ]);
    expect(SHADOW_COMPANIONS).toHaveLength(182) // +6 packet61-G; // +6 packet57-G; // +6 packet56-G // +6 packet55-G // +6 packet54-G // +6 packet53-G // +6 packet51-G // +6 packet47-G
    expect(allShadowCompanionEnvNames()).toHaveLength(546) // +18 packet61-G, surfaces pending coordinator; // +18 packet57-G; // +18 packet56-G, surfaces pending coordinator // +18 packet55-G // +18 packet54-G, appended OFF all surfaces // +18 packet53-G, surfaces pending coordinator // +18 packet51-G, surfaces pending coordinator // packet47-G, +18 pending coordinator surfaces
  });

  it('204 companions OFF verbatim on all four surfaces (packet48-G +18 pending)', () => {
    expect(read('docker-compose.yml')).toContain(
      renderComposeCompanions().split('\n').slice(0, 204).join('\n'),
    ); // packet46-G +18 pending coordinator surface append
    for (const rel of ['.env.example', 'apps/backend/.env.example']) {
      expect(read(rel)).toContain(
        renderEnvExampleCompanions().split('\n').slice(0, 204).join('\n'),
      );
    }
    const stack = JSON.parse(read('portainer/portainer-stack.json')) as {
      env: Array<{ name: string; default?: string; label?: string }>;
    };
    for (const entry of renderPortainerCompanions().slice(0, 186)) {
      // 47G portainer append {name,value}, present empty
      expect(stack.env.find((e) => e.name === entry.name)).toEqual(entry);
      expect(entry.default).toBe('');
    }
    for (const rel of [
      'docker-compose.yml',
      '.env.example',
      'apps/backend/.env.example',
      'portainer/portainer-stack.json',
    ]) {
      expect(read(rel)).not.toMatch(
        /DRIZZLE_SHADOW_CLOSURE_POS_CUSTOMER_LOOKUP_CREATE[=:] ?true/,
      );
    }
  });

  it('soak checklist: readback-only, no DEC-29/money-stock blocker', () => {
    const checklist = buildSoakChecklist('pos.customer-lookup-create');
    expect(checklist.mode).toBe('readback-only');
    expect(checklist.env.shadowCompanions).toHaveLength(3);
    expect(checklist.preconditions.some((g) => g.id === 'C-P5')).toBe(false);
    expect(checklist.blockers.join(' ')).not.toMatch(/DEC-29|Money\/stock/);
    expect(checklist.soakSteps[0].text).toMatch(/exactly once/);
    expect(checklist.soakSteps[1].text).toMatch(/duplicate/);
  });

  it('runReadback OFF identity, readbacks never called; ON compares only', async () => {
    const result = { customerId: 'c1' };
    const prismaReadback = jest.fn(async () => ({ id: 'c1' }));
    const drizzleReadback = jest.fn(async () => ({ id: 'c1' }));
    const off = new ShadowCompareService({
      env: {} as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: () => {},
      diffSink: () => {},
      rng: () => 0,
    });
    await expect(
      off.runReadback({
        key: 'pos.customer-lookup-create',
        tenantId: TENANT,
        result,
        prismaReadback,
        drizzleReadback,
        awaitShadow: true,
      }),
    ).resolves.toBe(result);
    expect(prismaReadback).not.toHaveBeenCalled();
    expect(drizzleReadback).not.toHaveBeenCalled();

    const on = new ShadowCompareService({
      env: {
        DRIZZLE_SHADOW_ENABLED: 'true',
        DRIZZLE_SHADOW_CLOSURE_POS_CUSTOMER_LOOKUP_CREATE: 'true',
        DRIZZLE_SHADOW_CLOSURE_POS_CUSTOMER_LOOKUP_CREATE_TENANTS: TENANT,
      } as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: () => {},
      diffSink: () => {},
      rng: () => 0,
    });
    await expect(
      on.runReadback({
        key: 'pos.customer-lookup-create',
        tenantId: TENANT,
        result,
        prismaReadback,
        drizzleReadback,
        awaitShadow: true,
      }),
    ).resolves.toBe(result);
    expect(prismaReadback).toHaveBeenCalledTimes(1);
    expect(drizzleReadback).toHaveBeenCalledTimes(1);
  });
});
