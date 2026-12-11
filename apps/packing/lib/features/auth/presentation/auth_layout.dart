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
class AuthScrollLayout extends StatelessWidget {
  const AuthScrollLayout({super.key, required this.child});

  /// The auth content (card + footer lines), already width-capped by
  /// the caller (400px) where needed.
  final Widget child;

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
                minHeight:
                    constraints.maxHeight - DesignTokens.pagePadding * 2,
              ),
              child: IntrinsicHeight(
                child: Column(
                  mainAxisAlignment: MainAxisAlignment.center,
                  crossAxisAlignment: CrossAxisAlignment.center,
                  children: [child],
                ),
              ),
            ),
          );
        },
      ),
    );
  }
}
