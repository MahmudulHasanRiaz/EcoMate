import {
  normalizeFolder,
  isValidFolder,
  categoryOfMedia,
  categoryOfFolder,
  storageDisplayPath,
  BUILTIN_CATEGORY_IDS,
} from './media-folders';

describe('media folders: normalizeFolder', () => {
  it('returns "" for the library root', () => {
    expect(normalizeFolder(undefined)).toBe('');
    expect(normalizeFolder(null)).toBe('');
    expect(normalizeFolder('')).toBe('');
    expect(normalizeFolder('/')).toBe('');
    expect(normalizeFolder('  ')).toBe('');
  });

  it('normalises slashes and keeps nested paths', () => {
    expect(normalizeFolder('products/summer-sale')).toBe('products/summer-sale');
    expect(normalizeFolder('/products/summer-sale/')).toBe('products/summer-sale');
    expect(normalizeFolder('products//summer-sale')).toBe('products/summer-sale');
    expect(normalizeFolder('my folder/sub folder')).toBe('my folder/sub folder');
  });

  it('rejects path escape and traversal', () => {
    expect(() => normalizeFolder('../etc')).toThrow('Invalid folder name');
    expect(() => normalizeFolder('products/../../etc')).toThrow('Invalid folder name');
    expect(() => normalizeFolder('products/..')).toThrow('Invalid folder name');
    expect(() => normalizeFolder('a\\..\\b')).toThrow('Invalid folder name');
  });

  it('rejects reserved first segments that could escape the tenant root or collide', () => {
    for (const reserved of [
      't',
      'tenants',
      'uploads',
      'api',
      'derivatives',
      'backups',
      'courier-settlement',
      'private-local',
      'private-r2',
    ]) {
      expect(() => normalizeFolder(reserved)).toThrow('reserved');
      expect(() => normalizeFolder(`${reserved}/x`)).toThrow('reserved');
    }
  });

  it('rejects over-deep paths and bad segment characters', () => {
    expect(() => normalizeFolder('a/b/c/d/e/f')).toThrow('too deep');
    expect(normalizeFolder('a/b/c/d/e')).toBe('a/b/c/d/e');
    expect(() => normalizeFolder('a/b$c')).toThrow('Invalid folder name');
    expect(normalizeFolder('a/')).toBe('a');
    expect(isValidFolder('products/summer')).toBe(true);
    expect(isValidFolder('../x')).toBe(false);
    expect(isValidFolder(42)).toBe(false);
  });

  it('exposes the built-in category roots', () => {
    expect([...BUILTIN_CATEGORY_IDS].sort()).toEqual([
      'branding',
      'inbox',
      'products',
    ]);
  });
});

describe('media folders: categories', () => {
  it('derives the category from the folder root', () => {
    expect(categoryOfFolder('products/summer')).toBe('products');
    expect(categoryOfFolder('branding')).toBe('branding');
    expect(categoryOfFolder('inbox/voice')).toBe('inbox');
    expect(categoryOfFolder('')).toBe('general');
    expect(categoryOfFolder('my-custom-folder')).toBe('general');
    expect(categoryOfFolder('products')).toBe('products');
  });

  it('falls back to attachment types for legacy folder-less rows', () => {
    expect(categoryOfMedia('', [{ entityType: 'product' }])).toBe('products');
    expect(categoryOfMedia('', [{ entityType: 'variant' }])).toBe('products');
    expect(categoryOfMedia('', [{ entityType: 'combo' }])).toBe('products');
    expect(categoryOfMedia('', [{ entityType: 'category' }])).toBe('products');
    expect(categoryOfMedia('', [{ entityType: 'storefront' }])).toBe('branding');
    expect(categoryOfMedia('', [])).toBe('general');
    expect(categoryOfMedia(null, null)).toBe('general');
    // The folder wins over attachments.
    expect(categoryOfMedia('inbox', [{ entityType: 'product' }])).toBe('inbox');
  });
});

describe('media folders: storageDisplayPath', () => {
  const TENANT = '11111111-1111-4111-8111-111111111111';

  it('maps tenant-prefixed local keys to tenants/<id>/…', () => {
    expect(
      storageDisplayPath(`/uploads/t/${TENANT}/products/photo.jpg`),
    ).toBe(`tenants/${TENANT}/products/photo.jpg`);
    expect(
      storageDisplayPath(`/uploads/t/${TENANT}/inbox/voice.mp3`),
    ).toBe(`tenants/${TENANT}/inbox/voice.mp3`);
  });

  it('maps the new delivery URL form to tenants/<id>/…', () => {
    expect(
      storageDisplayPath(
        `/api/files?key=${encodeURIComponent(`tenants/${TENANT}/products/photo.jpg`)}`,
      ),
    ).toBe(`tenants/${TENANT}/products/photo.jpg`);
  });

  it('maps tenant-prefixed R2 URLs the same way', () => {
    expect(
      storageDisplayPath(`https://cdn.example.test/t/${TENANT}/branding/logo.png`),
    ).toBe(`tenants/${TENANT}/branding/logo.png`);
  });

  it('shows legacy flat files under general when the tenant is known', () => {
    expect(storageDisplayPath('/uploads/legacy.png', TENANT)).toBe(
      `tenants/${TENANT}/general/legacy.png`,
    );
    expect(storageDisplayPath('/uploads/legacy.png')).toBe('legacy.png');
  });

  it('returns foreign URLs unchanged', () => {
    const foreign = 'https://cdn.someone-else.example/photo.png';
    expect(storageDisplayPath(foreign, TENANT)).toBe(foreign);
    expect(storageDisplayPath('', TENANT)).toBe('');
  });
});
