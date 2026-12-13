import 'package:material_ui/material_ui.dart';

import '../../core/theme/design_tokens.dart';

/// Caps content width on wide desktop windows so rows/buttons do not
/// stretch edge-to-edge at 1440/1920. No-op below the cap.
class DesktopContent extends StatelessWidget {
  const DesktopContent({super.key, required this.child, this.maxWidth});

  final Widget child;
  final double? maxWidth;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: ConstrainedBox(
        constraints: BoxConstraints(
          maxWidth: maxWidth ?? DesignTokens.desktopContentMaxWidth,
        ),
        child: child,
      ),
    );
  }
}

/// Horizontal gutter that centres content at
/// [DesignTokens.desktopContentMaxWidth] on wide windows; 0 below it.
/// Use as list padding where wrapping would break the scrollable.
double desktopGutter(BuildContext context) =>
    desktopGutterForWidth(MediaQuery.sizeOf(context).width);

/// Gutter for a known available width. Sections hosted in the
/// desktop master-detail list pane must use THIS with their layout
/// constraints — the window-width gutter would crush a 380px pane
/// on a 1920px window (Build 11).
double desktopGutterForWidth(double width) {
  final extra = (width - DesignTokens.desktopContentMaxWidth) / 2;
  return extra > 0 ? extra : 0;
}
