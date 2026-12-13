import 'package:flutter/widgets.dart';

/// Design tokens — the single source of truth for sizes and colors.
///
/// From ARCHITECTURE.md §7 (UI preview v3). Nothing outside this file
/// hard-codes a color or a size; [AppTheme] only consumes these tokens.
class DesignTokens {
  const DesignTokens._();

  // -- Primary brand blue (EcoMate brand tokens, brand/05_Tokens) --------
  // Light: brand #1446CB. Dark: lifted #5B8CFF (readable on dark surfaces).
  static const Color primaryLight = Color(0xFF1446CB);
  static const Color primaryDark = Color(0xFF5B8CFF);

  /// Text/icons on a filled primary surface.
  static const Color onPrimaryLight = Color(0xFFFFFFFF);
  static const Color onPrimaryDark = Color(0xFF04060F);

  // -- Background / card ---------------------------------------------------
  static const Color backgroundLight = Color(0xFFF7F9FB);
  static const Color backgroundDark = Color(0xFF04060F);
  static const Color cardLight = Color(0xFFFFFFFF);
  static const Color cardDark = Color(0xFF0D1226);

  // -- Text ----------------------------------------------------------------
  static const Color textLight = Color(0xFF101613);
  static const Color textDark = Color(0xFFF5F7F5);
  static const Color textSecondaryLight = Color(0xFF5A665E);
  static const Color textSecondaryDark = Color(0xFF9AA7B4);

  // -- Borders / dividers --------------------------------------------------
  static const Color borderLight = Color(0xFFDCE3DC);
  static const Color borderDark = Color(0xFF232B45);

  // -- Status: crisp, never muted ------------------------------------------
  static const Color amberLight = Color(0xFFD97706);
  static const Color amberDark = Color(0xFFF59E0B);
  static const Color dangerLight = Color(0xFFDC2626);
  static const Color dangerDark = Color(0xFFEF4444);

  // -- Sizes (logical pixels) ----------------------------------------------
  /// Card / button corner radius (4px max).
  static const double radius = 4.0;

  /// Primary button height — compact 36–40px controls (v2).
  static const double buttonHeight = 40.0;

  /// Large scan-action button height.
  static const double scanButtonHeight = 50.0;

  /// Text field height.
  static const double fieldHeight = 38.0;

  /// Text field font size (16px avoids the iOS auto-zoom).
  static const double fieldFontSize = 16.0;

  /// Bottom tab bar height — 56px fits icon + label for the 5-item
  /// v2 nav (Home / Queue / My Hold / Done / More); 43px overflowed.
  static const double tabBarHeight = 60.0;

  /// Compact page padding (minimalist, less than a generic app).
  static const double pagePadding = 16.0;
  static const double cardPadding = 16.0;

  // -- Desktop (Desktop Packing foundation) ---------------------------------
  /// Min width for the desktop shell: rail sidebar + master-detail
  /// instead of the bottom nav. Above the 800x600 default test surface
  /// on purpose — mobile-shell tests keep their bottom-nav path.
  static const double desktopRailMinWidth = 900.0;

  /// Queue list pane width in master-detail: proportional, clamped —
  /// at 900px the detail pane must not starve, at ultrawide the list
  /// must not stay a narrow strip.
  static double desktopListPaneWidth(double windowWidth) =>
      (windowWidth * 0.34).clamp(320.0, 460.0);

  /// Content cap for non-master-detail screens on wide windows.
  static const double desktopContentMaxWidth = 880.0;

  /// Dialog / bottom-sheet corner radius (6px max).
  static const double dialogRadius = 6.0;

  /// Width of the desktop rail sidebar.
  static const double desktopRailWidth = 112.0;
}
