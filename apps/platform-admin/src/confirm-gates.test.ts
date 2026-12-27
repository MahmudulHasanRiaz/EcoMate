import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Confirm-gate regression (console P0, 2026-12-27): billing and
 * destructive actions in tenant-detail / add-ons / billing must
 * open an in-app confirm modal naming the price/date consequence —
 * never execute one-click from a row button (the Canary add-on
 * Confirm incident). This gate pins the known one-click handlers
 * out and the confirm states in; form modals that already name
 * their consequence (attach, sell one-time) are the deliberate
 * step and are not listed.
 */
const SRC = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8');

const FORBIDDEN: Record<string, string[]> = {
  'pages/tenant-detail-addons-section.tsx': [
    'onClick={() => void confirmOne(item)}',
    'onClick={() => void savePricing(item)}',
  ],
  'pages/tenant-detail.tsx': [
    'onClick={extendTrial}',
    'onClick={resetOwnerPassword}',
    'onClick={repairOwner}',
    'onClick={restoreTenant}',
    'onClick={() => saveOverride(metric)}',
    'onClick={() => clearOverride(metric)}',
  ],
  'pages/tenant-pricing.tsx': [
    'onClick={() => void saveOverride(key)}',
    'onClick={() => void deleteOverride(key)}',
    'onClick={() => void saveBlocking()}',
    'onClick={() => void deleteBlocking()}',
  ],
  'pages/tenant-sms-balance.tsx': ['onClick={() => void createTopUp()}'],
  'pages/tenant-email-balance.tsx': ['onClick={() => void createTopUp()}'],
  'pages/tenant-trusted-postpaid.tsx': ['onClick={() => void enable()}'],
  'pages/add-ons.tsx': ['onClick={() => void convertApply()}'],
  'pages/landing.tsx': ['onClick={() => void purgeCache()}'],
  'pages/domains.tsx': [
    'onClick={() => setMain(domain)}',
    'setRedirect(domain, domain.role !== \'REDIRECT\')\n                            }',
  ],
  'pages/publish-approvals.tsx': [
    'onClick={() => approveCard(card)}',
    'onClick={() => approveConfig(config)}',
  ],
  'pages/rate-cards.tsx': ['onClick={() => publishCard(card)}'],
  'pages/plans.tsx': ['onClick={() => void restorePlan(plan)}'],
  'pages/billing.tsx': [
    'onClick={() => rejectProof(selectedProof)}',
    'onClick={() => void createInvoice()}',
    'onClick={() => changeSubscriptionPlan(subscription)}',
    'onClick={createCoupon}',
  ],
};

const REQUIRED: Record<string, string[]> = {
  'pages/tenant-detail-addons-section.tsx': [
    'setConfirming(row)',
    'setPricingConfirm(row)',
    'setDetaching(row)',
    'setBulkConfirmOpen(true)',
    'Undo pricing change',
  ],
  'pages/tenant-detail.tsx': [
    "setConfirm('extend')",
    "setConfirm('reset')",
    "setConfirm('repair')",
    "setConfirm('restore')",
    "openConfirm('cancel')",
    "openConfirm('delete')",
    'setUsageConfirm({ metric, kind:',
    'Export is unavailable right now. Please try again later.',
    'setExportError(null)',
  ],
  'pages/tenant-pricing.tsx': [
    "setPending({ kind: 'override-save', key })",
    "setPending({ kind: 'blocking-save' })",
    'setCancelling(purchase)',
  ],
  'pages/billing.tsx': [
    'setConfirmRejectProof(selectedProof)',
    'setConfirmCreateInvoice(true)',
    'setConfirmCreateCoupon(true)',
    'setConfirmSubPlan(subscription)',
    'setConfirmApprove(selectedProof)',
    'setConfirmCredit(true)',
  ],
  'pages/add-ons.tsx': [
    'setConfirmConvert(true)',
    'setConfirmPriceEdit(true)',
    'setArchiving(addOn)',
  ],
  'pages/landing.tsx': ['setConfirmPurge(true)'],
  'pages/domains.tsx': [
    'setConfirmMain(domain)',
    'setConfirmRedirect(domain)',
    'setConfirmAddMain(true)',
  ],
  'pages/publish-approvals.tsx': [
    'setConfirmCard(card)',
    'setConfirmConfig(config)',
  ],
  'pages/rate-cards.tsx': ['setConfirmPublish(card)'],
  'pages/plans.tsx': ['setRestoring(plan)'],
};

describe('billing/destructive confirm gates', () => {
  it('has no one-click mutation handlers on the gated surfaces', () => {
    const offenders: string[] = [];
    for (const [file, snippets] of Object.entries(FORBIDDEN)) {
      const source = read(file);
      for (const snippet of snippets) {
        if (source.includes(snippet)) offenders.push(`${file}: ${snippet}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('routes every gated action through a confirm state', () => {
    const missing: string[] = [];
    for (const [file, snippets] of Object.entries(REQUIRED)) {
      const source = read(file);
      for (const snippet of snippets) {
        if (!source.includes(snippet)) missing.push(`${file}: ${snippet}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('never renders a raw backend error on the gated surfaces', () => {
    const files = [
      'pages/tenant-detail.tsx',
      'pages/tenant-detail-addons-section.tsx',
      'pages/tenant-pricing.tsx',
      'pages/add-ons.tsx',
      'pages/billing.tsx',
    ];
    for (const file of files) {
      expect(read(file), file).not.toContain('setError(errorMessage(err))');
      expect(read(file), file).not.toContain(
        'setActionError(errorMessage(err))',
      );
    }
  });
});

describe('safe defaults (§34)', () => {
  it('never preselects Main domain, immediate billing, or public add-on', () => {
    expect(read('pages/domains.tsx')).toContain(
      "const selectedNewPurpose = newPurpose ?? 'STANDARD';",
    );
    expect(read('pages/domains.tsx')).not.toContain(
      'setNewTenantId(tenantPage.data[0].id)',
    );
    expect(read('pages/add-ons.tsx')).toContain(">('next_period');");
    expect(read('pages/add-ons.tsx')).toContain('isPublic: false,');
    expect(read('pages/billing.tsx')).toContain(
      "useState<PlanChangeEffectiveAt>('next_period')",
    );
    expect(read('pages/tenant-detail.tsx')).toContain(
      "useState<'immediate' | 'next_period'>('next_period')",
    );
  });

  it('gates enabled-empty and unchanged submits', () => {
    expect(read('pages/domains.tsx')).toContain('!newHostValid');
    expect(read('pages/plans.tsx')).toContain('!createPlanValid');
    expect(read('pages/plans.tsx')).toContain('!editPlanDirty');
    expect(read('pages/plans.tsx')).toContain('!versionChanged');
    expect(read('pages/tenant-create.tsx')).toContain(
      'Object.keys(validateTenantCreate(values)).length > 0',
    );
  });
});
