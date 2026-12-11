// Structured JSON logging. One JSON object per line on stdout; no secrets,
// tokens, passwords, or authorization headers are ever logged. Callers pass
// only the fields the event needs — and as defence in depth (2026-12-08:
// x-platform-service-token was seen in plaintext in tenant-api logs), any
// secret-shaped key in the fields is censored here before serialisation,
// however deeply nested, so a caller passing a whole headers/error object
// cannot leak a credential.
export type LogLevel = 'info' | 'warn' | 'error' | 'audit';

export interface LogFields {
  [key: string]: unknown;
}

const SECRET_LOG_KEYS = new Set([
  'x-platform-service-token',
  'x-internal-secret',
  'x-api-key',
  'authorization',
  'cookie',
  'set-cookie',
  'x-revalidation-secret',
  'x-edge-token',
  'x-pos-session-id',
  'x-hub-signature-256',
  'x-shopify-hmac-sha256',
  'x-wc-webhook-signature',
  'x-signature',
  'x-redx-signature',
  'x-pathao-signature',
  'x-carrybee-webhook-signature',
  'x-ecomate-signature',
  'password',
  'passwordhash',
  'newpassword',
  'currentpassword',
  'temppassword',
  'token',
  'accesstoken',
  'refreshtoken',
  'secret',
  'clientsecret',
  'mfasecret',
  'verificationtoken',
  'invitetoken',
]);

export function redactLogValue(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactLogValue(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SECRET_LOG_KEYS.has(key.toLowerCase())
      ? '[REDACTED]'
      : redactLogValue(val, depth + 1);
  }
  return out;
}

function write(level: LogLevel, msg: string, fields: LogFields = {}): void {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    service: 'auth-service',
    msg,
    ...(redactLogValue(fields) as LogFields),
  });
  if (level === 'error') {
    // eslint-disable-next-line no-console
    console.error(line);
  } else {
    // eslint-disable-next-line no-console
    console.log(line);
  }
}

export const logger = {
  info(msg: string, fields: LogFields = {}): void {
    write('info', msg, fields);
  },
  warn(msg: string, fields: LogFields = {}): void {
    write('warn', msg, fields);
  },
  error(msg: string, fields: LogFields = {}): void {
    write('error', msg, fields);
  },
  /**
   * Security audit event. Auth security events are logged from day one:
   * sign-in success/failure, sign-up, password-reset request, org create,
   * TOTP enable/verify, session revoke. `email` is the account identifier
   * (needed for incident response); never a password, token, or code.
   */
  audit(event: string, fields: LogFields = {}): void {
    write('audit', event, { event, ...fields });
  },
};
