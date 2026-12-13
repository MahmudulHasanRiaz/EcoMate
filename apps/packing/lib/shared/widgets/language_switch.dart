/// Compact English/বাংলা switch (More page + login). Language names
/// are shown in their own script on both pages — that is the one
/// deliberate exception to the never-mix-languages rule, so a user
/// stuck in the wrong language can always find their own.
library;

import 'package:material_ui/material_ui.dart';

import '../../core/l10n/app_strings.dart';
import '../../core/l10n/locale_controller.dart';

class LanguageSwitch extends StatelessWidget {
  const LanguageSwitch({super.key, this.controller});

  /// Injectable for tests; defaults to the process-wide controller.
  final LocaleController? controller;

  @override
  Widget build(BuildContext context) {
    final locale = controller ?? LocaleController.instance;
    final strings = context.strings;
    return ListenableBuilder(
      listenable: locale,
      builder: (context, _) => SegmentedButton<AppLanguage>(
        segments: [
          ButtonSegment(
            value: AppLanguage.en,
            label: Text(strings.languageEnglish),
          ),
          ButtonSegment(
            value: AppLanguage.bn,
            label: Text(strings.languageBangla),
          ),
        ],
        selected: {locale.language},
        showSelectedIcon: false,
        onSelectionChanged: (selection) =>
            locale.setLanguage(selection.first),
      ),
    );
  }
}
