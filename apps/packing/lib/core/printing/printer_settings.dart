// Persisted printer settings: the saved (default) printer.
//
// Storage is a tiny JSON file in the app documents directory
// (`printer_settings.json`) via path_provider. `shared_preferences`
// is not in pubspec and must not be added by this slice; a JSON file
// is enough for one small record and keeps the dependency surface
// unchanged. On web the settings live in memory only (web is
// compile-proof only; the app is mobile-first).

import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:path_provider/path_provider.dart';

import '../utils/logger.dart';
import 'sticker_printer.dart';

/// The persisted printer choice. Null [defaultPrinter] means "no printer
/// picked yet" — the settings page prompts the user to scan.
class PrinterSettings {
  const PrinterSettings({this.defaultPrinter});

  final DiscoveredPrinter? defaultPrinter;

  Map<String, dynamic> toJson() => <String, dynamic>{
        'defaultPrinter': defaultPrinter?.toJson(),
      };

  factory PrinterSettings.fromJson(Map<String, dynamic> json) {
    final raw = json['defaultPrinter'];
    return PrinterSettings(
      defaultPrinter: raw is Map<String, dynamic>
          ? DiscoveredPrinter.fromJson(raw)
          : null,
    );
  }
}

class PrinterSettingsStore {
  static const _logTag = 'PrinterSettings';
  static const String _fileName = 'printer_settings.json';

  PrinterSettings _memoryFallback = const PrinterSettings();

  /// Loads the saved settings. Returns empty settings (no default
  /// printer) when nothing was saved yet or the file is unreadable —
  /// a corrupt file must never crash startup.
  Future<PrinterSettings> load() async {
    if (kIsWeb) {
      return _memoryFallback;
    }
    try {
      final file = await _file();
      if (!await file.exists()) {
        return const PrinterSettings();
      }
      final raw = await file.readAsString();
      final json = jsonDecode(raw);
      if (json is! Map<String, dynamic>) {
        return const PrinterSettings();
      }
      return PrinterSettings.fromJson(json);
    } on Exception catch (e) {
      Logger.error(_logTag, 'failed to load settings, using defaults', e);
      return const PrinterSettings();
    }
  }

  /// Saves [settings] (overwrites the file).
  Future<void> save(PrinterSettings settings) async {
    _memoryFallback = settings;
    if (kIsWeb) {
      return;
    }
    try {
      final file = await _file();
      await file.writeAsString(jsonEncode(settings.toJson()));
    } on Exception catch (e) {
      Logger.error(_logTag, 'failed to save settings', e);
    }
  }

  /// Saves [printer] as the default printer.
  Future<void> saveDefaultPrinter(DiscoveredPrinter printer) =>
      save(PrinterSettings(defaultPrinter: printer));

  /// Clears the saved default printer.
  Future<void> clearDefaultPrinter() =>
      save(const PrinterSettings());

  Future<File> _file() async {
    final dir = await getApplicationDocumentsDirectory();
    return File('${dir.path}/$_fileName');
  }
}
