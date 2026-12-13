/// Close-with-pending-sync warning (desktop Windows/macOS, Build 11).
///
/// Native runners intercept the window close (WM_CLOSE /
/// windowShouldClose + Cmd+Q) and ask Dart over the `ecomate/window`
/// method channel: `confirmClose` → bool. Dart refreshes the outbox
/// counts, and when work is pending sync or conflicts need review it
/// shows a confirm dialog — the data is safe on this device and
/// syncs next launch; the warning only stops an accidental close
/// from surprising the packer. No pending work → close proceeds
/// with no dialog. Mobile/web never install the handler.
library;

import 'dart:async';

import 'package:flutter/foundation.dart'
    show defaultTargetPlatform, kIsWeb;
import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

import '../core/l10n/locale_controller.dart';
import '../core/utils/logger.dart';
import '../features/packing/data/packing_sync.dart';

/// Channel shared with windows/runner + macos/Runner.
const String windowChannelName = 'ecomate/window';

/// Pure close decision, unit-tested without a window.
class CloseWarning {
  const CloseWarning({required this.pending, required this.conflicts});

  /// Pending + exhausted rows (both are unsynced work kept on device).
  final int pending;

  /// Terminal conflicts awaiting a human decision.
  final int conflicts;

  bool get shouldWarn => pending > 0 || conflicts > 0;

  static CloseWarning fromStatus(PackingSyncStatus status) => CloseWarning(
    pending: status.pendingCount + status.exhaustedCount,
    conflicts: status.conflicts.length,
  );
}

class DesktopCloseGuard {
  DesktopCloseGuard({
    required this.syncService,
    required this.navigatorKey,
    // ignore: prefer_initializing_formals
    MethodChannel channel = const MethodChannel(windowChannelName),
  }) : _channel = channel;

  final PackingSyncService syncService;
  final GlobalKey<NavigatorState> navigatorKey;
  final MethodChannel _channel;

  static bool get isDesktop =>
      !kIsWeb &&
      (defaultTargetPlatform == TargetPlatform.windows ||
          defaultTargetPlatform == TargetPlatform.macOS);

  /// Register the native→Dart handler. No-op off desktop.
  void install() {
    if (!isDesktop) return;
    _channel.setMethodCallHandler(_handle);
  }

  Future<Object?> _handle(MethodCall call) async {
    if (call.method != 'confirmClose') return null;
    return confirmClose();
  }

  /// True = let the window close.
  Future<bool> confirmClose() async {
    // Fresh counts: rows queued since the last sync run must count.
    try {
      await syncService.refreshStatus().timeout(
        const Duration(seconds: 2),
      );
    } catch (error) {
      Logger.error('CloseGuard', 'status refresh failed', error);
    }
    final warning = CloseWarning.fromStatus(syncService.status);
    if (!warning.shouldWarn) return true;
    final context = navigatorKey.currentContext;
    if (context == null || !context.mounted) {
      return true; // nothing to show the dialog on
    }
    final strings = LocaleController.instance.strings;
    final close = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: Text(strings.closePendingTitle),
        content: Text(
          strings.closePendingBody(warning.pending, warning.conflicts),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: Text(strings.keepAppOpen),
          ),
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: Text(strings.closeAnyway),
          ),
        ],
      ),
    );
    return close == true;
  }
}
