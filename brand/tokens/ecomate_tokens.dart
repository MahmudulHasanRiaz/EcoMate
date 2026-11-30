// EcoMate brand tokens for Flutter — v1.0, 30 Nov 2026
// Copy into your theme file. Source of truth: EcoMate Brand Guideline.
import 'package:flutter/material.dart';

class EcoMateColors {
  /// Primary brand blue — the mark; "Eco" on light backgrounds.
  static const Color brand = Color(0xFF1446CB);

  /// Bright blue — glows, highlights, profile-picture gradient.
  static const Color bright = Color(0xFF0555FF);

  /// Navy — "Mate" on light backgrounds; headings.
  static const Color navy = Color(0xFF031233);

  /// Deep navy — profile-picture background, darkest surface.
  static const Color deep = Color(0xFF020923);

  /// Brand blue lifted for dark backgrounds — dark lockup icon + "Eco".
  static const Color darkBlue = Color(0xFF5B8CFF);

  /// Dark surface / dark lockup background.
  static const Color darkBg = Color(0xFF04060F);

  static const Color white = Color(0xFFFFFFFF);
}

/// Wordmark: Plus Jakarta Sans Bold, letter-spacing -2%.
/// Add the font via pubspec assets or google_fonts:
///   GoogleFonts.plusJakartaSans(fontWeight: FontWeight.w700, letterSpacing: -0.02 * fontSize)
