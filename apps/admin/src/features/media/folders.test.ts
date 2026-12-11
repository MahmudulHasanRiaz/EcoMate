import { describe, expect, it } from 'vitest'
import {
  normalizeFolderPath,
  folderError,
  categoryOfFolder,
  categoryOfMedia,
  storageDisplayPath,
  folderCrumbs,
  buildFolderTree,
  folderChildren,
  type MediaFolderNode,
} from './folders'

const TENANT = '11111111-1111-4111-8111-111111111111'

describe('media folders (client)', () => {
  it('normalises folder paths and rejects escapes', () => {
    expect(normalizeFolderPath('')).toBe('')
    expect(normalizeFolderPath(undefined)).toBe('')
    expect(normalizeFolderPath('/products/summer-sale/')).toBe('products/summer-sale')
    expect(normalizeFolderPath('products//summer')).toBe('products/summer')
    expect(normalizeFolderPath('../etc')).toBeNull()
    expect(normalizeFolderPath('products/../../etc')).toBeNull()
    expect(normalizeFolderPath('tenants/x')).toBeNull()
    expect(normalizeFolderPath('t/x')).toBeNull()
    expect(normalizeFolderPath('derivatives/x')).toBeNull()
    expect(normalizeFolderPath('a/b/c/d/e/f')).toBeNull()
    expect(normalizeFolderPath('a/b/c/d/e')).toBe('a/b/c/d/e')
    expect(folderError('')).toBeNull() // '' is the library root, a valid folder
    expect(folderError('../x')).not.toBeNull()
    expect(folderError('products/summer')).toBeNull()
  })

  it('derives categories from folder and legacy attachments', () => {
    expect(categoryOfFolder('products/summer')).toBe('products')
    expect(categoryOfFolder('branding')).toBe('branding')
    expect(categoryOfFolder('inbox/voice')).toBe('inbox')
    expect(categoryOfFolder('')).toBe('general')
    expect(categoryOfFolder('my-folder')).toBe('general')
    expect(categoryOfMedia('', [{ entityType: 'product' }])).toBe('products')
    expect(categoryOfMedia('', [{ entityType: 'storefront' }])).toBe('branding')
    expect(categoryOfMedia('inbox', [{ entityType: 'product' }])).toBe('inbox')
  })

  it('shows the tenants/<id>/… storage path for every URL form', () => {
    expect(
      storageDisplayPath(
        `/api/files?key=${encodeURIComponent(`tenants/${TENANT}/products/photo.jpg`)}`,
      ),
    ).toBe(`tenants/${TENANT}/products/photo.jpg`)
    expect(storageDisplayPath(`/uploads/t/${TENANT}/inbox/voice.mp3`)).toBe(
      `tenants/${TENANT}/inbox/voice.mp3`,
    )
    expect(storageDisplayPath('/uploads/legacy.png', TENANT)).toBe(
      `tenants/${TENANT}/general/legacy.png`,
    )
    const foreign = 'https://cdn.someone-else.example/photo.png'
    expect(storageDisplayPath(foreign, TENANT)).toBe(foreign)
    expect(storageDisplayPath('')).toBe('')
  })

  it('builds breadcrumbs and a sorted folder tree', () => {
    expect(folderCrumbs('products/summer')).toEqual([
      { label: 'products', path: 'products' },
      { label: 'summer', path: 'products/summer' },
    ])
    expect(folderCrumbs('')).toEqual([])
    const folders: MediaFolderNode[] = [
      { path: 'my-folder', name: 'my-folder', parent: '', depth: 1, builtin: false, fileCount: 1, totalCount: 1 },
      { path: 'products', name: 'products', parent: '', depth: 1, builtin: true, fileCount: 0, totalCount: 2 },
      { path: 'products/summer', name: 'summer', parent: 'products', depth: 2, builtin: false, fileCount: 2, totalCount: 2 },
      { path: 'branding', name: 'branding', parent: '', depth: 1, builtin: true, fileCount: 0, totalCount: 0 },
    ]
    expect(buildFolderTree(folders).map((f) => f.path)).toEqual([
      'branding',
      'products',
      'my-folder',
    ])
    expect(folderChildren(folders, 'products').map((f) => f.path)).toEqual([
      'products/summer',
    ])
    expect(folderChildren(folders, '').map((f) => f.path)).toEqual([
      'branding',
      'products',
      'my-folder',
    ])
  })
})
