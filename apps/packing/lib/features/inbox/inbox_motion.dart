/// Telegram-grade motion kit for EcoMate Inbox (Lane C,
/// Boss 2026-12-28: smoothness/animation with numbers).
///
/// Budgets (flutter_modern_ui skill): every UI animation <300 ms,
/// enter ease-out, press feedback scale 0.97 / 160 ms, interruptible
/// always, frame <=16 ms @60 Hz (<=8 ms @120 Hz) — so motion here
/// is transform/opacity only (compositor work, no layout), state
/// lives at the leaf, and nothing animates inside list item
/// builders on scroll (enter runs once per newly appended bubble).
/// Reduced motion (`MediaQuery.disableAnimations`) collapses every
/// duration to zero — content appears, never moves.
///
/// Composer note: [ComposerMorph] is the mic<->send morph widget;
/// Lane B owns the composer file and wires it in (Lane C must not
/// edit composer/filter/mic surfaces).
library;

import 'package:material_ui/material_ui.dart';

/// Motion tokens — one place, so every surface moves alike.
abstract final class InboxMotion {
  /// New message bubble enter: fade + 12 dp rise + 0.96 scale.
  static const Duration messageEnter = Duration(milliseconds: 220);

  /// Press feedback down/up.
  static const Duration press = Duration(milliseconds: 160);
  static const double pressScale = 0.97;

  /// Bottom sheet slide (gallery/customer): 280 ms ease-out,
  /// reverse 220 ms — sheet feels thrown, not dragged.
  static const Duration sheet = Duration(milliseconds: 280);
  static const Duration sheetReverse = Duration(milliseconds: 220);

  /// Composer mic<->send morph.
  static const Duration composerMorph = Duration(milliseconds: 180);

  /// Media viewer page fade/scale-in; PageView swipe itself is
  /// physics-driven (velocity), no fixed duration.
  static const Duration viewerEnter = Duration(milliseconds: 220);

  /// Selected/open row colour cross-fade in the chat list.
  static const Duration rowState = Duration(milliseconds: 200);

  static const Curve enter = Curves.easeOutCubic;
  static const Curve exit = Curves.easeInCubic;

  /// Messenger/Telegram scroll feel on every platform: iOS
  /// bounce + momentum even on Android (default clamping +
  /// glow reads stiff), always scrollable so pull-to-refresh
  /// and overscroll never dead-end on a short list.
  static const ScrollPhysics scrollPhysics = BouncingScrollPhysics(
    parent: AlwaysScrollableScrollPhysics(),
    decelerationRate: ScrollDecelerationRate.fast,
  );

  /// [duration] collapsed to zero under reduced motion.
  static Duration of(BuildContext context, Duration duration) =>
      MediaQuery.disableAnimationsOf(context) ? Duration.zero : duration;

  /// Sheet animation style for `showModalBottomSheet`.
  static AnimationStyle sheetStyle(BuildContext context) => AnimationStyle(
    duration: of(context, sheet),
    reverseDuration: of(context, sheetReverse),
    curve: enter,
    reverseCurve: exit,
  );
}

/// Press feedback: scale to [InboxMotion.pressScale] while held,
/// 160 ms ease-out both ways, haptic-free (callers own haptics).
/// Transform-only: no layout, safe inside scrolling lists.
class PressScale extends StatefulWidget {
  const PressScale({
    super.key,
    required this.child,
    this.onTap,
    this.scale = InboxMotion.pressScale,
  });

  final Widget child;
  final VoidCallback? onTap;
  final double scale;

  @override
  State<PressScale> createState() => _PressScaleState();
}

class _PressScaleState extends State<PressScale> {
  bool _down = false;

  @override
  Widget build(BuildContext context) {
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: widget.onTap,
      onTapDown: widget.onTap == null
          ? null
          : (_) => setState(() => _down = true),
      onTapUp: widget.onTap == null
          ? null
          : (_) => setState(() => _down = false),
      onTapCancel: widget.onTap == null
          ? null
          : () => setState(() => _down = false),
      child: AnimatedScale(
        scale: _down ? widget.scale : 1,
        duration: InboxMotion.of(context, InboxMotion.press),
        curve: InboxMotion.enter,
        child: widget.child,
      ),
    );
  }
}

/// One-shot enter for a newly appended message bubble: fade +
/// rise 12 dp + scale 0.96 -> 1 over 220 ms easeOutCubic,
/// anchored to the sender side. [animate] false (history, load-
/// older, reduced motion) renders the child untouched — scrolling
/// a 5,000-message thread never replays animation.
class MessageEnter extends StatelessWidget {
  const MessageEnter({
    super.key,
    required this.child,
    required this.animate,
    required this.fromCustomer,
  });

  final Widget child;
  final bool animate;
  final bool fromCustomer;

  @override
  Widget build(BuildContext context) {
    if (!animate || MediaQuery.disableAnimationsOf(context)) return child;
    return TweenAnimationBuilder<double>(
      tween: Tween<double>(begin: 0, end: 1),
      duration: InboxMotion.messageEnter,
      curve: InboxMotion.enter,
      builder: (context, t, child) => Opacity(
        opacity: t,
        child: Transform.translate(
          offset: Offset(0, 12 * (1 - t)),
          child: Transform.scale(
            scale: 0.96 + 0.04 * t,
            alignment: fromCustomer
                ? Alignment.bottomLeft
                : Alignment.bottomRight,
            child: child,
          ),
        ),
      ),
      child: child,
    );
  }
}

/// Composer mic<->send morph (Telegram: the 40 dp circle swaps
/// icon with a quarter-turn + scale pop, 180 ms). Lane B wires
/// this into the composer; [showSend] flips on first keystroke.
class ComposerMorph extends StatelessWidget {
  const ComposerMorph({
    super.key,
    required this.showSend,
    required this.mic,
    required this.send,
  });

  final bool showSend;
  final Widget mic;
  final Widget send;

  @override
  Widget build(BuildContext context) {
    return AnimatedSwitcher(
      duration: InboxMotion.of(context, InboxMotion.composerMorph),
      switchInCurve: InboxMotion.enter,
      switchOutCurve: InboxMotion.exit,
      transitionBuilder: (child, animation) => FadeTransition(
        opacity: animation,
        child: ScaleTransition(
          scale: Tween<double>(begin: 0.6, end: 1).animate(animation),
          child: RotationTransition(
            turns: Tween<double>(begin: -0.25, end: 0).animate(animation),
            child: child,
          ),
        ),
      ),
      child: KeyedSubtree(
        key: ValueKey<bool>(showSend),
        child: showSend ? send : mic,
      ),
    );
  }
}
