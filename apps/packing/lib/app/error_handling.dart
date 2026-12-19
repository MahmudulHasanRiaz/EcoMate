import 'dart:ui' as ui;

import 'package:flutter/foundation.dart';
import 'package:material_ui/material_ui.dart';

import '../core/l10n/locale_controller.dart';

/// Global error handling: make startup/runtime failures VISIBLE instead
/// of a blank grey screen.
///
/// In release mode Flutter replaces a widget that throws during build
/// with a solid grey box (RenderErrorBox) and no message — that is the
/// blank screen the first APK showed. Two things prevent a repeat:
///
/// * [ErrorWidget.builder] renders the error message on screen, so a
///   future build failure is diagnosable from the phone itself.
/// * [FlutterError.onError] / [PlatformDispatcher.onError] keep
///   reporting errors instead of swallowing them.
void installGlobalErrorHandling() {
  FlutterError.onError = (details) {
    // The framework's default reporting (console dump in debug).
    FlutterError.dumpErrorToConsole(details);
  };
  ui.PlatformDispatcher.instance.onError = (error, stack) {
    debugPrint('Uncaught async error: $error\n$stack');
    return true;
  };
  ErrorWidget.builder = (details) {
    return _StartupErrorScreen(details: details);
  };
}

/// Plain error screen. Uses only low-level widgets and explicit colors
/// so it can render even when the theme — or the MaterialApp itself —
/// is the thing that broke.
class _StartupErrorScreen extends StatelessWidget {
  const _StartupErrorScreen({required this.details});

  final FlutterErrorDetails details;

  @override
  Widget build(BuildContext context) {
    final message = _stringify(details.exception);
    return Directionality(
      textDirection: TextDirection.ltr,
      child: Container(
        color: const Color(0xFFF7F9F7),
        padding: const EdgeInsets.all(24),
        alignment: Alignment.center,
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                LocaleController.instance.strings.couldNotStart,
                style: TextStyle(
                  fontSize: 18,
                  fontWeight: FontWeight.bold,
                  color: Color(0xFF101613),
                ),
              ),
              const SizedBox(height: 12),
              Text(
                LocaleController.instance.strings.couldNotStartHint,
                style: TextStyle(fontSize: 14, color: Color(0xFF101613)),
              ),
              const SizedBox(height: 12),
              Text(
                message,
                style: const TextStyle(fontSize: 12, color: Color(0xFFDC2626)),
              ),
            ],
          ),
        ),
      ),
    );
  }

  static String _stringify(Object exception) {
    try {
      return exception.toString();
    } catch (_) {
      return LocaleController.instance.strings.unknownError;
    }
  }
}
