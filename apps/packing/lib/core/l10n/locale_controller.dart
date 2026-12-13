/// Language state: device-locale default, manual override persisted.
///
/// Storage is the app's existing secure storage (same store as the
/// session) — no new dependency. The controller is a process-wide
/// singleton so cubits/services that emit user-facing messages without
/// a [BuildContext] read the same current language the UI shows;
/// widgets read `context.strings` (scope, with this as fallback).
library;

import 'dart:async';
import 'dart:ui' show PlatformDispatcher;

import 'package:flutter/foundation.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import '../utils/logger.dart';
import 'app_strings.dart';

/// Persistence seam (tests inject an in-memory store).
abstract interface class LanguageStore {
  Future<String?> read();
  Future<void> write(String code);
}

class SecureLanguageStore implements LanguageStore {
  SecureLanguageStore([FlutterSecureStorage? storage])
    : _storage = storage ?? const FlutterSecureStorage();

  static const String key = 'ecomate.ui_language';

  final FlutterSecureStorage _storage;

  @override
  Future<String?> read() => _storage.read(key: key);

  @override
  Future<void> write(String code) => _storage.write(key: key, value: code);
}

class LocaleController extends ChangeNotifier {
  LocaleController({LanguageStore? store, AppLanguage? initial})
    : _store = store ?? SecureLanguageStore(),
      _language =
          initial ??
          AppLanguage.fromDeviceLocale(
            PlatformDispatcher.instance.locale,
          );

  /// Process-wide instance used by the app and by context-free code.
  static final LocaleController instance = LocaleController();

  final LanguageStore _store;
  AppLanguage _language;

  /// True once the user picked a language manually (this run or a
  /// persisted choice was loaded) — device locale no longer applies.
  bool _manual = false;

  AppLanguage get language => _language;
  AppStrings get strings => _language.strings;
  bool get isManual => _manual;

  /// Load the persisted manual choice, if any. A stored choice wins
  /// over the device-locale default. Failures keep the default —
  /// language must never block startup.
  Future<void> loadPersisted() async {
    try {
      final stored = AppLanguage.fromCode(await _store.read());
      if (stored != null) {
        _manual = true;
        if (stored != _language) {
          _language = stored;
          notifyListeners();
        }
      }
    } catch (error) {
      Logger.error('Locale', 'language load failed, keeping default', error);
    }
  }

  /// Manual switch: instant (listeners rebuild), persisted best-effort.
  Future<void> setLanguage(AppLanguage language) async {
    _manual = true;
    if (language != _language) {
      _language = language;
      notifyListeners();
    }
    try {
      await _store.write(language.code);
    } catch (error) {
      Logger.error('Locale', 'language save failed', error);
    }
  }

  /// Test seam: set without touching storage.
  @visibleForTesting
  void debugSetLanguage(AppLanguage language) {
    _manual = true;
    if (language != _language) {
      _language = language;
      notifyListeners();
    }
  }
}
