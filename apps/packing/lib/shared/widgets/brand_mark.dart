import 'dart:math' as math;

import 'package:flutter_svg/flutter_svg.dart';
import 'package:material_ui/material_ui.dart';

import '../../core/l10n/locale_controller.dart';

/// The EcoMate V2 Polished three-leaf "E" mark (brand/01_Main-Icon).
///
/// Theme-aware per the brand guideline: brand blue #1446CB on light
/// surfaces, the white mark on dark surfaces — never blue-on-dark.
/// [white] forces the white mark (for filled primary surfaces, e.g.
/// inside [AppButton]'s loading state, where the fill is the brand
/// blue in both themes).
class EcoMateMark extends StatelessWidget {
  const EcoMateMark({super.key, this.size = 36, this.white = false});

  final double size;

  /// Force the white mark (filled primary surface).
  final bool white;

  @override
  Widget build(BuildContext context) {
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final asset = white || isDark
        ? 'assets/brand/ecomate_mark_white.svg'
        : 'assets/brand/ecomate_mark.svg';
    return SvgPicture.asset(
      asset,
      width: size,
      height: size,
      semanticsLabel: 'EcoMate',
    );
  }
}

/// App name with the original EcoMate mark beside it (Boss
/// 2026-12-30) — one clean header identity for every app:
/// mark 22 + name, no extra decoration.
class AppBrandTitle extends StatelessWidget {
  const AppBrandTitle(this.name, {super.key, this.fontSize = 20});

  final String name;
  final double fontSize;

  @override
  Widget build(BuildContext context) {
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        const EcoMateMark(size: 22),
        const SizedBox(width: 8),
        Flexible(
          child: Text(
            name,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(fontSize: fontSize, fontWeight: FontWeight.w700),
          ),
        ),
      ],
    );
  }
}

/// Animated EcoMate loader — the three V2 leaves assemble
/// top-to-bottom (160 ms stagger), hold briefly as the complete
/// solid logo, then release sequentially (1700 ms loop). The mark
/// is NEVER spun or breathed as one piece (Boss, 2026-12-06).
/// Travel and glow scale with [size]: tiny inline loaders stay
/// crisp with no blur; the glow belongs to large/full-page sizes.
/// Reduced motion renders the static mark.
///
/// Sizes: [small] (20, inline in buttons/rows), [medium] (36, page
/// sections), [large] (56, full-page gates). [white] is the filled
/// primary-surface variant, like [EcoMateMark]. Otherwise the mark
/// is brand blue #1446CB on light and lifted #5B8CFF on dark.
class EcoMateLoader extends StatefulWidget {
  const EcoMateLoader({super.key, this.size = medium, this.white = false});

  static const double small = 20;
  static const double medium = 36;
  static const double large = 56;

  final double size;
  final bool white;

  @override
  State<EcoMateLoader> createState() => _EcoMateLoaderState();
}

class _EcoMateLoaderState extends State<EcoMateLoader>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller;

  @override
  void initState() {
    super.initState();
    _controller = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 1700),
    );
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (MediaQuery.disableAnimationsOf(context)) {
      _controller.stop();
      _controller.value = 0;
    } else if (!_controller.isAnimating) {
      _controller.repeat();
    }
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final color = widget.white
        ? const Color(0xFFFFFFFF)
        : isDark
        ? const Color(0xFF5B8CFF)
        : const Color(0xFF1446CB);
    final reduceMotion = MediaQuery.disableAnimationsOf(context);
    return Semantics(
      label: LocaleController.instance.strings.loading,
      child: SizedBox(
        width: widget.size,
        height: widget.size,
        child: AnimatedBuilder(
          animation: _controller,
          builder: (context, _) => CustomPaint(
            painter: EcoMateLoaderPainter(
              color: color,
              progress: reduceMotion ? null : _controller.value,
            ),
          ),
        ),
      ),
    );
  }
}

/// Paints the three V2 leaves (verbatim paths, 192 viewBox) with
/// the assemble/hold/release motion. [progress] null = static
/// (reduced motion).
class EcoMateLoaderPainter extends CustomPainter {
  const EcoMateLoaderPainter({required this.color, required this.progress});

  final Color color;
  final double? progress;

  static final List<Path> _leaves = [
    Path()
      ..moveTo(98.33, 26.71)
      ..cubicTo(75.42, 43.69, 34.42, 82.87, 66.20, 107.43)
      ..cubicTo(59.44, 98.66, 60.88, 81.85, 86.90, 61.92)
      ..cubicTo(102.94, 49.73, 105.11, 36.19, 98.33, 26.71)
      ..close(),
    Path()
      ..moveTo(115.08, 56.21)
      ..cubicTo(92.17, 73.19, 51.17, 112.37, 82.95, 136.93)
      ..cubicTo(76.19, 128.16, 77.63, 111.35, 103.65, 91.42)
      ..cubicTo(119.69, 79.23, 121.86, 65.69, 115.08, 56.21)
      ..close(),
    Path()
      ..moveTo(131.83, 85.71)
      ..cubicTo(108.92, 102.69, 67.92, 141.87, 99.70, 166.43)
      ..cubicTo(92.94, 157.66, 94.38, 140.85, 120.40, 120.92)
      ..cubicTo(136.44, 108.73, 138.61, 95.19, 131.83, 85.71)
      ..close(),
  ];

  /// One leaf's state at phase [t] (0..1): opacity, scale, vertical
  /// travel as a fraction of loader size, and travelling-glow amount.
  /// Assemble with a slight overshoot, settle into the solid hold,
  /// then release. Segment shaping is cubic-bezier(0.4, 0, 0.2, 1),
  /// matching the web loaders.
  static ({double opacity, double scale, double travel, double glow}) leafState(
    double t,
  ) {
    double seg(double a, double b, double from, double to) {
      final x = ((t - a) / (b - a)).clamp(0.0, 1.0);
      final eased = const Cubic(0.4, 0, 0.2, 1).transform(x);
      return from + (to - from) * eased;
    }

    if (t < 0.18) {
      return (
        opacity: seg(0, 0.18, 0.14, 1),
        scale: seg(0, 0.18, 0.92, 1.045),
        travel: seg(0, 0.18, 0.08, 0),
        glow: seg(0, 0.18, 0, 1),
      );
    }
    if (t < 0.26) {
      return (
        opacity: 1,
        scale: seg(0.18, 0.26, 1.045, 1),
        travel: 0,
        glow: seg(0.18, 0.26, 1, 0.35),
      );
    }
    if (t < 0.58) {
      return (opacity: 1, scale: 1, travel: 0, glow: 0.35);
    }
    if (t < 0.72) {
      return (
        opacity: seg(0.58, 0.72, 1, 0.22),
        scale: seg(0.58, 0.72, 1, 0.96),
        travel: seg(0.58, 0.72, 0, -0.056),
        glow: seg(0.58, 0.72, 0.35, 0),
      );
    }
    if (t < 0.86) {
      return (
        opacity: seg(0.72, 0.86, 0.22, 0.14),
        scale: seg(0.72, 0.86, 0.96, 0.92),
        travel: seg(0.72, 0.86, -0.056, 0.08),
        glow: 0,
      );
    }
    return (opacity: 0.14, scale: 0.92, travel: 0.08, glow: 0);
  }

  @override
  void paint(Canvas canvas, Size size) {
    final unit = size.width / 192;
    // Travel caps at the large size; glow only from medium up,
    // strongest on large — tiny inline sizes stay crisp.
    final travelPx = math.min(size.width, EcoMateLoader.large);
    final glowSigma = size.width >= EcoMateLoader.large
        ? 3.0
        : size.width >= EcoMateLoader.medium
        ? 1.2
        : 0.0;
    for (var i = 0; i < _leaves.length; i++) {
      final state = progress == null
          ? (opacity: 1.0, scale: 1.0, travel: 0.0, glow: 0.0)
          : leafState((progress! - i * (160 / 1700)) % 1.0);
      final bounds = _leaves[i].getBounds();
      canvas.save();
      canvas.scale(unit);
      canvas.translate(
        bounds.center.dx + state.travel * travelPx / unit * -0.45,
        bounds.center.dy + state.travel * travelPx / unit,
      );
      canvas.scale(state.scale);
      canvas.translate(-bounds.center.dx, -bounds.center.dy);
      if (glowSigma > 0 && state.glow > 0) {
        final glow = Paint()
          ..color = color.withValues(alpha: 0.38 * state.glow)
          ..maskFilter = MaskFilter.blur(BlurStyle.normal, glowSigma / unit);
        canvas.drawPath(_leaves[i], glow);
      }
      canvas.drawPath(
        _leaves[i],
        Paint()..color = color.withValues(alpha: state.opacity),
      );
      canvas.restore();
    }
  }

  @override
  bool shouldRepaint(EcoMateLoaderPainter old) =>
      old.color != color || old.progress != progress;
}
