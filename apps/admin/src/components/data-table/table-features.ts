import {
  columnFacetingFeature,
  columnFilteringFeature,
  columnSizingFeature,
  columnVisibilityFeature,
  createExpandedRowModel,
  createFacetedRowModel,
  createFacetedUniqueValues,
  createFilteredRowModel,
  createSortedRowModel,
  filterFns,
  globalFilteringFeature,
  rowExpandingFeature,
  rowPaginationFeature,
  rowSelectionFeature,
  rowSortingFeature,
  sortFns,
  tableFeatures,
} from '@tanstack/react-table'

/**
 * The single shared TanStack Table v9 feature set for every admin table.
 *
 * v9 requires each table to declare its features explicitly. The admin's
 * tables share one feature profile (client sorting, column + global
 * filtering with faceting, manual pagination, row selection, column
 * visibility, column sizing, row expanding), so the profile lives here
 * once instead of being repeated — and re-typed — at all 11 `useTable`
 * call sites. Tables that only need a
 * subset (e.g. core + manual pagination) simply never exercise the other
 * slices; registering them is inert.
 *
 * Row-model slots must follow their feature in the same `tableFeatures`
 * call (type-checked prerequisite order). The full built-in `filterFns` /
 * `sortFns` registries are registered so string references — including the
 * default `'auto'` sort — resolve; the registries are deprecated in favour
 * of individual `filterFn_*` / `sortFn_*` imports, but still supported in
 * 9.3.1.
 */
export const adminTableFeatures = tableFeatures({
  columnFilteringFeature,
  columnFacetingFeature,
  columnSizingFeature,
  columnVisibilityFeature,
  globalFilteringFeature,
  rowExpandingFeature,
  rowPaginationFeature,
  rowSelectionFeature,
  rowSortingFeature,
  filteredRowModel: createFilteredRowModel(),
  sortedRowModel: createSortedRowModel(),
  expandedRowModel: createExpandedRowModel(),
  facetedRowModel: createFacetedRowModel(),
  facetedUniqueValues: createFacetedUniqueValues(),
  filterFns,
  sortFns,
})

export type AdminTableFeatures = typeof adminTableFeatures
