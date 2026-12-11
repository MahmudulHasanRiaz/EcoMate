import {
  guestCheckoutFieldError,
  guestPaymentError,
} from './guest-checkout-validation';

const noRequired = {
  districtRequired: false,
  thanaRequired: false,
  emailRequired: false,
};
const guest = {
  guestName: 'Rahim',
  guestPhone: '01712345678',
  shippingAddress: { fullAddress: 'House 1, Dhaka' },
  isCustomer: false,
};

describe('guestCheckoutFieldError', () => {
  it('accepts a complete guest checkout', () => {
    expect(guestCheckoutFieldError(guest, noRequired)).toBeNull();
  });

  it('requires name, phone and address for guests', () => {
    expect(guestCheckoutFieldError({ ...guest, guestName: ' ' }, noRequired)).toMatch(/Name/);
    expect(guestCheckoutFieldError({ ...guest, guestPhone: undefined }, noRequired)).toMatch(/Phone/);
    expect(guestCheckoutFieldError({ ...guest, shippingAddress: {} }, noRequired)).toMatch(/address/i);
  });

  it('accepts shippingAddress.address as the address field', () => {
    expect(
      guestCheckoutFieldError(
        { ...guest, shippingAddress: { address: 'Road 2' } },
        noRequired,
      ),
    ).toBeNull();
  });

  it('enforces tenant-required district/thana/email', () => {
    const settings = { districtRequired: true, thanaRequired: true, emailRequired: true };
    expect(guestCheckoutFieldError(guest, settings)).toMatch(/District/);
    expect(
      guestCheckoutFieldError({ ...guest, district: 'Dhaka' }, settings),
    ).toMatch(/Thana/);
    expect(
      guestCheckoutFieldError(
        { ...guest, district: 'Dhaka', thana: 'Mirpur' },
        settings,
      ),
    ).toMatch(/Email/);
    expect(
      guestCheckoutFieldError(
        { ...guest, district: 'Dhaka', thana: 'Mirpur', guestEmail: 'a@b.com' },
        settings,
      ),
    ).toBeNull();
  });

  it('district may arrive inside shippingAddress', () => {
    expect(
      guestCheckoutFieldError(
        { ...guest, shippingAddress: { fullAddress: 'H1', district: 'Khulna' } },
        { ...noRequired, districtRequired: true },
      ),
    ).toBeNull();
  });

  it('logged-in customers need no guest name/phone but still need address', () => {
    expect(
      guestCheckoutFieldError(
        { shippingAddress: { fullAddress: 'H1' }, isCustomer: true },
        noRequired,
      ),
    ).toBeNull();
    expect(
      guestCheckoutFieldError({ shippingAddress: {}, isCustomer: true }, noRequired),
    ).toMatch(/address/i);
  });
});

describe('guestPaymentError', () => {
  const options = [
    { type: 'CASH_ON_DELIVERY', enabled: true },
    { type: 'FULL_PAYMENT', enabled: true },
    { type: 'PARTIAL_PAYMENT', enabled: false },
  ];
  const gateways = [
    { code: 'cash', enabled: true, paymentOptionType: 'CASH_ON_DELIVERY' },
    { code: 'bkash', enabled: false, paymentOptionType: 'FULL_PAYMENT' },
    { code: 'sslcommerz', enabled: true, paymentOptionType: 'FULL_PAYMENT' },
  ];

  it('absent option defaults to COD and passes', () => {
    expect(guestPaymentError({ options, gateways })).toBeNull();
    expect(
      guestPaymentError({ paymentOptionType: 'CASH_ON_DELIVERY', gatewayCode: 'cod', options, gateways }),
    ).toBeNull();
  });

  it('rejects a disabled payment option', () => {
    expect(
      guestPaymentError({ paymentOptionType: 'PARTIAL_PAYMENT', gatewayCode: 'sslcommerz', options, gateways }),
    ).toMatch(/payment option/i);
  });

  it('rejects disabled or unknown gateways for guests', () => {
    expect(
      guestPaymentError({ paymentOptionType: 'FULL_PAYMENT', gatewayCode: 'bkash', options, gateways }),
    ).toMatch(/gateway/i);
    expect(
      guestPaymentError({ paymentOptionType: 'FULL_PAYMENT', gatewayCode: 'nagad', options, gateways }),
    ).toMatch(/gateway/i);
  });

  it('requires a gateway for online payment and a matching option type', () => {
    expect(
      guestPaymentError({ paymentOptionType: 'FULL_PAYMENT', options, gateways }),
    ).toMatch(/gateway/i);
    expect(
      guestPaymentError({ paymentOptionType: 'CASH_ON_DELIVERY', gatewayCode: 'sslcommerz', options, gateways }),
    ).toMatch(/does not support/i);
    expect(
      guestPaymentError({ paymentOptionType: 'FULL_PAYMENT', gatewayCode: 'sslcommerz', options, gateways }),
    ).toBeNull();
  });

  it('unconfigured option rows default to enabled (public config parity)', () => {
    expect(
      guestPaymentError({ paymentOptionType: 'CASH_ON_DELIVERY', options: [], gateways: [] }),
    ).toBeNull();
  });
});

describe('guestPaymentError — packaging entitlement', () => {
  const options = [
    { type: 'FULL_PAYMENT', enabled: true },
    { type: 'CASH_ON_DELIVERY', enabled: true },
  ];
  const gateways = [
    { code: 'cash', enabled: true, paymentOptionType: 'CASH_ON_DELIVERY', type: 'cash' },
    { code: 'bkash', enabled: true, paymentOptionType: 'FULL_PAYMENT', type: 'manual' },
    { code: 'piprapay', enabled: true, paymentOptionType: 'FULL_PAYMENT', type: 'api', credentials: { baseUrl: '', apiKey: '' } },
  ];
  const only = (...allowed: string[]) => (f: string) => allowed.includes(f);
  it('COD rejected without gateway_cod (incl. absent option default)', () => {
    expect(guestPaymentError({ options, gateways, canUseFeature: only('gateway_manual') })).toMatch(/not available/i);
    expect(guestPaymentError({ paymentOptionType: 'CASH_ON_DELIVERY', gatewayCode: 'cash', options, gateways, canUseFeature: only() })).toMatch(/not available/i);
    expect(guestPaymentError({ paymentOptionType: 'CASH_ON_DELIVERY', gatewayCode: 'cash', options, gateways, canUseFeature: only('gateway_cod') })).toBeNull();
  });
  it('manual gateway rejected without gateway_manual', () => {
    expect(guestPaymentError({ paymentOptionType: 'FULL_PAYMENT', gatewayCode: 'bkash', options, gateways, canUseFeature: only('gateway_bkash') })).toMatch(/not available/i);
    expect(guestPaymentError({ paymentOptionType: 'FULL_PAYMENT', gatewayCode: 'bkash', options, gateways, canUseFeature: only('gateway_manual') })).toBeNull();
  });
  it('unconfigured piprapay rejected even when entitled', () => {
    expect(guestPaymentError({ paymentOptionType: 'FULL_PAYMENT', gatewayCode: 'piprapay', options, gateways, canUseFeature: only('gateway_piprapay') })).toMatch(/not available/i);
  });
});
