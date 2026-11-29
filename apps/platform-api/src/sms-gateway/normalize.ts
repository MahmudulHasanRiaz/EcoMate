import { SmsGatewayError } from './sms-gateway.types';

/**
 * Normalize a BD mobile to the provider form 8801XXXXXXXXX.
 * Accepts +8801XXXXXXXXX, 8801XXXXXXXXX, 01XXXXXXXXX (with spaces or
 * dashes). Throws SmsGatewayError('invalid_number') otherwise.
 */
export function normalizeBdMobile(raw: string): string {
  const digits = raw.replace(/[\s\-()]/g, '');
  let normalized = digits;
  if (normalized.startsWith('+')) normalized = normalized.slice(1);
  if (normalized.startsWith('01')) normalized = `880${normalized.slice(1)}`;
  if (!/^8801[3-9]\d{8}$/.test(normalized)) {
    throw new SmsGatewayError(
      'invalid_number',
      'Phone number must be a Bangladeshi mobile (01XXXXXXXXX).',
    );
  }
  return normalized;
}
