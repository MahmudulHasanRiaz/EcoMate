import {
  DEFAULT_ORDER_SMS_STATUS_TEMPLATES,
  defaultOrderSmsStatusTemplate,
  normalizeBdMobile,
  ORDER_SMS_STATUSES,
  RECOMMENDED_ORDER_SMS_STATUSES,
  renderOrderSmsTemplate,
  smsSegments,
  validateOrderSmsTemplate,
} from './order-sms-template';

describe('order-sms-template', () => {
  it('renders known variables and collapses whitespace', () => {
    expect(
      renderOrderSmsTemplate(
        'Order {{order_id}}  {{status}} {{tracking_code}}',
        {
          order_id: '#1001',
          status: 'Shipping',
        },
      ),
    ).toBe('Order #1001 Shipping');
  });

  it('rejects unknown and malformed variables on save', () => {
    expect(validateOrderSmsTemplate('Total {{totla}}')).toMatch(/unknown/);
    expect(validateOrderSmsTemplate('Hi {{Order ID}}')).toMatch(/malformed/);
    expect(validateOrderSmsTemplate('')).toMatch(/non-empty/);
    expect(validateOrderSmsTemplate('Order {{order_id}} confirmed')).toBeNull();
  });

  it('counts GSM-7 and Bengali Unicode segments like the platform relay', () => {
    expect(smsSegments('a'.repeat(160))).toBe(1);
    expect(smsSegments('a'.repeat(161))).toBe(2);
    expect(smsSegments('€'.repeat(80))).toBe(1); // extension chars count double
    expect(smsSegments('€'.repeat(81))).toBe(2);
    expect(smsSegments('অ'.repeat(70))).toBe(1);
    expect(smsSegments('অ'.repeat(71))).toBe(2);
    expect(smsSegments('')).toBe(0);
  });

  it('has a ready valid template for every canonical status', () => {
    expect(ORDER_SMS_STATUSES).toHaveLength(16);
    for (const status of ORDER_SMS_STATUSES) {
      const template = DEFAULT_ORDER_SMS_STATUS_TEMPLATES[status];
      expect(template).toBeTruthy();
      expect(validateOrderSmsTemplate(template)).toBeNull();
      // Shared sender number: store name leads, short 1-segment default.
      expect(template.startsWith('{{store_name}}:')).toBe(true);
      expect(
        smsSegments(
          renderOrderSmsTemplate(template, {
            store_name: 'Jannat Fashion House',
            order_id: '#1001',
            status,
            total: '1,250',
            tracking_code: 'SF123456789',
          }),
        ),
      ).toBe(1);
    }
    expect(RECOMMENDED_ORDER_SMS_STATUSES).toEqual([
      'Confirmed',
      'Shipping',
      'Delivered',
      'Cancelled',
    ]);
    // Custom tenant status falls back to the generic template.
    expect(defaultOrderSmsStatusTemplate('VIP Review')).toContain('{{status}}');
  });

  it('normalizes BD mobiles and rejects non-BD numbers', () => {
    expect(normalizeBdMobile('01712345678')).toBe('+8801712345678');
    expect(normalizeBdMobile('+880 1712-345678')).toBe('+8801712345678');
    expect(normalizeBdMobile('8801712345678')).toBe('+8801712345678');
    expect(normalizeBdMobile('01212345678')).toBeNull();
    expect(normalizeBdMobile('+14155552671')).toBeNull();
    expect(normalizeBdMobile(null)).toBeNull();
  });
});
