// The controller's service graph pulls optional native/cloud deps that
// are absent in some test environments; the redaction helpers under
// test are pure, so stub the heavy modules.
jest.mock('../storage/storage.service', () => ({ StorageService: class {} }));
jest.mock('../media/media.service', () => ({ MediaService: class {} }));
jest.mock('../media/media-resolver.service', () => ({
  MediaResolverService: class {},
}));
jest.mock('../cache-purge/cache-purge.service', () => ({
  CachePurgeService: class {},
}));

import {
  isSecretSettingKey,
  redactSecretSettings,
} from './system-settings.controller';

describe('system-settings secret redaction (2026-12-09 audit)', () => {
  it('classifies credential-bearing keys as secret', () => {
    for (const key of [
      'storage_r2_secret_key',
      'courier_hoorin_api_key',
      'marketing_app_secret',
      'marketing_webhook_app_secret',
      'tracking_ga4_api_secret',
      'tracking_meta_access_token',
      'smtp_pass',
    ]) {
      expect(isSecretSettingKey(key)).toBe(true);
    }
  });

  it('does not classify ordinary settings as secret', () => {
    for (const key of [
      'storefront_url',
      'canonical_domain',
      'storage_r2_bucket',
      'storage_r2_endpoint',
      'menu_config',
    ]) {
      expect(isSecretSettingKey(key)).toBe(false);
    }
  });

  it('redacts values, reports presence, keeps ordinary settings', () => {
    const map = redactSecretSettings({
      storage_r2_secret_key: 'live-secret',
      storage_r2_bucket: 'media',
      smtp_pass: '********',
      marketing_app_secret: '',
    });
    expect(map['storage_r2_secret_key']).toBe('');
    expect(map['storage_r2_secret_key_set']).toBe('true');
    expect(map['storage_r2_bucket']).toBe('media');
    expect(map['smtp_pass']).toBe('********');
    expect(map['marketing_app_secret_set']).toBeUndefined();
  });
});
