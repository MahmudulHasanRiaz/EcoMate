import 'package:material_ui/material_ui.dart';

import 'design_tokens.dart';

/// Light/dark [ThemeData] built ONLY from [DesignTokens].
class AppTheme {
  const AppTheme._();

  /// Bundled Bangla UI font (pubspec `fonts:`). Anek Bangla's
  /// Bengali digits (০-৯) are correct, so Bangla counts/times stay
  /// in this family — no digit fallback needed. Latin identifiers
  /// (order ID/SKU/phone) also render in it on Bangla pages, which
  /// keeps one consistent voice per page.
  static const String banglaFontFamily = 'AnekBangla';

  static ThemeData get light => _build(Brightness.light);

  static ThemeData get dark => _build(Brightness.dark);

  static ThemeData lightFor({bool bangla = false}) =>
      _build(Brightness.light, bangla: bangla);

  static ThemeData darkFor({bool bangla = false}) =>
      _build(Brightness.dark, bangla: bangla);

  static ThemeData _build(Brightness brightness, {bool bangla = false}) {
    final isDark = brightness == Brightness.dark;
    final primary = isDark ? DesignTokens.primaryDark : DesignTokens.primaryLight;
    final onPrimary = isDark ? DesignTokens.onPrimaryDark : DesignTokens.onPrimaryLight;
    final background = isDark ? DesignTokens.backgroundDark : DesignTokens.backgroundLight;
    final card = isDark ? DesignTokens.cardDark : DesignTokens.cardLight;
    final text = isDark ? DesignTokens.textDark : DesignTokens.textLight;
    final textSecondary =
        isDark ? DesignTokens.textSecondaryDark : DesignTokens.textSecondaryLight;
    final border = isDark ? DesignTokens.borderDark : DesignTokens.borderLight;
    final danger = isDark ? DesignTokens.dangerDark : DesignTokens.dangerLight;
    final amber = isDark ? DesignTokens.amberDark : DesignTokens.amberLight;

    // Complete scheme: every role the UI reads is token-set for BOTH
    // brightnesses. Unspecified roles used to default to solid primary
    // (primaryContainer) / black-ish variants, which made selected
    // chips color-on-color and dark surfaces wrong (Boss 2026-12-28).
    final colorScheme = ColorScheme(
      brightness: brightness,
      primary: primary,
      onPrimary: onPrimary,
      primaryContainer:
          isDark
              ? DesignTokens.primaryContainerDark
              : DesignTokens.primaryContainerLight,
      onPrimaryContainer:
          isDark
              ? DesignTokens.onPrimaryContainerDark
              : DesignTokens.onPrimaryContainerLight,
      secondary: primary,
      onSecondary: onPrimary,
      secondaryContainer:
          isDark
              ? DesignTokens.primaryContainerDark
              : DesignTokens.primaryContainerLight,
      onSecondaryContainer:
          isDark
              ? DesignTokens.onPrimaryContainerDark
              : DesignTokens.onPrimaryContainerLight,
      tertiary: primary,
      onTertiary: onPrimary,
      tertiaryContainer:
          isDark
              ? DesignTokens.surfaceContainerHighDark
              : DesignTokens.surfaceContainerHighLight,
      onTertiaryContainer: text,
      surface: card,
      onSurface: text,
      onSurfaceVariant: textSecondary,
      surfaceContainerLowest: card,
      surfaceContainerLow:
          isDark
              ? DesignTokens.surfaceContainerLowDark
              : DesignTokens.surfaceContainerLowLight,
      surfaceContainer:
          isDark
              ? DesignTokens.surfaceContainerDark
              : DesignTokens.surfaceContainerLight,
      surfaceContainerHigh:
          isDark
              ? DesignTokens.surfaceContainerHighDark
              : DesignTokens.surfaceContainerHighLight,
      surfaceContainerHighest:
          isDark
              ? DesignTokens.surfaceContainerHighestDark
              : DesignTokens.surfaceContainerHighestLight,
      outline: border,
      outlineVariant: border,
      error: danger,
      onError: DesignTokens.onPrimaryLight,
      errorContainer:
          isDark
              ? DesignTokens.errorContainerDark
              : DesignTokens.errorContainerLight,
      onErrorContainer:
          isDark
              ? DesignTokens.onErrorContainerDark
              : DesignTokens.onErrorContainerLight,
      inverseSurface: isDark ? DesignTokens.cardLight : DesignTokens.textLight,
      onInverseSurface:
          isDark ? DesignTokens.textLight : DesignTokens.onPrimaryLight,
      shadow: DesignTokens.textLight,
      scrim: DesignTokens.textLight,
    );

    final borderRadius = BorderRadius.circular(DesignTokens.radius);
    final outlineBorder = OutlineInputBorder(
      borderRadius: borderRadius,
      borderSide: BorderSide(color: border),
    );

    return ThemeData(
      brightness: brightness,
      // Bangla pages use the bundled Anek Bangla everywhere;
      // English keeps the platform Latin font. ThemeData.fontFamily
      // flows into the text theme and default text style, so
      // widget-level TextStyles without a family inherit it.
      fontFamily: bangla ? banglaFontFamily : null,
      fontFamilyFallback: bangla ? const ['Noto Sans Bengali'] : null,
      colorScheme: colorScheme,
      scaffoldBackgroundColor: background,
      cardColor: card,
      primaryColor: primary,
      textTheme: TextTheme(
        bodyMedium: TextStyle(color: text, fontSize: DesignTokens.fieldFontSize),
        bodySmall: TextStyle(color: textSecondary, fontSize: 13),
        titleMedium: TextStyle(color: text, fontSize: 16, fontWeight: FontWeight.w600),
      ),
      appBarTheme: AppBarTheme(
        backgroundColor: background,
        foregroundColor: text,
        elevation: 0,
        centerTitle: true,
        titleTextStyle: TextStyle(color: text, fontSize: 16, fontWeight: FontWeight.w600),
      ),
      cardTheme: CardThemeData(
        color: card,
        elevation: 2,
        shape: RoundedRectangleBorder(borderRadius: borderRadius),
        margin: EdgeInsets.zero,
      ),
      elevatedButtonTheme: ElevatedButtonThemeData(
        style: ElevatedButton.styleFrom(
          backgroundColor: primary,
          foregroundColor: onPrimary,
          minimumSize: const Size(64, DesignTokens.buttonHeight),
          shape: RoundedRectangleBorder(borderRadius: borderRadius),
          textStyle: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600),
        ),
      ),
      textButtonTheme: TextButtonThemeData(
        style: TextButton.styleFrom(
          foregroundColor: primary,
          shape: RoundedRectangleBorder(borderRadius: borderRadius),
          textStyle: const TextStyle(fontSize: 14, fontWeight: FontWeight.w500),
        ),
      ),
      // Radius system completed: 4px controls, 6px dialogs/sheets —
      // no Material stadium/28px defaults anywhere.
      outlinedButtonTheme: OutlinedButtonThemeData(
        style: OutlinedButton.styleFrom(
          foregroundColor: primary,
          minimumSize: const Size(64, DesignTokens.buttonHeight),
          shape: RoundedRectangleBorder(borderRadius: borderRadius),
        ),
      ),
      filledButtonTheme: FilledButtonThemeData(
        style: FilledButton.styleFrom(
          backgroundColor: primary,
          foregroundColor: onPrimary,
          minimumSize: const Size(64, DesignTokens.buttonHeight),
          shape: RoundedRectangleBorder(borderRadius: borderRadius),
        ),
      ),
      dialogTheme: DialogThemeData(
        backgroundColor: card,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(DesignTokens.dialogRadius),
        ),
      ),
      bottomSheetTheme: BottomSheetThemeData(
        backgroundColor: card,
        shape: const RoundedRectangleBorder(
          borderRadius: BorderRadius.vertical(
            top: Radius.circular(DesignTokens.dialogRadius),
          ),
        ),
      ),
      chipTheme: ChipThemeData(
        shape: RoundedRectangleBorder(borderRadius: borderRadius),
        side: BorderSide(color: border),
      ),
      segmentedButtonTheme: SegmentedButtonThemeData(
        style: SegmentedButton.styleFrom(
          shape: RoundedRectangleBorder(borderRadius: borderRadius),
        ),
      ),
      navigationRailTheme: NavigationRailThemeData(
        backgroundColor: card,
        indicatorColor: primary.withValues(alpha: 0.12),
        indicatorShape: RoundedRectangleBorder(borderRadius: borderRadius),
        selectedIconTheme: IconThemeData(color: primary),
        unselectedIconTheme: IconThemeData(color: textSecondary),
        selectedLabelTextStyle: TextStyle(
          color: primary,
          fontSize: 12,
          fontWeight: FontWeight.w600,
        ),
        unselectedLabelTextStyle: TextStyle(color: textSecondary, fontSize: 12),
      ),
      scrollbarTheme: ScrollbarThemeData(
        thickness: const WidgetStatePropertyAll(6),
        radius: const Radius.circular(DesignTokens.radius),
        thumbColor: WidgetStatePropertyAll(
          textSecondary.withValues(alpha: 0.45),
        ),
      ),
      inputDecorationTheme: InputDecorationTheme(
        filled: true,
        fillColor: card,
        contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
        border: outlineBorder,
        enabledBorder: outlineBorder,
        focusedBorder: outlineBorder.copyWith(
          borderSide: BorderSide(color: primary, width: 1.5),
        ),
        errorBorder: outlineBorder.copyWith(borderSide: BorderSide(color: danger)),
        focusedErrorBorder: outlineBorder.copyWith(
          borderSide: BorderSide(color: danger, width: 1.5),
        ),
        hintStyle: TextStyle(color: textSecondary, fontSize: DesignTokens.fieldFontSize),
        labelStyle: TextStyle(color: textSecondary, fontSize: DesignTokens.fieldFontSize),
      ),
      bottomNavigationBarTheme: BottomNavigationBarThemeData(
        backgroundColor: card,
        selectedItemColor: primary,
        unselectedItemColor: textSecondary,
        selectedLabelStyle: const TextStyle(fontSize: 11, fontWeight: FontWeight.w600),
        unselectedLabelStyle: const TextStyle(fontSize: 11),
        type: BottomNavigationBarType.fixed,
        elevation: 4,
      ),
      dividerColor: border,
      iconTheme: IconThemeData(color: textSecondary),
      snackBarTheme: SnackBarThemeData(
        backgroundColor: isDark ? DesignTokens.cardDark : DesignTokens.textLight,
        contentTextStyle: TextStyle(
          color: isDark ? DesignTokens.textDark : DesignTokens.onPrimaryLight,
        ),
        shape: RoundedRectangleBorder(borderRadius: borderRadius),
        behavior: SnackBarBehavior.floating,
      ),
      // Page transitions: shared-axis slide+fade, 280ms
      // easeOutCubic both ways (web parity) instead of the
      // stiff default zoom on Android.
      pageTransitionsTheme: const PageTransitionsTheme(
        builders: <TargetPlatform, PageTransitionsBuilder>{
          TargetPlatform.android: _EcoPageTransitions(),
          TargetPlatform.iOS: _EcoPageTransitions(),
          TargetPlatform.macOS: _EcoPageTransitions(),
          TargetPlatform.windows: _EcoPageTransitions(),
          TargetPlatform.linux: _EcoPageTransitions(),
          TargetPlatform.fuchsia: _EcoPageTransitions(),
        },
      ),
      splashFactory: InkSparkle.splashFactory,
      extensions: <ThemeExtension<dynamic>>[
        _StatusColors(amber: amber, danger: danger, primary: primary),
      ],
    );
  }
}

/// Status colors exposed through the theme (still token-driven).
class _StatusColors extends ThemeExtension<_StatusColors> {
  const _StatusColors({required this.amber, required this.danger, required this.primary});

  final Color amber;
  final Color danger;
  final Color primary;

  @override
  _StatusColors copyWith({Color? amber, Color? danger, Color? primary}) {
    return _StatusColors(
      amber: amber ?? this.amber,
      danger: danger ?? this.danger,
      primary: primary ?? this.primary,
    );
  }

  @override
  _StatusColors lerp(ThemeExtension<_StatusColors>? other, double t) {
    if (other is! _StatusColors) return this;
    return _StatusColors(
      amber: Color.lerp(amber, other.amber, t) ?? amber,
      danger: Color.lerp(danger, other.danger, t) ?? danger,
      primary: Color.lerp(primary, other.primary, t) ?? primary,
    );
  }
}


/// Slide 6% + fade, easeOutCubic, interruptible — the same
/// motion language as InboxMotion sheets/bubbles.
class _EcoPageTransitions extends PageTransitionsBuilder {
  const _EcoPageTransitions();

  @override
  Widget buildTransitions<T>(
    PageRoute<T> route,
    BuildContext context,
    Animation<double> animation,
    Animation<double> secondaryAnimation,
    Widget child,
  ) {
    if (MediaQuery.disableAnimationsOf(context)) return child;
    final curved = CurvedAnimation(
      parent: animation,
      curve: Curves.easeOutCubic,
      reverseCurve: Curves.easeInCubic,
    );
    return FadeTransition(
      opacity: curved,
      child: SlideTransition(
        position: Tween<Offset>(
          begin: const Offset(0.06, 0),
          end: Offset.zero,
        ).animate(curved),
        child: child,
      ),
    );
  }
}
