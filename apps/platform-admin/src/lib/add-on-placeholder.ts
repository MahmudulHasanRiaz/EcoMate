import type { AddOn } from '../types';

/**
 * Placeholder-priced add-on detection (console P0, 2026-12-27).
 *
 * ~44 catalogue add-ons were seeded at a flat ৳149/mo with
 * template descriptions — invented prices indistinguishable from
 * Boss-approved ones. There is no data flag on the add-on row
 * (checked: AddOn carries no placeholder/template marker), and
 * prices must never be invented or "fixed" here, so the console
 * flags the pattern visibly instead of changing any value.
 *
 * Heuristic (documented, deliberately narrow):
 *  1. Price is exactly 149, currency BDT, monthly interval —
 *     the flat seed price. A real ৳149 add-on is possible, so
 *     price alone never flags.
 *  2. AND the description looks templated: empty, a generic
 *     template phrase, or the same normalised description shared
 *     by 3+ add-ons in the catalogue (seed copy-paste).
 * When a real data flag lands, replace this heuristic with it.
 */
export const PLACEHOLDER_PRICE = 149;

const TEMPLATE_PHRASES = [
  'placeholder',
  'template',
  'tbd',
  'coming soon',
  'add-on module',
  'addon module',
  'unlock this feature',
  'unlocks this feature',
  'enable this feature',
  'enables this feature',
];

function normalisedDescription(addOn: Pick<AddOn, 'description'>): string {
  return (addOn.description ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function isFlatSeedPrice(
  addOn: Pick<AddOn, 'price' | 'currency' | 'interval'>,
): boolean {
  return (
    Number(addOn.price) === PLACEHOLDER_PRICE &&
    (addOn.currency ?? 'BDT').toUpperCase() === 'BDT' &&
    (addOn.interval ?? 'MONTHLY') === 'MONTHLY'
  );
}

function hasTemplateDescription(
  addOn: Pick<AddOn, 'description'>,
): boolean {
  const description = normalisedDescription(addOn);
  if (description === '') return true;
  return TEMPLATE_PHRASES.some((phrase) => description.includes(phrase));
}

/** Single-row check (tenant add-on rows, attach dialog). */
export function isPlaceholderPricedAddOn(
  addOn: Pick<AddOn, 'price' | 'currency' | 'interval' | 'description'>,
): boolean {
  return isFlatSeedPrice(addOn) && hasTemplateDescription(addOn);
}

/**
 * Catalogue check: single-row rule plus the duplicate-description
 * signal (same seed text on 3+ flat-149 add-ons), which catches
 * template copy that contains no tell-tale phrase.
 */
export function placeholderPricedAddOnIds(addOns: AddOn[]): Set<string> {
  const descriptionCounts = new Map<string, number>();
  for (const addOn of addOns) {
    if (!isFlatSeedPrice(addOn)) continue;
    const description = normalisedDescription(addOn);
    if (description === '') continue;
    descriptionCounts.set(
      description,
      (descriptionCounts.get(description) ?? 0) + 1,
    );
  }
  const flagged = new Set<string>();
  for (const addOn of addOns) {
    if (!isFlatSeedPrice(addOn)) continue;
    const description = normalisedDescription(addOn);
    if (
      hasTemplateDescription(addOn) ||
      (description !== '' && (descriptionCounts.get(description) ?? 0) >= 3)
    ) {
      flagged.add(addOn.id);
    }
  }
  return flagged;
}
