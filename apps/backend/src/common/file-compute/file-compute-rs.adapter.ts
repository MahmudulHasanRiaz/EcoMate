/**
 * Rust file-compute adapter — NestJS side of `apps/file-compute`
 * (Go/Rust audit slice B: file/media, imports/exports, feeds, PDF,
 * reports).
 *
 * Behind `FILE_COMPUTE_RUST=1`: when the flag is off (the default)
 * every call returns null and the caller runs the existing JS
 * implementation (PapaParse / FeedService.mapToItemXml), so
 * behaviour is byte-identical to before this slice. When the flag
 * is on and a native `.node` binding loads, work runs in Rust as
 * napi-rs AsyncTasks off the event loop; any native failure falls
 * back to JS for that call.
 *
 * What Rust does here — and does not:
 * - Import CSV parsing (product + order): PapaParse runs
 *   synchronously on the event loop today (measured 782 ms for
 *   14.7 MB / 50k rows). Rust parses off-loop and the adapter pulls
 *   rows back in 2k-row slices, yielding between slices, so no
 *   single block exceeds a slice. PapaParse-parity semantics
 *   (delimiter auto-detect, duplicate-header renaming,
 *   TooFew/TooManyFields, __parsed_extra, MissingQuotes).
 * - Product-feed item XML for one 250-product chunk: stripHtml +
 *   escapeXml + mapToItemXml off-loop, description escaped once
 *   per product instead of once per variant. Byte-identical XML.
 * - NOT image codecs (sharp/libvips stays), NOT XLSX writing
 *   (ExcelJS streaming writer is the fix — see pos-analytics),
 *   NOT PDF (pdfkit stays). Evidence in the slice REPORT.
 *
 * Loading candidates mirror the media-compute adapter. Packaging
 * the `.node` into the backend image is the remaining rollout
 * step — until then the flag simply has no native binding to load
 * and JS serves everything, which is the safe default.
 */

export interface FileComputeNative {
  parseCsvStartAsync(buffer: Buffer): Promise<string>;
  parseCsvChunkAsync(
    handle: number,
    offset: number,
    limit: number,
  ): Promise<string>;
  parseCsvRelease(handle: number): boolean;
  renderFeedBatchAsync(inputJson: string): Promise<string>;
  parseCsvSync(buffer: Buffer): string;
  renderFeedBatchSync(inputJson: string): string;
}

export interface CsvParseErrorLike {
  type: string;
  code: string;
  message: string;
  row: number;
}

export interface CsvParseResultLike<T> {
  data: T[];
  errors: CsvParseErrorLike[];
  meta: { fields: string[]; delimiter: string };
}

export function fileComputeRustEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env['FILE_COMPUTE_RUST'] === '1';
}

let nativeBinding: FileComputeNative | null | undefined;
let nativeLoadWarned = false;

function tryRequire(path: string): FileComputeNative | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(path);
    const candidate = (mod as any)?.default ?? mod;
    if (
      candidate &&
      typeof candidate.parseCsvStartAsync === 'function' &&
      typeof candidate.parseCsvChunkAsync === 'function' &&
      typeof candidate.renderFeedBatchAsync === 'function'
    ) {
      return candidate as FileComputeNative;
    }
    return null;
  } catch {
    return null;
  }
}

function loadNative(): FileComputeNative | null {
  if (!fileComputeRustEnabled()) return null;
  if (nativeBinding !== undefined) return nativeBinding;
  const candidates: string[] = [];
  if (process.env.FILE_COMPUTE_NATIVE_PATH) {
    candidates.push(process.env.FILE_COMPUTE_NATIVE_PATH);
  }
  candidates.push(
    '@ecomate/file-compute',
    '../../../file-compute/file-compute.node',
    '../../../file-compute/file-compute.linux-x64-gnu.node',
    '../../file-compute/file-compute.node',
    '../../../file-compute.node',
  );
  for (const candidate of candidates) {
    const loaded = tryRequire(candidate);
    if (loaded) {
      nativeBinding = loaded;
      return loaded;
    }
  }
  nativeBinding = null;
  if (!nativeLoadWarned) {
    nativeLoadWarned = true;
    // eslint-disable-next-line no-console
    console.warn(
      'FILE_COMPUTE_RUST=1 but no file-compute native binding found; using JS fallback',
    );
  }
  return null;
}

/** Test seam: inject a fake native binding (or null to reset). */
export function __setFileComputeNativeForTests(
  binding: FileComputeNative | null | undefined,
): void {
  nativeBinding = binding;
}

const CSV_CHUNK_ROWS = 2000;

/**
 * Parse an import CSV in Rust. Returns null when the flag is off,
 * no binding loads, or the native call fails — the caller then runs
 * PapaParse exactly as today. `content` is the same string the
 * controller decoded; it is re-encoded to UTF-8 bytes for the
 * boundary (a memcpy-class cost, off the parse path).
 */
export async function parseImportCsvRust<T>(
  content: string,
): Promise<CsvParseResultLike<T> | null> {
  const native = loadNative();
  if (!native) return null;
  let handle: number | null = null;
  try {
    const meta = JSON.parse(
      await native.parseCsvStartAsync(Buffer.from(content, 'utf-8')),
    ) as {
      handle: number;
      fields: string[];
      delimiter: string;
      errors: CsvParseErrorLike[];
      totalRows: number;
    };
    handle = meta.handle;
    const data: T[] = [];
    for (let offset = 0; offset < meta.totalRows; offset += CSV_CHUNK_ROWS) {
      const rows = JSON.parse(
        await native.parseCsvChunkAsync(handle, offset, CSV_CHUNK_ROWS),
      ) as T[];
      data.push(...rows);
      // Yield so other tenants' requests interleave between slices
      // instead of waiting for one giant JSON.parse.
      await new Promise((resolve) => setImmediate(resolve));
    }
    return {
      data,
      errors: meta.errors,
      meta: { fields: meta.fields, delimiter: meta.delimiter },
    };
  } catch {
    return null;
  } finally {
    if (handle !== null) {
      try {
        native.parseCsvRelease(handle);
      } catch {
        /* release is best-effort; Rust caps live handles */
      }
    }
  }
}

export interface FeedItemInput {
  id: string;
  titleRaw: string;
  /** Raw description; the adapter dedupes before crossing. */
  descriptionRaw: string;
  link: string;
  imageLink: string;
  additionalImageLinks: string[];
  availability: string;
  price: unknown;
  salePrice: unknown;
  googleProductCategory?: string | null;
  productType?: string | null;
  brand: string;
  color?: string;
  size?: string;
  gender?: string;
  material?: string;
  pattern?: string;
  customLabels: string[];
  itemGroupId?: string;
}

/**
 * Render one feed chunk's `<item>` XML in Rust. Returns null when
 * the flag is off / no binding / native failure — caller renders
 * with the existing TS mapToItemXml. Output is byte-identical.
 */
export async function renderFeedItemsRust(
  items: FeedItemInput[],
): Promise<string | null> {
  const native = loadNative();
  if (!native || items.length === 0) return null;
  try {
    const descriptions: string[] = [];
    const descIndex = new Map<string, number>();
    const wireItems = items.map((item) => {
      let descIdx = descIndex.get(item.descriptionRaw);
      if (descIdx === undefined) {
        descIdx = descriptions.length;
        descriptions.push(item.descriptionRaw);
        descIndex.set(item.descriptionRaw, descIdx);
      }
      return {
        id: item.id,
        titleRaw: item.titleRaw,
        descIdx,
        link: item.link,
        imageLink: item.imageLink,
        additionalImageLinks: item.additionalImageLinks,
        availability: item.availability,
        // String(...) mirrors mapToItemXml's e(p.price); a Prisma
        // Decimal stringifies exactly as it does in the template.
        price: String(item.price ?? ''),
        // JS truthiness, as `if (p.salePrice)`: Decimal(0) is an
        // object and truthy; numeric 0 / '' / null are not rendered.
        salePrice: item.salePrice ? String(item.salePrice) : null,
        googleProductCategory: item.googleProductCategory || null,
        productType: item.productType || null,
        brand: item.brand,
        color: item.color || null,
        size: item.size || null,
        gender: item.gender || null,
        material: item.material || null,
        pattern: item.pattern || null,
        customLabels: item.customLabels,
        itemGroupId: item.itemGroupId || null,
      };
    });
    return await native.renderFeedBatchAsync(
      JSON.stringify({ descriptions, items: wireItems }),
    );
  } catch {
    return null;
  }
}
