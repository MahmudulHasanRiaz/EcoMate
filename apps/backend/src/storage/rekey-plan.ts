/**
 * Pure planner for the legacy-media re-key backfill
 * (prisma/scripts/rekey-legacy-media.ts). No Nest, no Prisma, no I/O —
 * every decision the script makes about a persisted value is made here
 * so it is unit-testable without a database or a bucket.
 *
 * A Media row carries up to three kinds of persisted storage values:
 *   - `url`                the original
 *   - `blurUrl`            usually a `data:` placeholder (skip-inline),
 *                          occasionally a stored file URL
 *   - `derivativeManifest` Record<variant, url> — legacy values point at
 *                          `/uploads/derivatives/<mediaId>/…` and break
 *                          at legacy-flag-off exactly like `url` does,
 *                          so they are re-keyed in the same row update.
 *
 * Safety rules (all fail towards `exception`, never towards a guess):
 *   - foreign / unresolvable URLs are exceptions (human review);
 *   - a legacy `t/<otherTenant>/…` key on this tenant's row is an
 *     exception, never silently re-homed;
 *   - an already-new `tenants/<otherTenant>/…` key on this tenant's row
 *     is ALSO an exception (cross-tenant data leak in the row itself);
 *   - private/backup namespaces are never re-keyed;
 *   - flat keys take the tenant from the Media row.
 */
import {
  buildFileUrl,
  categorizeStorageKey,
  isLegacyStorageKey,
  normalizeStorageFolder,
  parseStorageKey,
  STORAGE_CATEGORIES,
  storageKeyFromUrl,
  type StorageCategory,
} from './storage-keys';

export type RekeyAction =
  | 'skip-new'
  | 'skip-private'
  | 'skip-inline'
  | 'rekey'
  | 'exception';

export interface RekeyFieldPlan {
  /** `url`, `blurUrl`, or `derivativeManifest.<variant>`. */
  field: string;
  action: RekeyAction;
  oldValue: string;
  oldKey: string | null;
  newKey: string | null;
  newValue: string | null;
  detail: string;
}

export interface RekeyRowPlan {
  mediaId: string;
  tenantId: string;
  /** exception > rekey > skip-* (the row needs the strongest action). */
  action: RekeyAction;
  fields: RekeyFieldPlan[];
  oldUrl: string;
  newUrl: string;
  oldBlurUrl: string | null;
  newBlurUrl: string | null;
  oldManifest: Record<string, string> | null;
  newManifest: Record<string, string> | null;
}

export interface RekeyUrlContext {
  /** Legacy R2 public base / endpoint / bucket, from StorageService
   *  config. Without these, absolute legacy R2 URLs cannot resolve to
   *  keys and every such row is a permanent exception. */
  r2PublicUrl?: string | null;
  r2Endpoint?: string | null;
  r2Bucket?: string | null;
}

/** Category for a row: Media.folder head only if it is a known storage
 *  category; a custom folder head must never become a key segment. */
export function categoryForFolder(folder: string | null | undefined): StorageCategory {
  const head = normalizeStorageFolder(folder).split('/')[0] ?? '';
  return (STORAGE_CATEGORIES as readonly string[]).includes(head)
    ? (head as StorageCategory)
    : 'media';
}

export function planRekeyValue(
  field: string,
  value: string,
  opts: { tenantId: string; category: StorageCategory } & RekeyUrlContext,
): RekeyFieldPlan {
  const base = { field, oldValue: value };
  if (value.startsWith('data:')) {
    return {
      ...base,
      action: 'skip-inline',
      oldKey: null,
      newKey: null,
      newValue: value,
      detail: 'inline data: placeholder; nothing stored',
    };
  }
  const found = storageKeyFromUrl(value, {
    r2PublicUrl: opts.r2PublicUrl,
    r2Endpoint: opts.r2Endpoint,
    r2Bucket: opts.r2Bucket,
  });
  if (!found) {
    return {
      ...base,
      action: 'exception',
      oldKey: null,
      newKey: null,
      newValue: null,
      detail:
        'value does not resolve to a storage key (foreign URL or legacy R2 base not configured); human review',
    };
  }
  const parsed = parseStorageKey(found.key);
  if (!parsed) {
    return {
      ...base,
      action: 'exception',
      oldKey: found.key,
      newKey: null,
      newValue: null,
      detail: 'storage key does not parse; human review',
    };
  }
  if (parsed.kind === 'new') {
    if (
      parsed.scope === 'tenant' &&
      parsed.tenantId &&
      parsed.tenantId.toLowerCase() !== opts.tenantId.toLowerCase()
    ) {
      return {
        ...base,
        action: 'exception',
        oldKey: found.key,
        newKey: null,
        newValue: null,
        detail: `new-scheme key names tenant ${parsed.tenantId} but Media row belongs to ${opts.tenantId}; cross-tenant reference, human review`,
      };
    }
    return {
      ...base,
      action: 'skip-new',
      oldKey: found.key,
      newKey: found.key,
      newValue: buildFileUrl(found.key),
      detail: 'already a new-scheme key',
    };
  }
  if (!isLegacyStorageKey(found.key)) {
    return {
      ...base,
      action: 'exception',
      oldKey: found.key,
      newKey: null,
      newValue: null,
      detail: 'key is neither new nor legacy; human review',
    };
  }
  if (parsed.legacyKind === 'private' || parsed.legacyKind === 'backup') {
    return {
      ...base,
      action: 'skip-private',
      oldKey: found.key,
      newKey: found.key,
      newValue: null,
      detail: 'private/backup namespace; never re-keyed',
    };
  }
  if (
    parsed.tenantId &&
    parsed.tenantId.toLowerCase() !== opts.tenantId.toLowerCase()
  ) {
    return {
      ...base,
      action: 'exception',
      oldKey: found.key,
      newKey: null,
      newValue: null,
      detail: `legacy key names tenant ${parsed.tenantId} but Media row belongs to ${opts.tenantId}; human review, never re-home across tenants`,
    };
  }
  const newKey = categorizeStorageKey(found.key, {
    tenantId: opts.tenantId,
    category: opts.category,
  });
  if (newKey === found.key) {
    return {
      ...base,
      action: 'exception',
      oldKey: found.key,
      newKey,
      newValue: null,
      detail:
        'categorizeStorageKey returned the legacy key unchanged; human review',
    };
  }
  return {
    ...base,
    action: 'rekey',
    oldKey: found.key,
    newKey,
    newValue: buildFileUrl(newKey),
    detail: 'copy legacy object to categorized key + rewrite value',
  };
}

export function planRekeyRow(
  row: {
    id: string;
    tenantId: string;
    url: string;
    blurUrl: string | null;
    derivativeManifest: unknown;
    folder: string | null;
  },
  urlContext: RekeyUrlContext = {},
): RekeyRowPlan {
  const category = categoryForFolder(row.folder);
  const opts = { tenantId: row.tenantId, category, ...urlContext };
  const fields: RekeyFieldPlan[] = [planRekeyValue('url', row.url, opts)];

  let newBlurUrl = row.blurUrl;
  if (row.blurUrl) {
    const blur = planRekeyValue('blurUrl', row.blurUrl, opts);
    fields.push(blur);
    if (blur.action === 'rekey') newBlurUrl = blur.newValue;
  }

  const oldManifest =
    row.derivativeManifest &&
    typeof row.derivativeManifest === 'object' &&
    !Array.isArray(row.derivativeManifest)
      ? (row.derivativeManifest as Record<string, unknown>)
      : null;
  let newManifest: Record<string, string> | null = null;
  if (oldManifest) {
    newManifest = {};
    for (const [variant, value] of Object.entries(oldManifest)) {
      if (typeof value !== 'string' || !value) {
        fields.push({
          field: `derivativeManifest.${variant}`,
          action: 'exception',
          oldValue: String(value ?? ''),
          oldKey: null,
          newKey: null,
          newValue: null,
          detail: 'manifest entry is not a non-empty string; human review',
        });
        continue;
      }
      const plan = planRekeyValue(
        `derivativeManifest.${variant}`,
        value,
        opts,
      );
      fields.push(plan);
      newManifest[variant] =
        plan.action === 'rekey' && plan.newValue ? plan.newValue : value;
    }
  }

  const action: RekeyAction = fields.some((f) => f.action === 'exception')
    ? 'exception'
    : fields.some((f) => f.action === 'rekey')
      ? 'rekey'
      : fields[0]!.action;

  const urlPlan = fields[0]!;
  return {
    mediaId: row.id,
    tenantId: row.tenantId,
    action,
    fields,
    oldUrl: row.url,
    newUrl:
      urlPlan.action === 'rekey' && urlPlan.newValue
        ? urlPlan.newValue
        : row.url,
    oldBlurUrl: row.blurUrl,
    newBlurUrl,
    oldManifest: oldManifest as Record<string, string> | null,
    newManifest,
  };
}

/**
 * Destination-collision check across a whole run: two different legacy
 * objects must never be copied onto the same new key (the second copy
 * would silently overwrite the first and both rows would serve the
 * same bytes). Returns newKey -> first oldKey for every collision.
 * The same oldKey planned twice (shared object) is fine.
 */
export function findDestinationCollisions(
  plans: RekeyRowPlan[],
): Map<string, { firstOldKey: string; collidingOldKey: string }> {
  const claimed = new Map<string, string>();
  const collisions = new Map<
    string,
    { firstOldKey: string; collidingOldKey: string }
  >();
  for (const row of plans) {
    for (const f of row.fields) {
      if (f.action !== 'rekey' || !f.newKey || !f.oldKey) continue;
      const first = claimed.get(f.newKey);
      if (first === undefined) {
        claimed.set(f.newKey, f.oldKey);
      } else if (first !== f.oldKey && !collisions.has(f.newKey)) {
        collisions.set(f.newKey, {
          firstOldKey: first,
          collidingOldKey: f.oldKey,
        });
      }
    }
  }
  return collisions;
}
