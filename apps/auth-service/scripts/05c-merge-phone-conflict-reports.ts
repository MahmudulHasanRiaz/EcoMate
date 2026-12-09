/**
 * Script 05c — READ-ONLY merge of 05b phone conflict reports.
 *
 * Computes the cross-tenant classes one 05b run cannot see (see
 * scripts/lib/phone-merge.ts): cross_tenant_conflict,
 * cross_tenant_multi_number, contested_would_backfill,
 * benign_same_user_same_number, duplicate_report_rows.
 *
 * No DB access at all, no --apply (passing it throws). Inputs are the
 * JSON files 05b wrote. Output: merged JSON + summary txt.
 * Exit code: 0 = no Boss-decision groups; 2 = Boss decisions required
 * (or duplicate_report_rows, which invalidates the merge); 1 = error.
 *
 * Usage:
 *   npx tsx scripts/05c-merge-phone-conflict-reports.ts \
 *     [--out <dir>] <report1.json> [report2.json ...]
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { flagValue } from './lib/migration-common.js';
import {
  mergePhoneConflictReports,
  type PhoneConflictReport,
} from './lib/phone-merge.js';

const SCRIPT = '05c-merge-phone-conflict-reports';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--apply')) {
    throw new Error(`${SCRIPT} is read-only by design; --apply does not exist.`);
  }
  const outDir = flagValue(argv, '--out') ?? 'phone-conflict-report';
  const files = argv.filter(
    (a, i) => !a.startsWith('--') && argv[i - 1] !== '--out',
  );
  if (files.length === 0) {
    throw new Error(
      'usage: 05c-merge-phone-conflict-reports.ts [--out <dir>] <05b-report.json> [...]',
    );
  }
  const reports: PhoneConflictReport[] = [];
  for (const f of files) {
    const parsed = JSON.parse(await fs.readFile(f, 'utf8')) as PhoneConflictReport;
    if (!Array.isArray(parsed.decisions) || !parsed.tenantLabel) {
      throw new Error(`${f}: not a 05b report (missing tenantLabel/decisions)`);
    }
    reports.push(parsed);
  }
  const result = mergePhoneConflictReports(reports);

  await fs.mkdir(outDir, { recursive: true });
  const jsonPath = path.join(outDir, 'phone-conflicts.merged.json');
  await fs.writeFile(
    jsonPath,
    JSON.stringify(
      { script: SCRIPT, mode: 'read-only', runAt: new Date().toISOString(), inputs: files, ...result },
      null,
      2,
    ) + '\n',
    'utf8',
  );

  const lines: string[] = [
    `[${SCRIPT}] reports=${result.reportCount} labels=${result.tenantLabels.join(',')}`,
    `decisions=${result.totalDecisions} counts=${JSON.stringify(result.countsByDecision)}`,
  ];
  for (const w of result.warnings) lines.push(`WARNING: ${w}`);
  for (const g of result.groups) {
    lines.push(
      `${g.bossDecisionRequired ? 'BOSS-DECISION' : 'info'} ${g.kind} phone=${g.normalizedPhone ?? '-'} users=${g.centralUserIds.join(',')} tenants=${g.tenantLabels.join(',')} winner=${g.proposedWinnerProfileId ?? '-'}`,
      `  ${g.detail}`,
    );
    for (const r of g.rows)
      lines.push(
        `  - [${r.tenantLabel}] profile=${r.profileId} created=${r.profileCreatedAt} email=${r.email} phone=${r.normalizedPhone ?? r.rawPhone} central=${r.centralUserId ?? '-'} decision=${r.decision}`,
      );
  }
  lines.push(
    result.bossDecisionCount > 0
      ? `STOP: ${result.bossDecisionCount} group(s) need a Boss decision before any --apply of script 05.`
      : 'No Boss-decision groups. Still re-run 05b immediately before --apply; this merge is only as fresh as its inputs.',
  );
  const summaryPath = path.join(outDir, 'phone-conflicts.merged.summary.txt');
  await fs.writeFile(summaryPath, lines.join('\n') + '\n', 'utf8');
  console.log(lines.join('\n'));
  console.log(`report: ${jsonPath}\nsummary: ${summaryPath}`);

  const invalid = result.groups.some((g) => g.kind === 'duplicate_report_rows');
  if (result.bossDecisionCount > 0 || invalid) process.exit(2);
}

main().catch((error: unknown) => {
  console.error(`[${SCRIPT}] FAILED:`, error);
  process.exit(1);
});
