/// The six hold reasons, exact strings, validated server-side by
/// `HoldOrderDto` (`@IsIn`) and mirrored in the admin `HoldModal`.
library;

/// Exact hold reasons — do not reword; the backend validates them verbatim.
const List<String> holdReasons = <String>[
  'Product Missing',
  'Stock Issue',
  'Damaged Product',
  'Waiting for Approval',
  'Customer Request',
  'Other',
];
