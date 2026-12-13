/// USB keyboard-wedge scanner capture (Desktop Packing foundation).
///
/// Wedge scanners "type" a code as a burst of fast key events ending
/// with Enter. This ports the admin web packing page's algorithm
/// (`apps/admin/src/features/packing/index.tsx`): printable keystrokes
/// accumulate in a buffer, a >200 ms gap between keystrokes resets it
/// (human typing never commits), and Enter commits the buffer as one
/// scan. Unlike the web version this listens on the global
/// `HardwareKeyboard`, so it works with no focused widget — desktop
/// windows may have nothing focused at all.
///
/// Guards, in order:
/// 1. [enabled] — callers switch capture off where scanning makes no
///    sense (e.g. never while the search field has focus anyway).
/// 2. The page's route must be current — a pushed dialog or page never
///    receives scans meant for a hidden layer.
/// 3. The primary focus must not sit in a text field — human typing in
///    an input is never captured.
///
/// The output is a plain code string; routing (order reference vs SKU,
/// repeat dedupe) stays with [routePackingScan] / the page cubits —
/// the wedge is just another input beside the camera and the manual
/// field, never a separate path.
library;

import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

/// Inter-key gap that resets the buffer (human typing is slower).
const int wedgeGapResetMs = 200;

/// A real wedge burst averages well under human typing speed. Commits
/// require this average inter-key gap — slow/fast human typing with
/// Enter never becomes a scan.
const int wedgeMaxAvgGapMs = 60;

/// Shortest committable code (order refs / SKUs are longer; a stray
/// key + Enter must never fire a lookup).
const int wedgeMinCodeLength = 3;

class WedgeScanListener extends StatefulWidget {
  const WedgeScanListener({
    super.key,
    required this.onScan,
    required this.child,
    this.enabled = true,
    this.clockNow,
  });

  /// Called with the committed code (never empty).
  final void Function(String code) onScan;

  final Widget child;

  final bool enabled;

  /// Injectable wall clock (ms) for the inter-key gap — tests fake it
  /// to simulate a slow typist without real sleeps.
  final int Function()? clockNow;

  @override
  State<WedgeScanListener> createState() => _WedgeScanListenerState();
}

class _WedgeScanListenerState extends State<WedgeScanListener> {
  String _buffer = '';
  int _lastKeyTime = 0;
  int _bufferStartTime = 0;

  int _nowMs() =>
      widget.clockNow?.call() ?? DateTime.now().millisecondsSinceEpoch;

  @override
  void initState() {
    super.initState();
    HardwareKeyboard.instance.addHandler(_handleKey);
  }

  @override
  void dispose() {
    HardwareKeyboard.instance.removeHandler(_handleKey);
    super.dispose();
  }

  bool _handleKey(KeyEvent event) {
    if (!widget.enabled || event is KeyUpEvent || event is KeyRepeatEvent) {
      return false;
    }
    // A dialog or another route on top must not feed this listener.
    final modal = ModalRoute.of(context);
    if (modal != null && !modal.isCurrent) return false;
    // Never fight typing: an EditableText (search field, manual SKU
    // input, hold notes) owns its keystrokes.
    final focus = FocusManager.instance.primaryFocus;
    if (focus?.context?.findAncestorStateOfType<EditableTextState>() != null) {
      return false;
    }

    final key = event.logicalKey;
    if (key == LogicalKeyboardKey.enter ||
        key == LogicalKeyboardKey.numpadEnter) {
      final code = _buffer.trim();
      final burstMs = _lastKeyTime - _bufferStartTime;
      _buffer = '';
      if (code.length < wedgeMinCodeLength) return false;
      // Human typing (even fast) averages >60ms/key; wedge bursts
      // are ~5-20ms/key. Reject anything human-paced.
      if (burstMs > (code.length - 1) * wedgeMaxAvgGapMs) return false;
      // Defer: key-event dispatch must not build/navigate re-entrantly.
      scheduleMicrotask(() => widget.onScan(code));
      return true;
    }

    // Modified keys (shortcuts, clipboard combos) are never scans.
    if (HardwareKeyboard.instance.isControlPressed ||
        HardwareKeyboard.instance.isAltPressed ||
        HardwareKeyboard.instance.isMetaPressed) {
      return false;
    }
    // Prefer the platform-provided character; keyLabel covers platforms
    // (and test simulators) that leave it null for printable keys.
    final label = event.logicalKey.keyLabel;
    final char = event.character ?? (label.length == 1 ? label : null);
    if (char == null || char.length != 1) return false;
    final now = _nowMs();
    if (now - _lastKeyTime > wedgeGapResetMs) {
      _buffer = '';
      _bufferStartTime = now;
    }
    if (_buffer.isEmpty) _bufferStartTime = now;
    _lastKeyTime = now;
    _buffer += char;
    // Never consume printable keys: shortcuts/focus traversal and any
    // focused widget still see them. Only a committed Enter is ours.
    return false;
  }

  @override
  Widget build(BuildContext context) => widget.child;
}
