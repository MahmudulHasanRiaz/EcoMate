import { EncryptionService } from '../common/utils/encryption';

/**
 * Payment-gateway credentials at rest (audit P1-2).
 *
 * Stored shape stays a flat JSON object with the SAME keys (admin
 * masking / credentialKeys logic is key-based and unchanged), but every
 * non-empty string value is AES-256-GCM encrypted under
 * APP_ENCRYPTION_KEY via EncryptionService, prefixed `enc:v1:`.
 * Legacy plaintext rows remain readable (decrypt passes them through)
 * and are re-encrypted on the next save, so no migration is needed.
 * A DB dump/backup leak no longer exposes live gateway secrets.
 */
const PREFIX = 'enc:v1:';
const encryption = new EncryptionService();

export function encryptGatewayCredentials(
  credentials: unknown,
): Record<string, unknown> {
  if (!credentials || typeof credentials !== 'object') return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(
    credentials as Record<string, unknown>,
  )) {
    out[key] =
      typeof value === 'string' &&
      value.trim() !== '' &&
      !value.startsWith(PREFIX)
        ? PREFIX + encryption.encrypt(value)
        : value;
  }
  return out;
}

export function decryptGatewayCredentials<T extends Record<string, any>>(
  credentials: unknown,
): T {
  if (!credentials || typeof credentials !== 'object') return {} as T;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(
    credentials as Record<string, unknown>,
  )) {
    out[key] =
      typeof value === 'string' && value.startsWith(PREFIX)
        ? encryption.decrypt(value.slice(PREFIX.length))
        : value;
  }
  return out as T;
}
