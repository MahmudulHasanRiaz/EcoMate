/// Per-item verification checklist for one open order.
///
/// The checklist is the client-side record of scanned units; the server
/// keeps its own `SCAN_VERIFIED` events and enforces `allVerified` on
/// pack when any scan events exist. Mirrors the admin checklist
/// (`packing_checklist_v2_<orderId>` in localStorage).
library;

import '../data/packing_models.dart';

/// Per-item verified quantities, keyed by order-item id.
class VerifyChecklist {
  VerifyChecklist([Map<String, int>? verified])
      : _verified = Map<String, int>.from(verified ?? const {});

  final Map<String, int> _verified;

  /// Verify one more unit of [item], capped at its ordered quantity.
  /// Returns the new verified quantity for the item.
  int verifyOne(QueueItemProduct item) {
    final current = _verified[item.id] ?? 0;
    final next = current >= item.quantity ? item.quantity : current + 1;
    _verified[item.id] = next;
    return next;
  }

  /// Set the verified quantity for [itemId], clamped to `0..quantity`
  /// when [quantity] is given, otherwise clamped to `>= 0`.
  void setVerified(String itemId, int qty, {int? quantity}) {
    var value = qty;
    if (value < 0) value = 0;
    if (quantity != null && value > quantity) value = quantity;
    _verified[itemId] = value;
  }

  /// Verified quantity for [itemId] (0 when nothing verified yet).
  int verifiedQty(String itemId) => _verified[itemId] ?? 0;

  /// True when [item] is fully verified.
  bool isItemComplete(QueueItemProduct item) =>
      verifiedQty(item.id) >= item.quantity;

  /// True when every item in [items] is fully verified. An empty list
  /// counts as verified (there is nothing to verify).
  bool isAllVerified(List<QueueItemProduct> items) =>
      items.every(isItemComplete);

  /// Total verified units across [items].
  int verifiedCount(List<QueueItemProduct> items) =>
      items.fold(0, (sum, item) => sum + verifiedQty(item.id));

  /// Total ordered units across [items].
  int totalCount(List<QueueItemProduct> items) =>
      items.fold(0, (sum, item) => sum + item.quantity);

  /// Drop all progress (after a successful pack or hold).
  void clear() => _verified.clear();

  /// Snapshot for persistence (e.g. restore after a process restart).
  Map<String, int> toMap() => Map<String, int>.from(_verified);

  /// Restore from a [toMap] snapshot.
  factory VerifyChecklist.fromMap(Map<String, int> map) =>
      VerifyChecklist(map);
}
