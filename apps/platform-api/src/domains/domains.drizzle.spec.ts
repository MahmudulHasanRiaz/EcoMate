import type { PlatformTx } from '../database';
import {
  mainHostForTenant,
  ownedDomainId,
  pendingVerificationDomains,
  probeDomainByHost,
  redirectDomainByHost,
  tenantStatusBySlug,
  tlsDomainByHost,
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
