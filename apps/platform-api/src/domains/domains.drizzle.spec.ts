import type { PlatformTx } from '../database';
import {
  mainHostForTenant,
  markDomainChecked,
  ownedDomainId,
  pendingVerificationDomains,
  probeDomainByHost,
  redirectDomainByHost,
  removeDomainRow,
  setDomainRedirectRow,
  setMainDomainRow,
  tenantStatusBySlug,
  tlsDomainByHost,
  verifyDomainRow,
} from './domains.drizzle';

/**
 * Fake-tx spec for domains.reads: captures SQL + params and pins the
 * exact select shapes, the never-select-verificationToken guarantee,
 * and the poll cutoff wall-time binding. Real-DB shape proof is the
 * golden harness's job, not this.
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

function expectNoSecrets(calls: CapturedCall[]) {
  for (const call of calls) {
    expect(call.text).not.toContain('verificationToken');
    expect(call.text).not.toMatch(/SELECT \*/);
  }
}

describe('domains drizzle reads', () => {
  it('redirectDomainByHost maps tenant status, null when absent', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          tenantId: 't1',
          type: 'CUSTOM',
          role: 'REDIRECT',
          status: 'VERIFIED',
          isPrimary: false,
          tenant_status: 'ACTIVE',
        },
      ],
      [],
    ]);
    await expect(redirectDomainByHost(tx, 'www.example.com')).resolves.toEqual({
      tenantId: 't1',
      type: 'CUSTOM',
      role: 'REDIRECT',
      status: 'VERIFIED',
      isPrimary: false,
      tenant: { status: 'ACTIVE' },
    });
    await expect(redirectDomainByHost(tx, 'nope.example.com')).resolves.toBeNull();
    expect(calls[0].params).toEqual(['www.example.com']);
    expectNoSecrets(calls);
  });

  it('mainHostForTenant / tls / slug / probe / owned shapes', async () => {
    const { tx, calls } = fakeTx([
      [{ host: 'example.com' }],
      [{ type: 'SUBDOMAIN', status: 'PENDING', tenant_status: 'TRIAL' }],
      [{ status: 'ACTIVE' }],
      [{ type: 'CUSTOM', status: 'FAILED' }],
      [{ id: 'd1' }],
      [],
    ]);
    await expect(mainHostForTenant(tx, 't1')).resolves.toEqual({
      host: 'example.com',
    });
    await expect(tlsDomainByHost(tx, 'a.example.com')).resolves.toEqual({
      type: 'SUBDOMAIN',
      status: 'PENDING',
      tenant: { status: 'TRIAL' },
    });
    await expect(tenantStatusBySlug(tx, 'acme')).resolves.toEqual({
      status: 'ACTIVE',
    });
    await expect(probeDomainByHost(tx, 'b.example.com')).resolves.toEqual({
      type: 'CUSTOM',
      status: 'FAILED',
    });
    await expect(ownedDomainId(tx, 'd1', 't1')).resolves.toEqual({ id: 'd1' });
    await expect(ownedDomainId(tx, 'd2', 't1')).resolves.toBeNull();
    expect(calls[4].params).toEqual(['d1', 't1']);
    expectNoSecrets(calls);
  });

  it('pendingVerificationDomains binds cutoff as wall time, caps take', async () => {
    const { tx, calls } = fakeTx([[{ id: 'd1', tenantId: 't1' }]]);
    const cutoff = new Date('2026-12-17T10:00:00.000Z');
    await expect(pendingVerificationDomains(tx, cutoff)).resolves.toEqual([
      { id: 'd1', tenantId: 't1' },
    ]);
    expect(calls[0].text).toContain('"TenantDomainType"');
    expect(calls[0].params).toEqual([
      'PENDING',
      'FAILED',
      '2026-12-17T10:00:00.000',
      25,
    ]);
    expectNoSecrets(calls);
  });
});

describe('domains drizzle writes (P4-D)', () => {
  const NOW = new Date('2026-12-17T10:00:00.000Z');
  const row = {
    id: 'd1', tenantId: 't1', host: 'shop.example.com', type: 'CUSTOM',
    baseDomain: null, isPrimary: true, role: 'STANDARD', isApex: false,
    makePrimaryOnVerify: false, status: 'VERIFIED', tlsStatus: 'PENDING',
    verifiedAt: NOW, lastCheckedAt: NOW, createdAt: NOW, updatedAt: NOW,
  };

  it('verifyDomainRow demotes siblings then verifies, no secret in SQL', async () => {
    const { tx, calls } = fakeTx([[], [row]]);
    await expect(verifyDomainRow(tx, {
      tenantId: 't1', id: 'd1', now: NOW, isApex: false, promote: true,
    })).resolves.toEqual(row);
    expect(calls).toHaveLength(2);
    expect(calls[0].text).toContain('"isPrimary" = false');
    expect(calls[1].params).toContain('VERIFIED');
    expectNoSecrets(calls);
  });

  it('mark/setMain/setRedirect map rows; 0-row update is P2025', async () => {
    const a = fakeTx([[row]]);
    await expect(markDomainChecked(a.tx, 'd1', NOW, true)).resolves.toEqual(row);
    const b = fakeTx([[], [row]]);
    await expect(setMainDomainRow(b.tx, 't1', 'd1', NOW)).resolves.toEqual(row);
    const c = fakeTx([[row]]);
    await expect(setDomainRedirectRow(c.tx, 'd1', true, NOW)).resolves.toEqual(row);
    expect(c.calls[0].params).toContain('REDIRECT');
    const d = fakeTx([[]]);
    await expect(setDomainRedirectRow(d.tx, 'gone', true, NOW))
      .rejects.toMatchObject({ code: 'P2025' });
    expectNoSecrets([...a.calls, ...b.calls, ...c.calls, ...d.calls]);
  });

  it('removeDomainRow deletes + promotes subdomain; missing is P2025', async () => {
    const { tx, calls } = fakeTx([[{ id: 'd1' }], [{ id: 'sub1' }], []]);
    await expect(removeDomainRow(tx, {
      tenantId: 't1', id: 'd1', wasPrimary: true, now: NOW,
    })).resolves.toEqual({ deleted: true, domainId: 'd1' });
    expect(calls[0].text).toContain('DELETE FROM "TenantDomain"');
    expect(calls[2].params[0]).toBe('sub1');
    const gone = fakeTx([[]]);
    await expect(removeDomainRow(gone.tx, {
      tenantId: 't1', id: 'x', wasPrimary: false, now: NOW,
    })).rejects.toMatchObject({ code: 'P2025' });
    expectNoSecrets(calls);
  });
});
