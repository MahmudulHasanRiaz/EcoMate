/**
 * Pure merge logic for script 05c: combine per-run 05b conflict reports
 * and compute the cross-tenant classes a single 05b run cannot see.
 * DB-free, read-only, unit-testable. Nothing here writes anywhere.
 *
 * Classes:
 *  - cross_tenant_conflict: same normalized number is `would_backfill`
 *    for >=2 DIFFERENT central users (in any tenants). Proposed winner =
 *    earliest profileCreatedAt (tie: profileId); losers need a Boss
 *    decision (same person / shared family number / data error).
 *  - benign_same_user_same_number: same central user + same number
 *    would_backfill from >=2 reports/tenants. Safe: first apply wins,
 *    later runs see already_same.
 *  - cross_tenant_multi_number: same central user would_backfill >=2
 *    DIFFERENT numbers across reports. First apply wins and the rest
 *    become silent mismatches — Boss must pick the real number.
 *  - contested_would_backfill: a would_backfill number also appears as
 *    mismatch_central / user_not_found / ambiguous_email elsewhere, i.e.
 *    another profile claims it but could not backfill. Applying would
 *    hand the number to the would_backfill user.
 *  - duplicate_report_rows: the same profileId appears in >=2 reports.
 *    The tenant DB is ONE shared DB (tenant_id column, FORCE RLS), so
 *    running 05b repeatedly with different --tenant-label values against
 *    the same DSN re-reads every tenant each time; merging those reports
 *    would fabricate cross-tenant conflicts. This class catches that.
 * Warnings: counts that do not reconcile with decision rows, reports
 * whose runAt spread is large (stale mix), duplicate tenantLabels.
 */
import type { PhoneDecision } from './phone-conflict.js';

export interface PhoneConflictReport {
  script?: string;
  mode?: string;
  tenantLabel: string;
  runAt?: string;
  counts?: Record<string, number>;
  decisions: PhoneDecision[];
}

export interface MergeGroup {
  kind:
    | 'cross_tenant_conflict'
    | 'benign_same_user_same_number'
    | 'cross_tenant_multi_number'
    | 'contested_would_backfill'
    | 'duplicate_report_rows';
  normalizedPhone: string | null;
  centralUserIds: string[];
  tenantLabels: string[];
  proposedWinnerProfileId: string | null;
  rows: PhoneDecision[];
  detail: string;
  bossDecisionRequired: boolean;
}

export interface PhoneMergeResult {
  reportCount: number;
  tenantLabels: string[];
  totalDecisions: number;
  countsByDecision: Record<string, number>;
  groups: MergeGroup[];
  warnings: string[];
  bossDecisionCount: number;
}

const byCreated = (a: PhoneDecision, b: PhoneDecision) =>
  a.profileCreatedAt.localeCompare(b.profileCreatedAt) ||
  a.profileId.localeCompare(b.profileId);

export function mergePhoneConflictReports(
  reports: PhoneConflictReport[],
): PhoneMergeResult {
  const warnings: string[] = [];
  const all: PhoneDecision[] = [];
  const labels = reports.map((r) => r.tenantLabel);
  if (new Set(labels).size !== labels.length)
    warnings.push(
      `duplicate tenantLabel in inputs (${labels.join(', ')}); reports may be re-runs of the same DB`,
    );
  const runAts = reports
    .map((r) => r.runAt)
    .filter((x): x is string => Boolean(x))
    .sort();
  if (runAts.length >= 2) {
    const spreadH =
      (Date.parse(runAts[runAts.length - 1]!) - Date.parse(runAts[0]!)) /
      3_600_000;
    if (spreadH > 24)
      warnings.push(
        `report runAt spread is ${spreadH.toFixed(1)}h (${runAts[0]} .. ${runAts[runAts.length - 1]}); stale mix — re-run all 05b reports in one sitting`,
      );
  }
  for (const r of reports) {
    all.push(...r.decisions);
    if (r.counts) {
      const sum = Object.values(r.counts).reduce((a, b) => a + b, 0);
      if (sum !== r.decisions.length)
        warnings.push(
          `report ${r.tenantLabel}: counts sum ${sum} != decision rows ${r.decisions.length}; do not trust this report`,
        );
    }
    if (r.decisions.length === 0)
      warnings.push(
        `report ${r.tenantLabel}: ZERO decision rows — possible RLS silent-zero (app role + FORCE RLS + no app.tenant_id) rather than a clean tenant`,
      );
  }

  const countsByDecision: Record<string, number> = {};
  for (const d of all)
    countsByDecision[d.decision] = (countsByDecision[d.decision] ?? 0) + 1;

  const groups: MergeGroup[] = [];

  // duplicate_report_rows: same profileId in >=2 reports.
  const byProfile = new Map<string, PhoneDecision[]>();
  for (const d of all) {
    const arr = byProfile.get(d.profileId) ?? [];
    arr.push(d);
    byProfile.set(d.profileId, arr);
  }
  for (const [profileId, rows] of byProfile) {
    const distinctLabels = new Set(rows.map((r) => r.tenantLabel));
    if (rows.length > 1 && distinctLabels.size > 1)
      groups.push({
        kind: 'duplicate_report_rows',
        normalizedPhone: rows[0]!.normalizedPhone,
        centralUserIds: [
          ...new Set(rows.map((r) => r.centralUserId).filter(Boolean)),
        ] as string[],
        tenantLabels: [...distinctLabels],
        proposedWinnerProfileId: null,
        rows,
        detail: `profile ${profileId} appears in ${rows.length} reports (${[...distinctLabels].join(', ')}); likely the same shared tenant DB read repeatedly under different labels — merge is invalid until reports are one-per-real-tenant (or one global run grouped by tenantId)`,
        bossDecisionRequired: false,
      });
  }

  const backfill = all.filter(
    (d) => d.decision === 'would_backfill' && d.normalizedPhone,
  );

  // Same number, would_backfill.
  const byPhone = new Map<string, PhoneDecision[]>();
  for (const d of backfill) {
    const arr = byPhone.get(d.normalizedPhone!) ?? [];
    arr.push(d);
    byPhone.set(d.normalizedPhone!, arr);
  }
  for (const [phone, rows] of byPhone) {
    if (rows.length < 2) continue;
    const users = [...new Set(rows.map((r) => r.centralUserId))];
    const sorted = [...rows].sort(byCreated);
    if (users.length >= 2)
      groups.push({
        kind: 'cross_tenant_conflict',
        normalizedPhone: phone,
        centralUserIds: users as string[],
        tenantLabels: [...new Set(rows.map((r) => r.tenantLabel))],
        proposedWinnerProfileId: sorted[0]!.profileId,
        rows: sorted,
        detail: `${phone} would_backfill for ${users.length} different central users; earliest profile ${sorted[0]!.profileId} (${sorted[0]!.profileCreatedAt}) is the proposed winner, the rest need a Boss decision`,
        bossDecisionRequired: true,
      });
    else
      groups.push({
        kind: 'benign_same_user_same_number',
        normalizedPhone: phone,
        centralUserIds: users as string[],
        tenantLabels: [...new Set(rows.map((r) => r.tenantLabel))],
        proposedWinnerProfileId: sorted[0]!.profileId,
        rows: sorted,
        detail: `${phone} would_backfill for the same central user from ${rows.length} profiles; safe — first apply wins, later runs see already_same`,
        bossDecisionRequired: false,
      });
  }

  // Same central user, different would_backfill numbers.
  const byUser = new Map<string, PhoneDecision[]>();
  for (const d of backfill) {
    if (!d.centralUserId) continue;
    const arr = byUser.get(d.centralUserId) ?? [];
    arr.push(d);
    byUser.set(d.centralUserId, arr);
  }
  for (const [userId, rows] of byUser) {
    const phones = [...new Set(rows.map((r) => r.normalizedPhone))];
    if (phones.length < 2) continue;
    const sorted = [...rows].sort(byCreated);
    groups.push({
      kind: 'cross_tenant_multi_number',
      normalizedPhone: null,
      centralUserIds: [userId],
      tenantLabels: [...new Set(rows.map((r) => r.tenantLabel))],
      proposedWinnerProfileId: sorted[0]!.profileId,
      rows: sorted,
      detail: `central user ${userId} would_backfill ${phones.length} different numbers (${phones.join(', ')}); whichever tenant applies first wins and the rest become silent mismatches — Boss must pick the real number`,
      bossDecisionRequired: true,
    });
  }

  // Contested: would_backfill number claimed by a non-backfill row elsewhere.
  const contestKinds = new Set([
    'mismatch_central',
    'user_not_found',
    'ambiguous_email',
    'conflict_central',
    'conflict_same_user',
  ]);
  for (const [phone, rows] of byPhone) {
    const contesting = all.filter(
      (d) =>
        d.normalizedPhone === phone &&
        contestKinds.has(d.decision) &&
        !rows.some((r) => r.profileId === d.profileId),
    );
    if (contesting.length === 0) continue;
    groups.push({
      kind: 'contested_would_backfill',
      normalizedPhone: phone,
      centralUserIds: [
        ...new Set(
          [...rows, ...contesting]
            .map((r) => r.centralUserId)
            .filter(Boolean),
        ),
      ] as string[],
      tenantLabels: [
        ...new Set([...rows, ...contesting].map((r) => r.tenantLabel)),
      ],
      proposedWinnerProfileId: [...rows].sort(byCreated)[0]!.profileId,
      rows: [...rows, ...contesting].sort(byCreated),
      detail: `${phone} would_backfill, but ${contesting.length} other profile(s) claim it as ${[...new Set(contesting.map((c) => c.decision))].join('/')} — applying hands the number to the would_backfill user`,
      bossDecisionRequired: true,
    });
  }

  return {
    reportCount: reports.length,
    tenantLabels: labels,
    totalDecisions: all.length,
    countsByDecision,
    groups,
    warnings,
    bossDecisionCount: groups.filter((g) => g.bossDecisionRequired).length,
  };
}
