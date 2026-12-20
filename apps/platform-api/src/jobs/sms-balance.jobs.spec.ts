import { BillingJobsService, JOB_NAMES } from './billing-jobs.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

/**
 * SMS-balance jobs only (sms-balance-expiry + sms-balance-reconcile).
 * Mirror of email-balance.jobs.spec.ts. Unlike the email expiry job,
 * there is NO expiry-warning half — no SMS expiry-warning template
 * exists; the console overview surfaces expiring lots instead.
 */
function buildService() {
  const smsBalance = {
    expireLots: jest.fn(async () => ({
      lotsExpired: 3,
      smsExpired: 41,
      tenantsAffected: 2,
    })),
    reconcile: jest.fn(async () => ({ checked: 12, drifted: 1 })),
  };
  const service = new BillingJobsService(
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    smsBalance as any,
  );
  return { service, smsBalance };
}

describe('BillingJobsService — sms-balance jobs', () => {
  it('registers both sms-balance jobs', () => {
    expect(JOB_NAMES).toContain('sms-balance-expiry');
    expect(JOB_NAMES).toContain('sms-balance-reconcile');
    const { service } = buildService();
    const names = service.status().jobs.map((j) => j.name);
    expect(names).toContain('sms-balance-expiry');
    expect(names).toContain('sms-balance-reconcile');
  });

  it('sms-balance-expiry expires lots, reporting counts (no warnings)', async () => {
    const { service, smsBalance } = buildService();
    const result = await service.runJob('sms-balance-expiry');
    expect(result.errors).toEqual([]);
    expect(result.counts).toEqual({
      lotsExpired: 3,
      smsExpired: 41,
      tenantsAffected: 2,
    });
    expect(smsBalance.expireLots).toHaveBeenCalledTimes(1);
  });

  it('sms-balance-reconcile reports checked + drifted counts', async () => {
    const { service, smsBalance } = buildService();
    const result = await service.runJob('sms-balance-reconcile');
    expect(result.errors).toEqual([]);
    expect(result.counts).toEqual({
      accountsChecked: 12,
      accountsDrifted: 1,
    });
    expect(smsBalance.reconcile).toHaveBeenCalledTimes(1);
  });

  it('records the error (not a throw) when the expiry job fails', async () => {
    const { service, smsBalance } = buildService();
    smsBalance.expireLots.mockRejectedValueOnce(new Error('db down'));
    const result = await service.runJob('sms-balance-expiry');
    expect(result.errors).toEqual(['db down']);
    const status = service
      .status()
      .jobs.find((j) => j.name === 'sms-balance-expiry');
    expect(status?.lastError).toBe('db down');
    expect(status?.lastResult?.errors).toEqual(['db down']);
  });
});
