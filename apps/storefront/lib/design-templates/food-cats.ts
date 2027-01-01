/** Space CATS order (food.js). Tenant categories outside the
 * preset keep their backend order after the known slugs. */
export const FOOD_CAT_ORDER = [
  "fresh-mango", "homemade", "functional-food", "honey",
  "oil-and-ghee", "jaggery", "semai", "nuts-and-seeds",
];

export function sortFoodCats<T extends { slug?: string }>(cats: T[]): T[] {
  return [...cats].sort((a, b) => {
    const ia = FOOD_CAT_ORDER.indexOf(a.slug || "");
    const ib = FOOD_CAT_ORDER.indexOf(b.slug || "");
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
}
