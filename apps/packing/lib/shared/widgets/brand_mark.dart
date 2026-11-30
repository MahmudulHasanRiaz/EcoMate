import 'package:flutter_svg/flutter_svg.dart';
import 'package:material_ui/material_ui.dart';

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

/// Animated EcoMate loader — the V2 mark breathing gently (scale
/// 0.92 → 1.08, 1100 ms, ease-in-out). The mark is NEVER rotated: a
/// spinning "E" reads as broken.
///
/// Sizes: [small] (20, inline in buttons/rows), [medium] (36, page
/// sections), [large] (56, full-page gates). [white] is the filled
/// primary-surface variant, like [EcoMateMark].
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
  late final Animation<double> _scale;

  @override
  void initState() {
    super.initState();
    _controller = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 1100),
    )..repeat(reverse: true);
    _scale = Tween<double>(
      begin: 0.92,
      end: 1.08,
    ).animate(CurvedAnimation(parent: _controller, curve: Curves.easeInOut));
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return ScaleTransition(
      scale: _scale,
      child: EcoMateMark(size: widget.size, white: widget.white),
    );
  }
}
