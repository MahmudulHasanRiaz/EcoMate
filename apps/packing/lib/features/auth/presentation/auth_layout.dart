import 'dart:math' as math;

import 'package:flutter/widgets.dart';

import '../../../core/theme/design_tokens.dart';

/// Shared auth-screen layout (login + OTP).
///
/// The content is vertically centered when there is room, and scrolls
/// above the keyboard when there isn't. The earlier layout
/// (`Center` > `SingleChildScrollView`) re-centered the whole card
/// inside the keyboard-shrunken viewport, so the card jumped, the
/// brand header could clip, and the primary button could sit behind
/// the keyboard until the user scrolled by hand ("uneasy", hard to
/// tap while typing). This pattern anchors the content instead: the
/// scroll view is at least as tall as the visible area, its column
/// centers the content within that height, and when the keyboard
/// shrinks the area the content flows from the top and scrolls.
/// Dragging dismisses the keyboard; the focused field scrolls into
/// view on its own (Flutter's `ensureVisible` on focus).
///
/// Horizontally the content is capped at 400px and CENTERED at every
/// width (Build 12: the shrink-wrapped column left the card hugging
/// the left edge on wide desktop windows).
class AuthScrollLayout extends StatelessWidget {
  const AuthScrollLayout({super.key, required this.child});

  /// The auth content (card + footer lines).
  final Widget child;

  /// Auth content max width, phone and desktop alike.
  static const double maxContentWidth = 400;

  @override
  Widget build(BuildContext context) {
    return SafeArea(
      child: LayoutBuilder(
        builder: (context, constraints) {
          return SingleChildScrollView(
            keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
            padding: const EdgeInsets.all(DesignTokens.pagePadding),
            child: ConstrainedBox(
              constraints: BoxConstraints(
                minHeight: math.max(
                  0,
                  constraints.maxHeight - DesignTokens.pagePadding * 2,
                ),
              ),
              child: Column(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  Center(
                    child: ConstrainedBox(
                      constraints: const BoxConstraints(
                        maxWidth: maxContentWidth,
                      ),
                      child: SizedBox(width: double.infinity, child: child),
                    ),
                  ),
                ],
              ),
            ),
          );
        },
      ),
    );
  }
}
