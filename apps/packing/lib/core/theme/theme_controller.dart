/// Theme mode state: system default, manual Light/Dark override
/// persisted (Boss 2026-12-28: whole app proper in both modes,
/// user can switch, default follows system).
library;

import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:material_ui/material_ui.dart' show ThemeMode;

import '../utils/logger.dart';

abstract interface class ThemeStore {
  Future<String?> read();
  Future<void> write(String code);
}

class SecureThemeStore implements ThemeStore {
  SecureThemeStore([FlutterSecureStorage? storage])
    : _storage = storage ?? const FlutterSecureStorage();

  static const String key = 'ecomate.ui_theme_mode';

  final FlutterSecureStorage _storage;

  @override
  Future<String?> read() => _storage.read(key: key);

  @override
  Future<void> write(String code) => _storage.write(key: key, value: code);
}

class ThemeController extends ChangeNotifier {
  ThemeController({ThemeStore? store, ThemeMode initial = ThemeMode.system})
    : _store = store ?? SecureThemeStore(),
      _mode = initial;

  static final ThemeController instance = ThemeController();

  final ThemeStore _store;
  ThemeMode _mode;

  ThemeMode get mode => _mode;

  static ThemeMode? fromCode(String? code) => switch (code) {
    'light' => ThemeMode.light,
    'dark' => ThemeMode.dark,
    'system' => ThemeMode.system,
    _ => null,
  };

  static String codeOf(ThemeMode mode) => switch (mode) {
    ThemeMode.light => 'light',
    ThemeMode.dark => 'dark',
    ThemeMode.system => 'system',
  };

  Future<void> loadPersisted() async {
    try {
      final stored = fromCode(await _store.read());
      if (stored != null && stored != _mode) {
        _mode = stored;
        notifyListeners();
      }
    } catch (error) {
      Logger.error('Theme', 'theme load failed, keeping system', error);
    }
  }

  Future<void> setMode(ThemeMode mode) async {
    if (mode != _mode) {
      _mode = mode;
      notifyListeners();
    }
    try {
      await _store.write(codeOf(mode));
    } catch (error) {
      Logger.error('Theme', 'theme save failed', error);
    }
  }

  @visibleForTesting
  void debugSetMode(ThemeMode mode) {
    _mode = mode;
    notifyListeners();
  }
}
