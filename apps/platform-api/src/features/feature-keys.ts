import { BadRequestException } from '@nestjs/common';
import {
  EXPLICIT_ONLY_FEATURE_KEYS,
  FEATURE_KEYS,
} from '@ecomate/shared-types';

/**
 * Feature-key validation against the catalogue (deep-read/platform-api
 * §8 gap 11: plan create/version used to accept arbitrary strings).
 *
 * The '*' wildcard is allowed: it is the platform's all-features marker,
 * honoured by every feature check (TenantEntitlementsService.canUse,
 * the domains custom_domain check, the tenant admin hasFeature). It is
 * not a catalogue key, but it is not an arbitrary string either.
 */
const KNOWN_KEYS = new Set<string>([...FEATURE_KEYS, '*']);

export function findUnknownFeatureKeys(keys: string[]): string[] {
  return [...new Set(keys.filter((key) => !KNOWN_KEYS.has(key)))];
}

export function assertKnownFeatureKeys(
  keys: string[] | undefined | null,
): void {
  if (!keys || keys.length === 0) return;
  // Explicit-only keys (store_migration) can never be bundled into a
  // plan/package — per-subscription unlock only (Boss 2026-12-21).
  const explicitOnly = keys.filter((key) =>
    EXPLICIT_ONLY_FEATURE_KEYS.has(key),
  );
  if (explicitOnly.length > 0) {
    throw new BadRequestException(
      `Feature key(s) ${explicitOnly.join(', ')} are explicit-only and cannot be included in a plan; unlock per subscription instead.`,
    );
  }
  const unknown = findUnknownFeatureKeys(keys);
  if (unknown.length > 0) {
    throw new BadRequestException(
      `Unknown feature key(s): ${unknown.join(', ')}. Pick from the feature catalogue.`,
    );
  }
}
