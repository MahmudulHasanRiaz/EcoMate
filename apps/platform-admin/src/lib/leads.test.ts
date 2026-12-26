import { describe, expect, it } from 'vitest';
import {
  isLeadClaimActive,
  isLeadOverdue,
  leadContactLabel,
  leadHolderInitials,
  LEAD_STATUSES,
  LEAD_TRIAGE_STATUSES,
  leadStatusLabel,
  leadsQueryString,
} from './leads';

describe('lead status labels', () => {
  it('labels all seven statuses', () => {
    expect(LEAD_STATUSES).toEqual([
      'NEW',
      'CONTACTED',
      'QUALIFIED',
      'DEMO_SCHEDULED',
      'WON',
      'LOST',
      'CLOSED',
    ]);
    expect(leadStatusLabel('NEW')).toBe('New');
    expect(leadStatusLabel('CONTACTED')).toBe('Contacted');
    expect(leadStatusLabel('QUALIFIED')).toBe('Qualified');
    expect(leadStatusLabel('DEMO_SCHEDULED')).toBe('Demo scheduled');
    expect(leadStatusLabel('WON')).toBe('Won');
    expect(leadStatusLabel('LOST')).toBe('Lost');
    expect(leadStatusLabel('CLOSED')).toBe('Closed');
    expect(leadStatusLabel('UNKNOWN')).toBe('Unknown');
  });

  it('triage statuses are all statuses except NEW', () => {
    expect(LEAD_TRIAGE_STATUSES).toEqual([
      'CONTACTED',
      'QUALIFIED',
      'DEMO_SCHEDULED',
      'WON',
      'LOST',
      'CLOSED',
    ]);
  });

  it('labels the contact type', () => {
    expect(leadContactLabel('email')).toBe('Email');
    expect(leadContactLabel('phone')).toBe('Phone');
  });
});

describe('leadsQueryString', () => {
  it('skips empty filters and encodes values', () => {
    expect(leadsQueryString({})).toBe('');
    expect(leadsQueryString({ status: '', page: 1 })).toBe('?page=1');
    expect(
      leadsQueryString({ status: 'NEW', page: 2, limit: 20 }),
    ).toBe('?status=NEW&page=2&limit=20');
  });

  it('includes the search term when set', () => {
    expect(leadsQueryString({ search: 'acme store' })).toBe(
      '?search=acme+store',
    );
    expect(leadsQueryString({ search: '' })).toBe('');
  });

  it('includes overdue only when true', () => {
    expect(leadsQueryString({ overdue: true })).toBe('?overdue=true');
    expect(leadsQueryString({ overdue: false })).toBe('');
    expect(leadsQueryString({ status: 'NEW', overdue: true })).toBe(
      '?status=NEW&overdue=true',
    );
  });
});

describe('isLeadOverdue', () => {
  const now = new Date('2026-11-19T12:00:00.000Z');

  it('is overdue when the follow-up is past on a live lead', () => {
    for (const status of ['NEW', 'CONTACTED', 'QUALIFIED', 'DEMO_SCHEDULED']) {
      expect(
        isLeadOverdue(
          { status, followUpAt: '2026-11-18T12:00:00.000Z' },
          now,
        ),
      ).toBe(true);
    }
  });

  it('is never overdue in a terminal status, however old the date', () => {
    for (const status of ['WON', 'CLOSED', 'LOST']) {
      expect(
        isLeadOverdue(
          { status, followUpAt: '2026-11-18T12:00:00.000Z' },
          now,
        ),
      ).toBe(false);
    }
  });

  it('is not overdue with a future date, no date, or a bad date', () => {
    expect(
      isLeadOverdue(
        { status: 'NEW', followUpAt: '2026-11-20T12:00:00.000Z' },
        now,
      ),
    ).toBe(false);
    expect(isLeadOverdue({ status: 'NEW', followUpAt: null }, now)).toBe(
      false,
    );
    expect(isLeadOverdue({ status: 'NEW' }, now)).toBe(false);
    expect(
      isLeadOverdue({ status: 'NEW', followUpAt: 'not-a-date' }, now),
    ).toBe(false);
  });
});

describe('lead claim lock (D5)', () => {
  const now = new Date('2026-12-17T10:00:00.000Z');

  it('is active only with a holder and an unexpired window', () => {
    expect(
      isLeadClaimActive(
        { claimedById: 'op-1', claimExpiresAt: '2026-12-17T10:01:00.000Z' },
        now,
      ),
    ).toBe(true);
    expect(
      isLeadClaimActive(
        { claimedById: 'op-1', claimExpiresAt: '2026-12-17T09:59:00.000Z' },
        now,
      ),
    ).toBe(false);
    expect(isLeadClaimActive({ claimedById: null, claimExpiresAt: null }, now)).toBe(false);
    expect(isLeadClaimActive({}, now)).toBe(false);
  });

  it('builds holder initials from the operator name', () => {
    expect(leadHolderInitials('Operator A')).toBe('OA');
    expect(leadHolderInitials('Boss')).toBe('B');
    expect(leadHolderInitials('  ')).toBe('?');
  });
});

import {
  normalizeLead,
  normalizeLeadAssignees,
  normalizeLeadClaimState,
  normalizeLeadsPage,
} from './leads';

describe('leads normalisation (black-screen root)', () => {
  it('accepts bare array / items envelope / missing meta', () => {
    expect(normalizeLeadsPage(null).data).toEqual([]);
    expect(normalizeLeadsPage(null).meta.total).toBe(0);
    const page = normalizeLeadsPage({
      items: [{ id: '1', name: null, status: null, source: 'landing_form' }],
    });
    expect(page.data[0].name).toBe('Unnamed lead');
    expect(page.data[0].status).toBe('NEW');
    expect(page.data[0].source).toBe('Landing Form');
    expect(page.meta).toMatchObject({ page: 1, total: 1, totalPages: 1 });
  });

  it('normalises claim state and assignees defensively', () => {
    expect(normalizeLeadClaimState(null).pendingRequests).toEqual([]);
    expect(
      normalizeLeadClaimState({ pendingRequests: [null, { id: 'r1' }] })
        .pendingRequests[0].requestedByName,
    ).toBe('Another operator');
    expect(normalizeLeadAssignees({ data: [{ name: 'No id' }] })).toEqual([]);
    expect(normalizeLead({ claimedBy: 'uuid-string' }).claimedBy).toBeNull();
  });
});
