/// Real platform brand glyphs (Boss 2026-12-27): Messenger
/// bolt-bubble, Instagram glyph, WhatsApp phone-in-bubble, TikTok
/// note, Website globe — Font Awesome Brands, never generic
/// Material substitutes (chat bubble/camera/phone/music note do
/// not read as the platforms). One widget so filter pills, avatar
/// badge, filter sheet and thread source all match, sized alike.
library;

import 'package:font_awesome_flutter/font_awesome_flutter.dart';
import 'package:material_ui/material_ui.dart';

import 'inbox_models.dart';

abstract final class PlatformBrand {
  static FaIconData icon(InboxChannel channel) => switch (channel) {
    InboxChannel.messenger => FontAwesomeIcons.facebookMessenger,
    InboxChannel.instagram => FontAwesomeIcons.instagram,
    InboxChannel.whatsapp => FontAwesomeIcons.whatsapp,
    InboxChannel.tiktok => FontAwesomeIcons.tiktok,
    InboxChannel.website => FontAwesomeIcons.globe,
  };

  /// Brand colour (monochrome glyph, brand-tinted).
  static Color color(InboxChannel channel) => switch (channel) {
    InboxChannel.messenger => const Color(0xFF0084FF),
    InboxChannel.instagram => const Color(0xFFE1306C),
    InboxChannel.whatsapp => const Color(0xFF25D366),
    InboxChannel.tiktok => const Color(0xFF161823),
    InboxChannel.website => const Color(0xFF0E7490),
  };

  /// Server channel string (account options) -> channel, or null
  /// when the backend sent something unrecognised (icon hidden,
  /// never a wrong-brand guess).
  static InboxChannel? fromWire(String? value) =>
      switch ((value ?? '').toUpperCase()) {
        'MESSENGER' || 'FACEBOOK' => InboxChannel.messenger,
        'INSTAGRAM' => InboxChannel.instagram,
        'WHATSAPP' => InboxChannel.whatsapp,
        'TIKTOK' => InboxChannel.tiktok,
        'WEBSITE' => InboxChannel.website,
        _ => null,
      };
}

class PlatformIcon extends StatelessWidget {
  const PlatformIcon(
    this.channel, {
    super.key,
    this.size = 14,
    this.color,
    this.onDark = false,
  });

  final InboxChannel channel;
  final double size;

  /// Explicit colour wins; otherwise brand colour (white on a
  /// brand-coloured badge when [onDark]).
  final Color? color;
  final bool onDark;

  @override
  Widget build(BuildContext context) {
    final dark = Theme.of(context).brightness == Brightness.dark;
    var tint = color ?? (onDark ? Colors.white : PlatformBrand.color(channel));
    // TikTok near-black vanishes on dark surfaces.
    if (color == null && !onDark && dark && channel == InboxChannel.tiktok) {
      tint = Colors.white;
    }
    return FaIcon(PlatformBrand.icon(channel), size: size, color: tint);
  }
}
