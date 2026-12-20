import {
  divMoney,
  money,
  roundMoney,
  type MoneyValue,
} from '../common/finance/money';
import {
  expandCategorySubtree,
  type CategoryNode,
  type DiscountScope,
  type DiscountType,
  type SkippedRule,
} from './discount-evaluation';

/**
 * Packet26-A — exact-money discount evaluation engine (DEC-13,
 * bignumber.js, Boss #32). The Drizzle dual-path twin of the float
 * engine in discount-evaluation.ts, which stays byte-identical as
 * the Prisma path (flag 'discounts.evaluate' OFF). This engine is
 * what a converted orders.create consumes (packet25-D design §4/§5:
 * refuse number amounts): every amount in and out is an exact
 * decimal STRING; JS numbers never enter (money() rejects them;
 * DTO-number conversion via String(n) happens at the leaf boundary,
 * POS precedent, exactness bounded by the JSON float already lost).
 *
 * Rounding-once contract (stated, golden-pinned):
 * - Line totals, scoped-threshold subtotals, per-line discount
 *   amounts, winner selection and cap scaling are computed
 *   UNROUNDED in exact decimal (percentage = total × value × 0.01,
 *   exact; cap factor = divMoney(cap, agg), 20-significant-digit
 *   pin from money.ts).
 * - roundMoney HALF_UP 2dp is applied ONCE per evaluated line, at
 *   the end (after cap scaling). byDiscount[rule] = Σ its rounded
 *   lines and totalDiscount = Σ rounded lines, so lines /
 *   byDiscount / total reconcile to the poisha by construction —
 *   orders.create persists byDiscount as DiscountApplication rows
 *   and total as Order.autoDiscount (both Decimal(10,2)).
 * - maxDiscountAmount cap: when the UNROUNDED rule aggregate
 *   exceeds the cap, lines scale proportionally unrounded, round
 *   once, and the rounding drift vs the cap folds into the largest
 *   line (float-engine structure) so byDiscount == cap exactly.
 *   Cap <= 0 zeroes the rule (float parity).
 * - A candidate line discount must round to > 0 to win a line
 *   (float parity: round2(amount) <= 0 never won); priority ties
 *   compare the UNROUNDED exact amounts (float compared rounded —
 *   pinned divergence class, only observable within half a poisha).
 * - Thresholds (minOrderAmount) compare exact unrounded scoped
 *   subtotals; schedule/scope/coupon/sale-exclusion semantics are
 *   identical to the float engine.
 * - Amount strings are fixed 2dp ("2.14", "20.00", "0.00").
 *
 * PINNED DIVERGENCE vs the Prisma float path (standalone evaluate
 * included, packet25 report blocker 1): 50% of 4.27 is exactly
 * 2.135 → HALF_UP 2.14 here; float round2 gives 2.13. This is the
 * DEC-13 correction, not a regression — it only surfaces with
 * 'discounts.evaluate' ON (default OFF).
 */

export interface ExactDiscountRule {
  id: string;
  title: string;
  scope: DiscountScope;
  categoryIds: string[];
  productIds: string[];
  variantIds: string[];
  type: DiscountType;
  /** Exact decimal string (DB Decimal ::text). */
  value: string;
  minOrderAmount: string | null;
  minQuantity: number | null;
  excludeSaleItems: boolean;
  maxDiscountAmount: string | null;
  combineWithCoupon: boolean;
  maxUses: number | null;
  maxUsesPerCustomer: number | null;
  firstOrderOnly: boolean;
  priority: number;
  startsAt: Date | null;
  endsAt: Date | null;
  isActive: boolean;
}

export interface ExactDiscountLine {
  productId: string;
  variantId?: string | null;
  categoryIds: string[];
  quantity: number;
  /** Exact decimal string. */
  unitPrice: string;
  /** Exact decimal string, default '0'. */
  addonAmount?: string;
  isOnSale?: boolean;
}

export interface ExactEvaluatedLine {
  productId: string;
  discountId: string;
  discountTitle: string;
  /** Fixed 2dp exact string. */
  amount: string;
}

export interface ExactEvaluationResult {
  /** Fixed 2dp exact string; Σ lines == Σ byDiscount == this. */
  totalDiscount: string;
  lines: ExactEvaluatedLine[];
  byDiscount: { discountId: string; discountTitle: string; amount: string }[];
  skipped: SkippedRule[];
}

/** Fixed-2dp persist string for an already-rounded value. */
export const money2dp = (v: MoneyValue): string => roundMoney(v).toFixed(2);

function isScheduleActive(rule: ExactDiscountRule, now: Date): boolean {
  if (!rule.isActive) return false;
  if (rule.startsAt && now < rule.startsAt) return false;
  if (rule.endsAt && now > rule.endsAt) return false;
  return true;
}

/** Exact twin of isOnSalePrice (string decimals, null = unset). */
export function isOnSalePriceExact(
  variant: { salePrice: string | null; price: string | null } | null,
  product: { salePrice: string | null; basePrice: string | null },
): boolean {
  if (variant) {
    if (variant.salePrice !== null) {
      const regular = variant.price ?? product.basePrice;
      return regular !== null && money(variant.salePrice).isLessThan(money(regular));
    }
    if (variant.price !== null) return false;
  }
  return (
    product.salePrice !== null &&
    product.basePrice !== null &&
    money(product.salePrice).isLessThan(money(product.basePrice))
  );
}

const lineTotal = (line: ExactDiscountLine): MoneyValue =>
  money(line.unitPrice)
    .times(line.quantity)
    .plus(money(line.addonAmount ?? '0'));

/** Exact scoped subtotal, rounded once — the evaluate subtotal. */
export function exactSubtotal(lines: ExactDiscountLine[]): string {
  return money2dp(
    lines.reduce((s, l) => s.plus(lineTotal(l)), money('0')),
  );
}

/** Unrounded exact line discount, or null when the line is worth <= 0. */
function discountForLine(
  rule: ExactDiscountRule,
  line: ExactDiscountLine,
): MoneyValue | null {
  const total = lineTotal(line);
  if (total.isLessThanOrEqualTo(0)) return null;
  const raw =
    rule.type === 'percentage'
      ? total.times(money(rule.value)).times('0.01')
      : money(rule.value).times(line.quantity);
  // Clamp to the line total (>100% legacy rules, flat over value).
  return raw.isLessThan(total) ? raw : total;
}

export function evaluateDiscountsExact(
  rules: ExactDiscountRule[],
  lines: ExactDiscountLine[],
  categories: CategoryNode[],
  now: Date,
  options: { couponPresent?: boolean } = {},
): ExactEvaluationResult {
  const scheduled = rules.filter((r) => isScheduleActive(r, now));
  const subtreeByRule = new Map<string, Set<string>>();
  for (const rule of scheduled) {
    if (rule.scope === 'CATEGORY') {
      subtreeByRule.set(
        rule.id,
        expandCategorySubtree(categories, rule.categoryIds),
      );
    }
  }
  const matches = (rule: ExactDiscountRule, line: ExactDiscountLine): boolean => {
    if (rule.excludeSaleItems && line.isOnSale) return false;
    if (rule.scope === 'SITEWIDE') return true;
    if (rule.scope === 'PRODUCT') {
      if (!rule.productIds.includes(line.productId)) return false;
      if (rule.variantIds.length > 0) {
        return !!line.variantId && rule.variantIds.includes(line.variantId);
      }
      return true;
    }
    const subtree = subtreeByRule.get(rule.id)!;
    return line.categoryIds.some((c) => subtree.has(c));
  };

  const eligible = new Map<string, Set<number>>();
  const skipped: SkippedRule[] = [];
  for (const rule of scheduled) {
    if (options.couponPresent && !rule.combineWithCoupon) {
      skipped.push({
        discountId: rule.id,
        discountTitle: rule.title,
        reason: 'coupon-present',
      });
      continue;
    }
    const idxs = new Set<number>();
    let eligibleSubtotal = money('0');
    let eligibleQty = 0;
    lines.forEach((line, i) => {
      if (!matches(rule, line)) return;
      idxs.add(i);
      eligibleSubtotal = eligibleSubtotal.plus(lineTotal(line));
      eligibleQty += line.quantity;
    });
    if (
      (rule.minOrderAmount !== null &&
        eligibleSubtotal.isLessThan(money(rule.minOrderAmount))) ||
      (rule.minQuantity !== null && eligibleQty < rule.minQuantity)
    ) {
      skipped.push({
        discountId: rule.id,
        discountTitle: rule.title,
        reason: 'below-minimum',
      });
      continue;
    }
    eligible.set(rule.id, idxs);
  }

  // Winner per line on unrounded exact amounts (header contract).
  interface WorkingLine {
    productId: string;
    discountId: string;
    discountTitle: string;
    exact: MoneyValue;
    rounded: MoneyValue;
  }
  const working: WorkingLine[] = [];
  lines.forEach((line, lineIdx) => {
    let best: { rule: ExactDiscountRule; amount: MoneyValue } | null = null;
    for (const rule of scheduled) {
      if (!eligible.get(rule.id)?.has(lineIdx)) continue;
      const amount = discountForLine(rule, line);
      if (amount === null || roundMoney(amount).isLessThanOrEqualTo(0)) {
        continue;
      }
      if (
        !best ||
        rule.priority > best.rule.priority ||
        (rule.priority === best.rule.priority &&
          amount.isGreaterThan(best.amount))
      ) {
        best = { rule, amount };
      }
    }
    if (!best) return;
    working.push({
      productId: line.productId,
      discountId: best.rule.id,
      discountTitle: best.rule.title,
      exact: best.amount,
      rounded: roundMoney(best.amount),
    });
  });

  // Per-rule total cap on the unrounded aggregate; scale unrounded,
  // round once per line, fold drift into the largest line so the
  // rule total equals the cap to the poisha.
  const ruleById = new Map(scheduled.map((r) => [r.id, r]));
  const byRule = new Map<string, WorkingLine[]>();
  for (const l of working) {
    const list = byRule.get(l.discountId) ?? [];
    list.push(l);
    byRule.set(l.discountId, list);
  }
  for (const [discountId, ruleLines] of byRule) {
    const rule = ruleById.get(discountId)!;
    if (rule.maxDiscountAmount === null) continue;
    const cap = money(rule.maxDiscountAmount);
    const aggExact = ruleLines.reduce((s, l) => s.plus(l.exact), money('0'));
    if (aggExact.isLessThanOrEqualTo(cap)) continue;
    if (cap.isLessThanOrEqualTo(0)) {
      for (const l of ruleLines) l.rounded = money('0');
      continue;
    }
    const factor = divMoney(cap, aggExact);
    let scaledSum = money('0');
    for (const l of ruleLines) {
      l.rounded = roundMoney(l.exact.times(factor));
      scaledSum = scaledSum.plus(l.rounded);
    }
    const drift = roundMoney(cap).minus(scaledSum);
    if (!drift.isZero()) {
      const largest = ruleLines.reduce((a, b) =>
        b.rounded.isGreaterThan(a.rounded) ? b : a,
      );
      largest.rounded = largest.rounded.plus(drift);
    }
  }

  const finalLines = working.filter((l) => l.rounded.isGreaterThan(0));
  const byDiscountMap = new Map<
    string,
    { discountId: string; discountTitle: string; amount: MoneyValue }
  >();
  for (const l of finalLines) {
    const agg = byDiscountMap.get(l.discountId) ?? {
      discountId: l.discountId,
      discountTitle: l.discountTitle,
      amount: money('0'),
    };
    agg.amount = agg.amount.plus(l.rounded);
    byDiscountMap.set(l.discountId, agg);
  }
  const total = finalLines.reduce((s, l) => s.plus(l.rounded), money('0'));
  return {
    totalDiscount: money2dp(total),
    lines: finalLines.map((l) => ({
      productId: l.productId,
      discountId: l.discountId,
      discountTitle: l.discountTitle,
      amount: money2dp(l.rounded),
    })),
    byDiscount: [...byDiscountMap.values()]
      .filter((b) => b.amount.isGreaterThan(0))
      .map((b) => ({
        discountId: b.discountId,
        discountTitle: b.discountTitle,
        amount: money2dp(b.amount),
      })),
    skipped,
  };
}
