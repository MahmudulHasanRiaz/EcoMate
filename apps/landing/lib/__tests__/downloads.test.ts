import { describe, expect, it } from 'vitest';
import {
  downloadHref,
  formatBuiltDate,
  formatSize,
  parseDownloadsManifest,
} from '../downloads';

describe('parseDownloadsManifest', () => {
  it('keeps valid builds and drops invalid rows', () => {
    const manifest = parseDownloadsManifest({
      generatedAt: '2026-12-03T00:00:00Z',
      commit: 'abc1234',
      version: '1.0.1+7',
      builds: [
        {
          app: 'ecomate',
          display: 'EcoMate',
          platform: 'android',
          file: 'EcoMate.apk',
          size: 76000000,
          sha256: 'deadbeef',
          builtAt: '2026-12-03T00:00:00Z',
        },
        { app: 'broken' },
      ],
    });
    expect(manifest?.version).toBe('1.0.1+7');
    expect(manifest?.builds).toHaveLength(1);
    expect(manifest?.builds[0].file).toBe('EcoMate.apk');
  });

  it('returns null for non-manifest data', () => {
    expect(parseDownloadsManifest(null)).toBeNull();
    expect(parseDownloadsManifest({})).toBeNull();
    expect(parseDownloadsManifest('nope')).toBeNull();
  });
});

describe('download helpers', () => {
  it('builds a /downloads href', () => {
    expect(
      downloadHref({
        app: 'pos',
        display: 'EcoMate POS',
        platform: 'windows',
        file: 'EcoMate-POS-Windows.zip',
        size: 1,
        sha256: '',
        builtAt: '',
      }),
    ).toBe('/downloads/EcoMate-POS-Windows.zip');
  });

  it('formats size and date, empty on invalid', () => {
    expect(formatSize(76 * 1024 * 1024)).toBe('76.0 MB');
    expect(formatSize(0)).toBe('');
    expect(formatBuiltDate('2026-12-03T00:00:00Z')).toContain('2026');
    expect(formatBuiltDate('junk')).toBe('');
  });
});
