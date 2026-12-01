/// Packing design tokens — mirrors ARCHITECTURE.md §7 (UI preview v3).
///
/// NOTE: the parallel core slice owns `lib/core/theme/design_tokens.dart`,
/// which did not exist when this slice was built, and the shared widgets
/// (`lib/shared/widgets/`) do not exist either. These values are copied
/// verbatim from §7 so the packing screens match the preview exactly;
/// when the core tokens land, delete this file and re-point the imports
/// (the constant names match the §7 token names). Never hard-code a
/// size or color in a packing widget — use these.
library;

import 'package:material_ui/material_ui.dart';

/// Single source of truth for packing sizes/colors (ARCHITECTURE.md §7).
class PackingTokens {
  PackingTokens._();

  // Colors — light / dark (EcoMate brand tokens, brand/05_Tokens).
  static const Color primaryLight = Color(0xFF1446CB);
  static const Color primaryDark = Color(0xFF5B8CFF);
  static const Color backgroundLight = Color(0xFFF7F9FB);
  static const Color backgroundDark = Color(0xFF04060F);
  static const Color cardLight = Colors.white;
  static const Color cardDark = Color(0xFF0D1226);
  static const Color textLight = Color(0xFF111111);
  static const Color textDark = Color(0xFFF5F5F5);

  /// Crisp amber (not muted), same in both themes.
  static const Color warning = Color(0xFFF59E0B);

  /// Crisp red (not muted), same in both themes.
  static const Color danger = Color(0xFFDC2626);

  static const Color success = Color(0xFF059669);

  // Sizes — same in both themes.
  /// 4px max radius (cards/buttons).
  static const double radius = 4.0;

  /// Primary button height — compact 36–40px controls (v2).
  static const double buttonHeight = 40.0;

  /// Home "Scan sticker" entry height (same as the scan action).
  static const double homeScanButtonHeight = 50.0;

  /// Scan button height.
  static const double scanButtonHeight = 50.0;

  /// Text field height; font 16px (no iOS auto-zoom).
  static const double fieldHeight = 38.0;
  static const double fieldFontSize = 16.0;

  /// Bottom tab bar height — 56px fits icon + label for the 5-item
  /// v2 nav (Home / Queue / My Hold / Done / More); 43px overflowed.
  static const double tabBarHeight = 60.0;

  /// Compact spacing — minimalist, less padding than a generic app.
  static const double padding = 12.0;
  static const double paddingSmall = 8.0;
  static const double gap = 8.0;

  static bool _isDark(BuildContext context) =>
      Theme.of(context).brightness == Brightness.dark;

  static Color primary(BuildContext context) =>
      _isDark(context) ? primaryDark : primaryLight;

  static Color background(BuildContext context) =>
      _isDark(context) ? backgroundDark : backgroundLight;

  static Color card(BuildContext context) =>
      _isDark(context) ? cardDark : cardLight;

  static Color text(BuildContext context) =>
      _isDark(context) ? textDark : textLight;

  static Color mutedText(BuildContext context) =>
      _isDark(context) ? Colors.white70 : Colors.black54;

  static Color border(BuildContext context) =>
      _isDark(context) ? Colors.white24 : Colors.black12;
}
