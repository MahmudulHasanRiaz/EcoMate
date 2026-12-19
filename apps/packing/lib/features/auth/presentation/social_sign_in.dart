import 'package:flutter_svg/flutter_svg.dart';
import 'package:material_ui/material_ui.dart';

import '../../../core/api/social_providers_api.dart';
import '../../../core/l10n/app_strings.dart';
import '../../../core/theme/design_tokens.dart';
import '../../../shared/widgets/brand_mark.dart';

/// Social sign-in row (app login), tenant style:
///
/// - 1 configured provider → one full-width button,
///   "Continue with Google".
/// - 2–3 configured providers → compact buttons side by side, icon +
///   provider name.
/// - 0 providers → nothing at all (the caller hides the whole section,
///   divider included — an unconfigured provider must never flash).
///
/// Only configured providers are ever passed in; the UI itself is
/// always built. The busy provider shows the animated EcoMate mark
/// while the system browser is open.
class SocialSignInRow extends StatelessWidget {
  const SocialSignInRow({
    super.key,
    required this.providers,
    required this.onSignIn,
    this.busyProvider,
  });

  final List<SocialProviderId> providers;

  /// Called with the tapped provider. The caller runs the browser flow
  /// and shows errors; a cancel is silent.
  final ValueChanged<SocialProviderId> onSignIn;

  /// The provider whose browser flow is in progress, if any.
  final SocialProviderId? busyProvider;

  @override
  Widget build(BuildContext context) {
    if (providers.isEmpty) return const SizedBox.shrink();
    final single = providers.length == 1;
    final buttons = providers
        .map(
          (provider) => _SocialButton(
            provider: provider,
            label: single
                ? context.strings.continueWith(provider.label)
                : provider.label,
            busy: busyProvider == provider,
            enabled: busyProvider == null,
            onPressed: () => onSignIn(provider),
          ),
        )
        .toList(growable: false);
    if (single) {
      return buttons.single;
    }
    return Row(
      children: [
        for (var i = 0; i < buttons.length; i++) ...[
          if (i > 0) const SizedBox(width: 8),
          Expanded(child: buttons[i]),
        ],
      ],
    );
  }
}

class _SocialButton extends StatelessWidget {
  const _SocialButton({
    required this.provider,
    required this.label,
    required this.busy,
    required this.enabled,
    required this.onPressed,
  });

  final SocialProviderId provider;
  final String label;
  final bool busy;
  final bool enabled;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final isDark = theme.brightness == Brightness.dark;
    return SizedBox(
      height: DesignTokens.buttonHeight,
      child: OutlinedButton(
        onPressed: enabled ? onPressed : null,
        style: OutlinedButton.styleFrom(
          foregroundColor: theme.colorScheme.onSurface,
          side: BorderSide(color: theme.dividerColor),
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(DesignTokens.radius),
          ),
          textStyle: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            if (busy)
              const EcoMateLoader(size: EcoMateLoader.small)
            else
              SvgPicture.asset(
                provider.asset(isDark: isDark),
                width: 18,
                height: 18,
                semanticsLabel: provider.label,
              ),
            const SizedBox(width: 8),
            Flexible(
              child: Text(label, overflow: TextOverflow.ellipsis),
            ),
          ],
        ),
      ),
    );
  }
}
