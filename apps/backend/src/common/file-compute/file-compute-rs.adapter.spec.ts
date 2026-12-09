import {
  __setFileComputeNativeForTests,
  fileComputeRustEnabled,
  parseImportCsvRust,
  renderFeedItemsRust,
  type FileComputeNative,
} from './file-compute-rs.adapter';

describe('file-compute adapter (dark by default)', () => {
  const originalEnv = process.env.FILE_COMPUTE_RUST;

  afterEach(() => {
    __setFileComputeNativeForTests(undefined);
    if (originalEnv === undefined) delete process.env.FILE_COMPUTE_RUST;
    else process.env.FILE_COMPUTE_RUST = originalEnv;
  });

  it('flag is off unless exactly "1"', () => {
    expect(fileComputeRustEnabled({})).toBe(false);
    expect(fileComputeRustEnabled({ FILE_COMPUTE_RUST: 'true' })).toBe(false);
    expect(fileComputeRustEnabled({ FILE_COMPUTE_RUST: '1' })).toBe(true);
  });

  it('returns null (JS fallback) when flag off, even with a binding present', async () => {
    delete process.env.FILE_COMPUTE_RUST;
    __setFileComputeNativeForTests({
      parseCsvStartAsync: async () => {
        throw new Error('must not be called');
      },
    } as unknown as FileComputeNative);
    await expect(parseImportCsvRust('ID,SKU\n1,A')).resolves.toBeNull();
    await expect(renderFeedItemsRust([])).resolves.toBeNull();
  });

  it('pulls CSV rows in slices and always releases the handle', async () => {
    process.env.FILE_COMPUTE_RUST = '1';
    const released: number[] = [];
    const offsets: number[] = [];
    __setFileComputeNativeForTests({
      parseCsvStartAsync: async () =>
        JSON.stringify({
          handle: 7,
          fields: ['ID', 'SKU'],
          delimiter: ',',
          errors: [],
          totalRows: 4500,
        }),
      parseCsvChunkAsync: async (_h: number, offset: number, limit: number) => {
        offsets.push(offset);
        return JSON.stringify(
          Array.from({ length: Math.min(limit, 4500 - offset) }, (_, i) => ({
            ID: String(offset + i),
            SKU: `S${offset + i}`,
          })),
        );
      },
      parseCsvRelease: (h: number) => {
        released.push(h);
        return true;
      },
      renderFeedBatchAsync: async () => '',
      parseCsvSync: () => '',
      renderFeedBatchSync: () => '',
    });
    const result = await parseImportCsvRust<{ ID: string }>('ID,SKU\n1,A');
    expect(result?.data).toHaveLength(4500);
    expect(result?.meta.fields).toEqual(['ID', 'SKU']);
    expect(offsets).toEqual([0, 2000, 4000]);
    expect(released).toEqual([7]);
  });

  it('native failure falls back to null and still releases', async () => {
    process.env.FILE_COMPUTE_RUST = '1';
    const released: number[] = [];
    __setFileComputeNativeForTests({
      parseCsvStartAsync: async () =>
        JSON.stringify({
          handle: 9,
          fields: [],
          delimiter: ',',
          errors: [],
          totalRows: 10,
        }),
      parseCsvChunkAsync: async () => {
        throw new Error('boom');
      },
      parseCsvRelease: (h: number) => {
        released.push(h);
        return true;
      },
      renderFeedBatchAsync: async () => '',
      parseCsvSync: () => '',
      renderFeedBatchSync: () => '',
    });
    await expect(parseImportCsvRust('x')).resolves.toBeNull();
    expect(released).toEqual([9]);
  });

  it('feed render dedupes descriptions and mirrors JS truthiness', async () => {
    process.env.FILE_COMPUTE_RUST = '1';
    let wire: any;
    __setFileComputeNativeForTests({
      parseCsvStartAsync: async () => '',
      parseCsvChunkAsync: async () => '[]',
      parseCsvRelease: () => true,
      renderFeedBatchAsync: async (json: string) => {
        wire = JSON.parse(json);
        return '<item/>';
      },
      parseCsvSync: () => '',
      renderFeedBatchSync: () => '',
    });
    const base = {
      titleRaw: 'T',
      descriptionRaw: '<p>D</p>',
      link: 'https://x/p',
      imageLink: '',
      additionalImageLinks: [],
      availability: 'in stock',
      price: 1200,
      brand: 'B',
      customLabels: [],
    };
    const xml = await renderFeedItemsRust([
      { ...base, id: 'A', salePrice: 0 },
      { ...base, id: 'B', salePrice: { toString: () => '0' } },
    ]);
    expect(xml).toBe('<item/>');
    expect(wire.descriptions).toEqual(['<p>D</p>']);
    expect(wire.items[0].salePrice).toBeNull(); // numeric 0: JS falsy
    expect(wire.items[1].salePrice).toBe('0'); // Decimal(0): truthy object
    expect(wire.items[0].price).toBe('1200');
  });
});
