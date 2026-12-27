import 'dart:math' as math;

import 'package:ecomate_packing/core/theme/app_theme.dart';
import 'package:ecomate_packing/core/theme/theme_controller.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

double _contrast(Color a, Color b) {
  double lum(Color c) {
    double f(double v) =>
        v <= 0.03928 ? v / 12.92 : math.pow((v + 0.055) / 1.055, 2.4) as double;
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  }

  final la = lum(a);
  final lb = lum(b);
  final hi = math.max(la, lb);
  final lo = math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

class _MemoryThemeStore implements ThemeStore {
  String? value;
  @override
  Future<String?> read() async => value;
  @override
  Future<void> write(String code) async => value = code;
}

void main() {
  group('round3 theme contrast (Boss: selected label invisible)', () {
    for (final (name, theme) in <(String, ThemeData)>[
      ('light', AppTheme.light),
      ('dark', AppTheme.dark),
    ]) {
      test('$name selected pill/chip text contrasts its container', () {
        final scheme = theme.colorScheme;
        // Selected platform pill + filter chip.
        expect(
          _contrast(scheme.onPrimaryContainer, scheme.primaryContainer),
          greaterThan(4.5),
        );
        expect(scheme.primaryContainer, isNot(scheme.primary));
        // Unselected chip + body text.
        expect(
          _contrast(scheme.onSurface, scheme.surfaceContainerLow),
          greaterThan(4.5),
        );
        expect(
          _contrast(scheme.onSurfaceVariant, scheme.surface),
          greaterThan(4.5),
        );
        // Own bubble + date pill.
        expect(_contrast(scheme.onPrimary, scheme.primary), greaterThan(3));
        expect(
          _contrast(scheme.onInverseSurface, scheme.inverseSurface),
          greaterThan(4.5),
        );
        expect(
          _contrast(scheme.onErrorContainer, scheme.errorContainer),
          greaterThan(4.5),
        );
      });
    }
  });

  group('theme controller', () {
    test('defaults to system, persists manual choice', () async {
      final store = _MemoryThemeStore();
      final controller = ThemeController(store: store);
      expect(controller.mode, ThemeMode.system);
      await controller.setMode(ThemeMode.dark);
      expect(store.value, 'dark');
      final reloaded = ThemeController(store: store);
      await reloaded.loadPersisted();
      expect(reloaded.mode, ThemeMode.dark);
      await reloaded.setMode(ThemeMode.system);
      expect(store.value, 'system');
    });
  });
}
