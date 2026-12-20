import {
  createCipheriv,
  createDecipheriv,
  generateKeyPairSync,
  randomBytes,
  scryptSync,
  sign as cryptoSign,
  verify as cryptoVerify,
  createPrivateKey,
  createPublicKey,
} from 'crypto';
import {
  canonicalJson,
  manifestDigest,
  sha256Hex,
  type MigrationManifest,
} from './migration-protocol';

/**
 * `.ecomate` package v1: encrypted + signed container.
 *
 * Layout: header JSON line + '\n' + AES-256-GCM ciphertext.
 * Header carries the manifest, salt, iv, auth tag and an Ed25519
 * signature over canonicalJson(manifest)+sha256(ciphertext). The key is
 * scrypt(passphrase, salt) for file transport; for online transport the
 * passphrase is the one-time session secret exchanged at claim time, so
 * secrets inside (password hashes, gateway/courier/SMTP credentials)
 * are never plaintext on the wire or at rest.
 *
 * Chunked/resumable transfer operates on the ciphertext bytes: each
 * chunk is sha256-verified before assembly (see planChunks), and GCM
 * tag verification on the assembled whole rejects any tampering.
 */

export const PACKAGE_MAGIC = 'ECOMATE-MIGRATION';
export const PACKAGE_VERSION = 1;

export interface PackageHeader {
  magic: typeof PACKAGE_MAGIC;
  version: number;
  manifest: MigrationManifest;
  kdf: 'scrypt';
  salt: string;
  iv: string;
  authTag: string;
  ciphertextSha256: string;
  /** Ed25519 public key (SPKI DER, base64) of the source signer. */
  signerPublicKey: string;
  /** Ed25519 signature (base64) over the signed payload below. */
  signature: string;
}

function signedPayload(header: Omit<PackageHeader, 'signature'>): Buffer {
  return Buffer.from(
    canonicalJson({
      manifest: header.manifest,
      ciphertextSha256: header.ciphertextSha256,
      signerPublicKey: header.signerPublicKey,
    }),
    'utf8',
  );
}

function deriveKey(passphrase: string, salt: Buffer): Buffer {
  if (!passphrase || passphrase.length < 12) {
    throw new Error('Migration package passphrase must be at least 12 characters');
  }
  return scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
}

export interface SigningKeyPair {
  privateKeyPem: string;
  publicKeyBase64: string;
}

export function generateSigningKeyPair(): SigningKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyBase64: publicKey
      .export({ type: 'spki', format: 'der' })
      .toString('base64'),
  };
}

export function packMigrationPackage(opts: {
  /** Plaintext payload (segment bundle). Never logged. */
  payload: Buffer;
  manifest: Omit<MigrationManifest, 'manifestSha256'>;
  passphrase: string;
  signingKey: SigningKeyPair;
}): Buffer {
  const manifest: MigrationManifest = {
    ...opts.manifest,
    manifestSha256: manifestDigest(opts.manifest),
  };
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(opts.passphrase, salt), iv);
  const ciphertext = Buffer.concat([
    cipher.update(opts.payload),
    cipher.final(),
  ]);
  const headerWithoutSig: Omit<PackageHeader, 'signature'> = {
    magic: PACKAGE_MAGIC,
    version: PACKAGE_VERSION,
    manifest,
    kdf: 'scrypt',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'),
    ciphertextSha256: sha256Hex(ciphertext),
    signerPublicKey: opts.signingKey.publicKeyBase64,
  };
  const signature = cryptoSign(
    null,
    signedPayload(headerWithoutSig),
    createPrivateKey(opts.signingKey.privateKeyPem),
  ).toString('base64');
  const header: PackageHeader = { ...headerWithoutSig, signature };
  return Buffer.concat([
    Buffer.from(`${JSON.stringify(header)}\n`, 'utf8'),
    ciphertext,
  ]);
}

export function unpackMigrationPackage(
  pkg: Buffer,
  passphrase: string,
): { manifest: MigrationManifest; payload: Buffer } {
  const nl = pkg.indexOf(0x0a);
  if (nl <= 0) throw new Error('Invalid .ecomate package: missing header');
  let header: PackageHeader;
  try {
    header = JSON.parse(pkg.subarray(0, nl).toString('utf8'));
  } catch {
    throw new Error('Invalid .ecomate package: header is not JSON');
  }
  if (header.magic !== PACKAGE_MAGIC || header.version !== PACKAGE_VERSION) {
    throw new Error(
      `Unsupported .ecomate package: ${header.magic} v${header.version}`,
    );
  }
  const { manifestSha256, ...manifestRest } = header.manifest;
  if (manifestDigest(manifestRest) !== manifestSha256) {
    throw new Error('Invalid .ecomate package: manifest digest mismatch');
  }
  const ciphertext = pkg.subarray(nl + 1);
  if (sha256Hex(ciphertext) !== header.ciphertextSha256) {
    throw new Error('Invalid .ecomate package: ciphertext checksum mismatch');
  }
  const { signature, ...headerWithoutSig } = header;
  const ok = cryptoVerify(
    null,
    signedPayload(headerWithoutSig),
    createPublicKey({
      key: Buffer.from(header.signerPublicKey, 'base64'),
      type: 'spki',
      format: 'der',
    }),
    Buffer.from(signature, 'base64'),
  );
  if (!ok) throw new Error('Invalid .ecomate package: signature mismatch');

  const decipher = createDecipheriv(
    'aes-256-gcm',
    deriveKey(passphrase, Buffer.from(header.salt, 'base64')),
    Buffer.from(header.iv, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(header.authTag, 'base64'));
  const payload = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
  return { manifest: header.manifest, payload };
}
