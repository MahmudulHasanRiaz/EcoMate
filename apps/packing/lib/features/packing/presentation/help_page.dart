/// Help page: printer limits and retry/reprint guidance, fully in
/// the active UI language (EN or BN — never mixed, Build 11).
library;

import 'package:flutter/foundation.dart'
    show defaultTargetPlatform, kIsWeb;
import 'package:material_ui/material_ui.dart';

import '../../../core/l10n/app_strings.dart';
import '../../../shared/widgets/desktop_content.dart';
import 'packing_tokens.dart';

class HelpPage extends StatelessWidget {
  const HelpPage({super.key});

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: PackingTokens.background(context),
      appBar: AppBar(title: Text(context.strings.helpPrintingTitle)),
      body: ListView(
        padding: EdgeInsets.fromLTRB(
          PackingTokens.padding + desktopGutter(context),
          PackingTokens.padding,
          PackingTokens.padding + desktopGutter(context),
          PackingTokens.padding,
        ),
        children: _orderedSections(context.strings),
      ),
    );
  }

  /// The section for THIS platform first; the rest follow.
  List<Widget> _orderedSections(AppStrings strings) {
    final sections = <Widget>[
      _HelpSection(title: strings.helpIosTitle, body: strings.helpIosBody),
      _HelpSection(
        title: strings.helpAndroidTitle,
        body: strings.helpAndroidBody,
      ),
      _HelpSection(
        title: strings.helpConnectTitle,
        body: strings.helpConnectBody,
      ),
      _HelpSection(
        title: strings.helpReprintTitle,
        body: strings.helpReprintBody,
      ),
      _HelpSection(
        title: strings.helpDesktopTitle,
        body: strings.helpDesktopBody,
      ),
    ];
    if (kIsWeb) return sections;
    final first = switch (defaultTargetPlatform) {
      TargetPlatform.iOS => 0,
      TargetPlatform.android => 1,
      TargetPlatform.windows || TargetPlatform.macOS => 4,
      _ => -1,
    };
    if (first <= 0) return sections;
    return [sections[first], ...sections.where((s) => s != sections[first])];
  }
}

class _HelpSection extends StatelessWidget {
  const _HelpSection({required this.title, required this.body});

  final String title;
  final String body;

  @override
  Widget build(BuildContext context) {
    return Card(
      color: PackingTokens.card(context),
      margin: const EdgeInsets.only(bottom: PackingTokens.padding),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(PackingTokens.radius),
      ),
      child: Padding(
        padding: const EdgeInsets.all(PackingTokens.padding),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              title,
              style: TextStyle(
                fontWeight: FontWeight.bold,
                color: PackingTokens.text(context),
              ),
            ),
            const SizedBox(height: PackingTokens.gap),
            Text(
              body,
              style: TextStyle(color: PackingTokens.text(context)),
            ),
          ],
        ),
      ),
    );
  }
}
