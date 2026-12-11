// Tiny tagged logger. Debug builds write to the console via debugPrint;
// release builds are silent. Never use `print` directly in app code.

import 'package:flutter/foundation.dart';

abstract final class Logger {
  static void debug(String tag, String message) {
    if (kDebugMode) {
      debugPrint('[$tag] $message');
    }
  }

  static void info(String tag, String message) {
    if (kDebugMode) {
      debugPrint('[$tag] $message');
    }
  }

  static void error(String tag, String message, [Object? error]) {
    if (kDebugMode) {
      debugPrint('[$tag] ERROR: $message${error == null ? '' : ' — $error'}');
    }
  }
}
