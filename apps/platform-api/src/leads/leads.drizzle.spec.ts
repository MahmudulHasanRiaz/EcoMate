import type { PlatformTx } from '../database';
import {
  detailLead,
  exportLeadRows,
  listAssignees,
  listLeads,
} from './leads.drizzle';

/**
 * Fake-tx spec for the leads reads pilot: captures SQL + params and
 * pins buildWhere parity (invalid status ignored, ILIKE escaping,
 * overdue terminal exclusion), pagination params, the export cap+1
 * probe, and the no-secret-columns guarantee. Real-DB shape proof is
 * the golden harness's job (PLATFORM-INFRA-DESIGN.md §8), not this.
 */

interface CapturedCall {
  text: string;
  params: unknown[];
}

function fakeTx(responses: Array<Array<Record<string, unknown>>>) {
  const calls: CapturedCall[] = [];
  const queue = [...responses];
  const tx = {
    query: async (text: string, params: readonly unknown[] = []) => {
      calls.push({ text, params: [...params] });
      return queue.shift() ?? [];
    },
  };
  return { tx: tx as unknown as PlatformTx, calls };
}

const RAW_LEAD: Record<string, unknown> = {
  id: 'lead-1',
  name: 'Ayesha',
  contact: 'ayesha@example.com',
  contactType: 'email',
  message: null,
  monthlyOrders: '100-500',
  source: 'landing_page_lead_form',
  status: 'NEW',
  consentGiven: true,
  consentText: null,
  utmSource: null,
  utmCampaign: null,
  assignedToId: null,
  claimedById: null,
  claimedAt: null,
  claimExpiresAt: null,
  followUpAt: null,
  internalNotes: null,
  convertedTenantId: null,
  ip: null,
  userAgent: null,
  fbp: null,
  fbc: null,
  eventId: null,
  ttclid: null,
  tiktokEventId: null,
  // Naive UTC text: mapper must read it as UTC, never host-local.
  createdAt: '2026-12-17 10:30:00.000',
  updatedAt: new Date('2026-12-17T11:00:00.000Z'),
  convertedTenant_id: null,
  convertedTenant_name: null,
  convertedTenant_slug: null,
  assignedTo_id: null,
  assignedTo_name: null,
  assignedTo_email: null,
  claimedBy_id: null,
  claimedBy_name: null,
};

const SECRET_COLUMNS = [
  'passwordHash',
  'mfaSecret',
  'mfaPendingSecret',
  'mfaRecoveryCodes',
];

function expectNoSecrets(calls: CapturedCall[]) {
  for (const call of calls) {
    for (const secret of SECRET_COLUMNS) {
      expect(call.text).not.toContain(secret);
    }
    expect(call.text).not.toMatch(/SELECT \*/);
  }
}

describe('listLeads', () => {
  it('runs data + count on the same tx with clamped pagination params', async () => {
    const { tx, calls } = fakeTx([[RAW_LEAD], [{ total: '41' }]]);
    const result = await listLeads(tx, { page: 3, limit: 20 });

    expect(calls).toHaveLength(2);
    expect(calls[0].text).toContain('FROM "Lead" l');
    expect(calls[0].text).toContain('LEFT JOIN "Tenant" t');
    expect(calls[0].text).toContain('LEFT JOIN "PlatformUser" u');
    // Packet39-F claim fields: scalars + claimedBy id/name only.
    expect(calls[0].text).toContain('l."claimedById"');
    expect(calls[0].text).toContain(
      '(l."claimedAt" AT TIME ZONE \'UTC\') AS "claimedAt"',
    );
    expect(calls[0].text).toContain(
      '(l."claimExpiresAt" AT TIME ZONE \'UTC\') AS "claimExpiresAt"',
    );
    expect(calls[0].text).toContain(
      'LEFT JOIN "PlatformUser" cb ON cb.id = l."claimedById"',
    );
    expect(calls[0].text).toContain('cb.id AS "claimedBy_id"');
    expect(calls[0].text).not.toContain('cb.email');
    expect(calls[0].text).toContain(
      'ORDER BY l."createdAt" DESC, l.id DESC LIMIT $1 OFFSET $2',
    );
    expect(calls[0].params).toEqual([20, 40]);
    expect(calls[1].text).toContain('count(*)::text AS total');
    expect(calls[1].params).toEqual([]);
    expect(result.total).toBe(41);
    expectNoSecrets(calls);
  });

  it('clamps limit to 100 and page to 1 like LeadsService.list', async () => {
    const { tx, calls } = fakeTx([[], [{ total: '0' }]]);
    await listLeads(tx, { page: 0, limit: 500 });
    expect(calls[0].params).toEqual([100, 0]);
  });

  it('maps dates to Date objects and absent relations to null', async () => {
    const { tx } = fakeTx([[RAW_LEAD], [{ total: '1' }]]);
    const { data } = await listLeads(tx, { page: 1, limit: 20 });
    expect(data[0].createdAt).toBeInstanceOf(Date);
    expect(data[0].createdAt.toISOString()).toBe('2026-12-17T10:30:00.000Z');
    expect(data[0].updatedAt.toISOString()).toBe('2026-12-17T11:00:00.000Z');
    expect(data[0].followUpAt).toBeNull();
    expect(data[0].convertedTenant).toBeNull();
    expect(data[0].assignedTo).toBeNull();
    expect(data[0].claimedBy).toBeNull();
    expect(data[0].claimedById).toBeNull();
    expect(data[0].claimedAt).toBeNull();
    expect(data[0].claimExpiresAt).toBeNull();
    // Prisma key order: scalars in model order, relations last.
    expect(Object.keys(data[0]).slice(-3)).toEqual([
      'convertedTenant',
      'assignedTo',
      'claimedBy',
    ]);
  });

  it('maps joined tenant/assignee objects with only the selected fields', async () => {
    const joined = {
      ...RAW_LEAD,
      assignedToId: 'user-1',
      convertedTenantId: 'tenant-1',
      convertedTenant_id: 'tenant-1',
      convertedTenant_name: 'ZAMMAM',
      convertedTenant_slug: 'zammam',
      assignedTo_id: 'user-1',
      assignedTo_name: 'Operator',
      assignedTo_email: 'op@example.com',
      claimedById: 'user-2',
      claimedAt: '2026-12-17 12:00:00.000',
      claimExpiresAt: new Date('2026-12-17T12:01:30.000Z'),
      claimedBy_id: 'user-2',
      claimedBy_name: 'Holder',
    };
    const { tx } = fakeTx([[joined], [{ total: '1' }]]);
    const { data } = await listLeads(tx, { page: 1, limit: 20 });
    expect(data[0].convertedTenant).toEqual({
      id: 'tenant-1',
      name: 'ZAMMAM',
      slug: 'zammam',
    });
    expect(data[0].assignedTo).toEqual({
      id: 'user-1',
      name: 'Operator',
      email: 'op@example.com',
    });
    // Claim holder: id + name ONLY, dates as Date (UTC wall time).
    expect(data[0].claimedBy).toEqual({ id: 'user-2', name: 'Holder' });
    expect(data[0].claimedById).toBe('user-2');
    expect(data[0].claimedAt?.toISOString()).toBe(
      '2026-12-17T12:00:00.000Z',
    );
    expect(data[0].claimExpiresAt?.toISOString()).toBe(
      '2026-12-17T12:01:30.000Z',
    );
  });

  it('escapes ILIKE wildcards and reuses one bound pattern', async () => {
    const { tx, calls } = fakeTx([[], [{ total: '0' }]]);
    await listLeads(tx, { page: 1, limit: 20, search: '  a%b_c\\d  ' });
    expect(calls[0].params[0]).toBe('%a\\%b\\_c\\\\d%');
    expect(calls[0].text).toContain("l.name ILIKE $1 ESCAPE '\\'");
    expect(calls[0].text).toContain("l.contact ILIKE $1 ESCAPE '\\'");
    expect(calls[0].text).toContain("l.message ILIKE $1 ESCAPE '\\'");
    // Count query carries the identical filter + params.
    expect(calls[1].text).toContain("l.name ILIKE $1 ESCAPE '\\'");
    expect(calls[1].params).toEqual(['%a\\%b\\_c\\\\d%']);
  });

  it('ignores an invalid status and blank search (buildWhere parity)', async () => {
    const { tx, calls } = fakeTx([[], [{ total: '0' }]]);
    await listLeads(tx, {
      page: 1,
      limit: 20,
      status: 'BOGUS',
      search: '   ',
    });
    expect(calls[0].text).not.toContain('WHERE');
    expect(calls[0].params).toEqual([20, 0]);
  });

  it('binds a valid status with the enum cast', async () => {
    const { tx, calls } = fakeTx([[], [{ total: '0' }]]);
    await listLeads(tx, { page: 1, limit: 20, status: 'QUALIFIED' });
    expect(calls[0].text).toContain('WHERE l.status = $1::"LeadStatus"');
    expect(calls[0].params).toEqual(['QUALIFIED', 20, 0]);
  });

  it('overdue without status excludes terminal statuses, cutoff as UTC wall text', async () => {
    const now = new Date('2026-12-17T12:00:00.000Z');
    const { tx, calls } = fakeTx([[], [{ total: '0' }]]);
    await listLeads(tx, { page: 1, limit: 20, overdue: 'true', now });
    expect(calls[0].text).toContain('l."followUpAt" < $1');
    expect(calls[0].text).toContain(
      'l.status NOT IN ($2::"LeadStatus", $3::"LeadStatus", $4::"LeadStatus")',
    );
    expect(calls[0].params).toEqual([
      '2026-12-17T12:00:00.000',
      'WON',
      'CLOSED',
      'LOST',
      20,
      0,
    ]);
  });

  it('explicit valid status takes precedence over terminal exclusion', async () => {
    const now = new Date('2026-12-17T12:00:00.000Z');
    const { tx, calls } = fakeTx([[], [{ total: '0' }]]);
    await listLeads(tx, {
      page: 1,
      limit: 20,
      status: 'WON',
      overdue: true,
      now,
    });
    expect(calls[0].text).toContain('l.status = $1::"LeadStatus"');
    expect(calls[0].text).toContain('l."followUpAt" < $2');
    expect(calls[0].text).not.toContain('NOT IN');
    expect(calls[0].params).toEqual(['WON', '2026-12-17T12:00:00.000', 20, 0]);
  });

  it('invalid status does not suppress the terminal exclusion', async () => {
    const { tx, calls } = fakeTx([[], [{ total: '0' }]]);
    await listLeads(tx, {
      page: 1,
      limit: 20,
      status: 'BOGUS',
      overdue: 'true',
      now: new Date('2026-12-17T12:00:00.000Z'),
    });
    expect(calls[0].text).toContain('l.status NOT IN');
    expect(calls[0].params).not.toContain('BOGUS');
  });
});

describe('detailLead', () => {
  it('binds the id and returns the mapped row', async () => {
    const { tx, calls } = fakeTx([[RAW_LEAD]]);
    const row = await detailLead(tx, 'lead-1');
    expect(calls[0].text).toContain('WHERE l.id = $1 LIMIT 1');
    expect(calls[0].params).toEqual(['lead-1']);
    expect(row?.id).toBe('lead-1');
    expectNoSecrets(calls);
  });

  it('returns null when no row matches', async () => {
    const { tx } = fakeTx([[]]);
    await expect(detailLead(tx, 'missing')).resolves.toBeNull();
  });
});

describe('listAssignees', () => {
  it('selects only id/name/email/role for ACTIVE triage roles', async () => {
    const { tx, calls } = fakeTx([
      [{ id: 'u1', name: 'A', email: 'a@example.com', role: 'SUPPORT' }],
    ]);
    const rows = await listAssignees(tx);
    expect(calls[0].text).toContain(
      'SELECT id, name, email, role FROM "PlatformUser"',
    );
    expect(calls[0].text).toContain("WHERE status = 'ACTIVE'");
    expect(calls[0].text).toContain(
      'role IN ($1::"PlatformUserRole", $2::"PlatformUserRole", $3::"PlatformUserRole")',
    );
    expect(calls[0].text).toContain('ORDER BY name ASC, id ASC');
    expect(calls[0].params).toEqual(['SUPERADMIN', 'BILLING', 'SUPPORT']);
    expect(rows).toEqual([
      { id: 'u1', name: 'A', email: 'a@example.com', role: 'SUPPORT' },
    ]);
    expectNoSecrets(calls);
  });
});

describe('exportLeadRows', () => {
  it('probes cap+1, slices, reports truncated, and never joins', async () => {
    const { tx, calls } = fakeTx([[RAW_LEAD, RAW_LEAD, RAW_LEAD]]);
    const result = await exportLeadRows(tx, { cap: 2 });
    expect(calls[0].text).not.toContain('JOIN');
    expect(calls[0].text).toContain(
      'ORDER BY l."createdAt" DESC, l.id DESC LIMIT $1',
    );
    expect(calls[0].params).toEqual([3]);
    expect(result.rows).toHaveLength(2);
    expect(result.truncated).toBe(true);
    expect(result.rows[0]).not.toHaveProperty('convertedTenant');
    expect(result.rows[0]).not.toHaveProperty('claimedBy');
    // Export scalars include claim fields (Prisma no-include shape).
    expect(calls[0].text).toContain('l."claimedById"');
    expect(result.rows[0].claimedById).toBeNull();
    expect(result.rows[0].createdAt).toBeInstanceOf(Date);
    expectNoSecrets(calls);
  });

  it('reports truncated=false at or under the cap, filters applied', async () => {
    const { tx, calls } = fakeTx([[RAW_LEAD]]);
    const result = await exportLeadRows(tx, { cap: 10_000, status: 'NEW' });
    expect(calls[0].params).toEqual(['NEW', 10_001]);
    expect(result.truncated).toBe(false);
    expect(result.rows).toHaveLength(1);
  });
});
