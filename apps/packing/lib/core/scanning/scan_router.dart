/// Scan routing — the boundary between the ORDER step and the ITEM
/// (product verification) step. Ported from the admin feature
/// (`apps/admin/src/features/packing/packing-scan.ts`).
///
/// Rules:
///  1. an order reference reaching the item step is IGNORED SILENTLY — it
///     is a leak from the order step, never a wrong-SKU error;
///  2. with no order open, the value goes to the order step;
///  3. the mismatch toast is gated per value (one toast per 4 s window).
library;

import 'scan_matcher.dart';

/// Route one decoded value to the order step or the item step.
///
/// Returns the future of the handler it called; completes immediately when
/// the value was ignored (empty, or an order-reference leak while an order
/// is open).
Future<void> routePackingScan(
  String raw, {
  required bool orderOpen,
  required Future<void> Function(String code) onOrder,
  required Future<void> Function(String code) onProduct,
}) {
  final value = raw.trim();
  if (value.isEmpty) return Future.value();
  if (!orderOpen) {
    // Order step: a plain id or an order URL both resolve to the order id.
    return onOrder(extractOrderReference(value) ?? value);
  }
  if (isOrderReference(value)) {
    // LEAK from the order step — ignored silently, never a wrong-SKU error.
    return Future.value();
  }
  return onProduct(value);
}

/// Toast gate: the same wrong value may toast at most once per window, and
/// a different value always gets its own notice. Used with a stable toast
/// id so a repeat updates the notice in place instead of stacking.
class MismatchToastGate {
  MismatchToastGate({this.window = const Duration(seconds: 4)});

  /// The gating window. Defaults to 4 s (mirrors the admin).
  final Duration window;

  String? _lastValue;
  DateTime? _lastAt;

  /// Returns true when [value] may toast now. Pass [now] in tests to
  /// control the clock; defaults to [DateTime.now].
  bool shouldToast(String value, [DateTime? now]) {
    final at = now ?? DateTime.now();
    if (_lastValue == value &&
        _lastAt != null &&
        at.difference(_lastAt!) < window) {
      return false;
    }
    _lastValue = value;
    _lastAt = at;
    return true;
  }

  /// Called when a new arm cycle starts (the value left the view).
  void reset() {
    _lastValue = null;
    _lastAt = null;
  }
}
