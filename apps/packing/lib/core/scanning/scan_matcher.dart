/// Pure scan-matching helpers, ported from the admin feature
/// (`apps/admin/src/features/packing/packing-scan.ts`).
///
/// Order/return identifiers the packing screens understand:
/// `ORD-######-####` / `RTN-######-####`, case-insensitive, plus
/// storefront order URLs that contain one.
library;

/// Order/return identifier: `ORD-######-####` or `RTN-######-####`.
final RegExp orderRefRe = RegExp(r'^(ORD|RTN)-\d{6}-\d{4}$', caseSensitive: false);

/// The order identifier inside a scanned value, or null when the value is
/// not an order reference. Handles plain ids AND storefront order URLs
/// (e.g. `https://www.avelto.bd/orders/ORD-261021-0023`, `?id=ORD-…`).
String? extractOrderReference(String raw) {
  final value = raw.trim();
  if (value.isEmpty) return null;
  if (orderRefRe.hasMatch(value)) return value.toUpperCase();
  if (!RegExp(r'^https?://', caseSensitive: false).hasMatch(value)) {
    return null;
  }
  final uri = Uri.tryParse(value);
  if (uri == null) return null;
  final candidates = <String?>[
    uri.queryParameters['id'],
    uri.queryParameters['displayId'],
    uri.queryParameters['orderId'],
    uri.queryParameters['order'],
    ...uri.pathSegments.where((segment) => segment.isNotEmpty),
  ];
  for (final candidate in candidates) {
    final hit = orderRefRe.firstMatch((candidate ?? '').trim());
    if (hit != null) return hit.group(0)!.toUpperCase();
  }
  return null;
}

/// Is this scanned value an order reference (id or order URL)?
bool isOrderReference(String raw) => extractOrderReference(raw) != null;

/// Case-insensitive SKU equality, null-safe. The variant SKU is the only
/// matchable code (there is no barcode column in the tenant DB).
bool matchesSku(String? sku, String? code) {
  if (sku == null || code == null) return false;
  final a = sku.trim();
  final b = code.trim();
  if (a.isEmpty || b.isEmpty) return false;
  return a.toLowerCase() == b.toLowerCase();
}
