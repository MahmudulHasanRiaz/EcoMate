import { gatewayFeatureFor, paymentOptionFeatureFor, isPipraPayConfigured } from '../gateway-feature';

describe('gatewayFeatureFor (packaging classification)', () => {
  it('COD/cash is gateway_cod', () => {
    expect(gatewayFeatureFor({ code: 'cash', type: 'cash', paymentOptionType: 'CASH_ON_DELIVERY' })).toBe('gateway_cod');
    expect(gatewayFeatureFor({ code: 'cod' })).toBe('gateway_cod');
    expect(gatewayFeatureFor({ code: 'custom_cod', paymentOptionType: 'CASH_ON_DELIVERY' })).toBe('gateway_cod');
  });
  it('manual wallets/bank/custom are gateway_manual, not per-provider API keys', () => {
    for (const code of ['bkash', 'nagad', 'rocket', 'upay', 'cellfin', 'bank', 'my_wallet']) {
      expect(gatewayFeatureFor({ code, type: 'manual', paymentOptionType: 'FULL_PAYMENT' })).toBe('gateway_manual');
    }
  });
  it('API providers keep per-provider keys', () => {
    expect(gatewayFeatureFor({ code: 'bkash_pgw', type: 'api' })).toBe('gateway_bkash');
    expect(gatewayFeatureFor({ code: 'piprapay', type: 'api' })).toBe('gateway_piprapay');
    expect(gatewayFeatureFor({ code: 'sslcommerz', type: 'api' })).toBe('gateway_sslcommerz');
  });
  it('only the COD payment option is option-gated', () => {
    expect(paymentOptionFeatureFor('CASH_ON_DELIVERY')).toBe('gateway_cod');
    expect(paymentOptionFeatureFor('FULL_PAYMENT')).toBeNull();
    expect(paymentOptionFeatureFor('PARTIAL_PAYMENT')).toBeNull();
  });
  it('piprapay configured only with valid baseUrl + apiKey', () => {
    expect(isPipraPayConfigured({ baseUrl: 'https://pay.example.com', apiKey: 'k' })).toBe(true);
    expect(isPipraPayConfigured({ baseUrl: '', apiKey: 'k' })).toBe(false);
    expect(isPipraPayConfigured({ baseUrl: 'https://pay.example.com', apiKey: '' })).toBe(false);
    expect(isPipraPayConfigured({ baseUrl: 'not a url', apiKey: 'k' })).toBe(false);
    expect(isPipraPayConfigured(null)).toBe(false);
  });
});
