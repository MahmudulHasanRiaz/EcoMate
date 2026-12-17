/**
 * Packet37-B (Boss inbox D3=A) — unified send-parts shape.
 *
 * `metadata.send.parts` is the Go sender's record shape on
 * BOTH engines: `[{ index, externalId }]` (apps/inbox-intake
 * domain.SendPartRecord), where index is the part's position
 * in the planned parts array. Node's legacy shape was string
 * keys (`text:0`, `attachment`, `catalog:0`, `template`);
 * Go cannot even decode that stamp (json unmarshal into
 * []SendPartRecord fails), so a legacy in-flight row must
 * finish on Node — the first flag-ON Node attempt that
 * reaches the send plan rewrites parts as records.
 *
 * Index is only cross-engine meaningful if both engines plan
 * parts in the same order, so flag-ON Node also reorders its
 * plan to the Go Plan order (provider.go PlanWithOptions):
 * - WHATSAPP: attachment, text, catalog
 * - TIKTOK: attachment, text, catalog
 * - MESSENGER/INSTAGRAM: attachment+text when no catalog,
 *   else text, attachment, catalog
 * - template: single part (Go has no template send; index 0)
 * Flag OFF keeps today's Node order + string keys exactly.
 *
 * Pinned cross-engine divergences (resume bound, not shape):
 * Go resumes only the LEADING contiguous indexes
 * (SendStamp.PartsDone), so a legacy row whose delivered set
 * is not a prefix in Go order can duplicate that part if
 * handed to Go mid-flight — drain legacy QUEUED on Node
 * first (D6 order). Text splitting (JS UTF-16 length vs Go
 * rune count), TikTok catalog-as-text merging and quick-
 * reply part shaping can also shift part counts between
 * engines for those content shapes.
 */

export interface InboxSendPartRecord {
  index: number;
  externalId: string;
  /** Node stable part key; Go JSON ignores the extra field. */
  key?: string;
}

export interface ParsedSendParts {
  /** Normalized records, index-ascending, one per index. */
  records: InboxSendPartRecord[];
  /** Indexes already delivered (records + legacy keys). */
  doneIndexes: Set<number>;
  /** True when any legacy string-key entry was present. */
  hadLegacy: boolean;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Parse stored `metadata.send.parts` against the current
 * plan's part keys (in final send order). Record entries
 * match by index; legacy string entries match by key ->
 * that key's index in the current plan. Unknown keys,
 * out-of-range indexes and malformed entries are ignored
 * (they cannot prove a current-plan part was delivered).
 * `fallbackExternalId` (the row's externalMessageId) fills
 * legacy entries, which never stored a per-part id.
 */
export function parseSendParts(
  raw: unknown,
  partKeys: readonly string[],
  fallbackExternalId?: string | null,
): ParsedSendParts {
  const byIndex = new Map<number, InboxSendPartRecord>();
  let hadLegacy = false;
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry === 'string') {
        hadLegacy = true;
        const index = partKeys.indexOf(entry);
        if (index < 0 || byIndex.has(index)) continue;
        byIndex.set(index, {
          index,
          externalId: fallbackExternalId ?? '',
        });
        continue;
      }
      const record = asRecord(entry);
      const index = record.index;
      if (
        typeof index !== 'number' ||
        !Number.isInteger(index) ||
        index < 0 ||
        index >= partKeys.length ||
        byIndex.has(index)
      ) {
        continue;
      }
      byIndex.set(index, {
        index,
        externalId:
          typeof record.externalId === 'string' ? record.externalId : '',
      });
    }
  }
  const records = [...byIndex.values()].sort((a, b) => a.index - b.index);
  return {
    records,
    doneIndexes: new Set(records.map((r) => r.index)),
    hadLegacy,
  };
}

/** Upsert one delivered part into a record list (sorted copy). */
export function withSendPart(
  records: readonly InboxSendPartRecord[],
  index: number,
  externalId: string,
): InboxSendPartRecord[] {
  const byIndex = new Map(records.map((r) => [r.index, r]));
  byIndex.set(index, { index, externalId });
  return [...byIndex.values()].sort((a, b) => a.index - b.index);
}

type PartCategory = 'template' | 'attachment' | 'catalog' | 'text';

function partCategory(key: string): PartCategory {
  if (key === 'template') return 'template';
  if (key === 'attachment') return 'attachment';
  if (key.startsWith('catalog:')) return 'catalog';
  return 'text';
}

/**
 * Reorder a Node send plan to the Go Plan order (stable
 * within each category). Pure; flag-ON only — flag OFF
 * sends in today's attachment/catalog/text order.
 */
export function orderSendPartsForGo<T extends { key: string }>(
  channel: string,
  parts: readonly T[],
): T[] {
  const byCategory = (category: PartCategory) =>
    parts.filter((part) => partCategory(part.key) === category);
  const template = byCategory('template');
  if (template.length) return [...template];
  const attachment = byCategory('attachment');
  const catalog = byCategory('catalog');
  const text = byCategory('text');
  if (channel === 'WHATSAPP' || channel === 'TIKTOK') {
    return [...attachment, ...text, ...catalog];
  }
  // MESSENGER / INSTAGRAM (Go default branch).
  if (attachment.length && !catalog.length) {
    return [...attachment, ...text];
  }
  return [...text, ...attachment, ...catalog];
}
