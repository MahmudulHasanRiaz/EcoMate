/// Customer avatar (Boss 2026-12-27): real profile picture first
/// (Messenger/Instagram profile_pic, TikTok avatar, Live Chat
/// photo/Gravatar — backend stores + refetches on expiry);
/// otherwise a beautiful GENERATED avatar — human-feeling,
/// never a fake human photo, never the same across customers.
///
/// Deterministic algorithm (web MUST match exactly):
/// - seedKey = phone (digits only) if present, else
///   `channel:name-lowercase-trimmed`, else conversation id.
/// - hash = FNV-1a 32-bit over UTF-8 bytes of seedKey
///   (offset 2166136261, prime 16777619, xor then multiply,
///   unsigned 32-bit wrap).
/// - palette = palettes[hash % 8] (two-stop gradient below).
/// - pattern = (hash >> 3) % 4: 0 rings, 1 dots, 2 diagonal
///   bands, 3 arcs — drawn white at low alpha over gradient.
/// - gradient angle = ((hash >> 5) % 8) * 45 degrees.
/// - initials = first letters of first two name words, else a
///   person glyph. Same customer = same avatar everywhere;
///   generated locally, no external avatar service.
library;

import 'dart:convert';

import 'package:material_ui/material_ui.dart';

import 'inbox_models.dart';
import 'platform_icon.dart';
import 'staff_avatar.dart' show resolveMediaUrl;

abstract final class GeneratedAvatar {
  static const List<List<Color>> palettes = <List<Color>>[
    <Color>[Color(0xFF5B8CFF), Color(0xFF3B6FE0)],
    <Color>[Color(0xFF8B7CF6), Color(0xFF6D5BD0)],
    <Color>[Color(0xFF2FBF9B), Color(0xFF1E9E7E)],
    <Color>[Color(0xFFF2A65A), Color(0xFFE07B39)],
    <Color>[Color(0xFFF2789F), Color(0xFFDE4D7E)],
    <Color>[Color(0xFF4FC3D9), Color(0xFF2E9BB5)],
    <Color>[Color(0xFF7ED957), Color(0xFF38B24D)],
    <Color>[Color(0xFFFFC24B), Color(0xFFF59E0B)],
  ];

  static String seedKey(InboxConversation c) {
    final digits = c.phone.replaceAll(RegExp(r'\D'), '');
    if (digits.isNotEmpty) return digits;
    final name = c.customerName.trim().toLowerCase();
    if (name.isNotEmpty) return '${c.channel.name}:$name';
    return c.id;
  }

  /// FNV-1a 32-bit (web: same constants, Math.imul, >>> 0).
  static int fnv1a(String value) {
    var hash = 2166136261;
    for (final byte in utf8.encode(value)) {
      hash ^= byte;
      hash = (hash * 16777619) & 0xFFFFFFFF;
    }
    return hash;
  }

  static int hashFor(InboxConversation c) => fnv1a(seedKey(c));
  static List<Color> paletteFor(InboxConversation c) =>
      palettes[hashFor(c) % palettes.length];
  static int patternFor(InboxConversation c) => (hashFor(c) >> 3) % 4;
}

/// Shared generated-avatar traits (Flutter = web = console).
/// Algorithm: FNV-1a 32-bit over UTF-8 seed, then mulberry32;
/// draws in order style%8, background%8, skin%6, hair%6,
/// shirt%8, accessory%4. Golden vectors in
/// test/unit/inbox/customer_avatar_test.dart.
class CustomerAvatarTraits {
  const CustomerAvatarTraits({
    required this.style,
    required this.background,
    required this.skin,
    required this.hair,
    required this.shirt,
    required this.accessory,
  });

  final int style;
  final int background;
  final int skin;
  final int hair;
  final int shirt;
  final int accessory;

  @override
  bool operator ==(Object other) =>
      other is CustomerAvatarTraits &&
      style == other.style &&
      background == other.background &&
      skin == other.skin &&
      hair == other.hair &&
      shirt == other.shirt &&
      accessory == other.accessory;

  @override
  int get hashCode =>
      Object.hash(style, background, skin, hair, shirt, accessory);
}

CustomerAvatarTraits customerAvatarTraits(String seed) {
  var state = GeneratedAvatar.fnv1a(seed);
  double next() {
    state = (state + 0x6D2B79F5) & 0xFFFFFFFF;
    var t = state;
    t = ((t ^ (t >> 15)) * (t | 1)) & 0xFFFFFFFF;
    t ^= (t + (((t ^ (t >> 7)) * (t | 61)) & 0xFFFFFFFF)) & 0xFFFFFFFF;
    return ((t ^ (t >> 14)) & 0xFFFFFFFF) / 4294967296;
  }

  int pick(int range) => (next() * range).floor();
  return CustomerAvatarTraits(
    style: pick(8),
    background: pick(8),
    skin: pick(6),
    hair: pick(6),
    shirt: pick(8),
    accessory: pick(4),
  );
}

/// Human-feeling generated avatar (never a fake photo): varied
/// background/skin/hair/shirt/accessory from the deterministic
/// seed, so different customers never look like one person.
class GeneratedCustomerAvatar extends StatelessWidget {
  const GeneratedCustomerAvatar({
    super.key,
    required this.seed,
    required this.radius,
  });

  final String seed;
  final double radius;

  static const List<Color> _skins = <Color>[
    Color(0xFFFFDFC4), Color(0xFFF0C8A0), Color(0xFFD9A066),
    Color(0xFFB07B4F), Color(0xFF8D5524), Color(0xFF5C3A21),
  ];
  static const List<Color> _hairs = <Color>[
    Color(0xFF2B2118), Color(0xFF4A3220), Color(0xFF7A4A21),
    Color(0xFFB07B4F), Color(0xFF3A3A3A), Color(0xFF8E8E93),
  ];
  static const List<Color> _shirts = <Color>[
    Color(0xFF5B8CFF), Color(0xFF8B7CF6), Color(0xFF2FBF9B),
    Color(0xFFF2A65A), Color(0xFFF2789F), Color(0xFF4FC3D9),
    Color(0xFF7ED957), Color(0xFFFFC24B),
  ];

  @override
  Widget build(BuildContext context) {
    final traits = customerAvatarTraits(seed);
    return SizedBox(
      width: radius * 2,
      height: radius * 2,
      child: ClipOval(
        child: CustomPaint(
          painter: _GeneratedAvatarPainter(
            traits: traits,
            skin: _skins[traits.skin],
            hair: _hairs[traits.hair],
            shirt: _shirts[traits.shirt],
            background: GeneratedAvatar.palettes[traits.background],
          ),
        ),
      ),
    );
  }
}

class _GeneratedAvatarPainter extends CustomPainter {
  const _GeneratedAvatarPainter({
    required this.traits,
    required this.skin,
    required this.hair,
    required this.shirt,
    required this.background,
  });

  final CustomerAvatarTraits traits;
  final Color skin;
  final Color hair;
  final Color shirt;
  final List<Color> background;

  @override
  void paint(Canvas canvas, Size size) {
    final w = size.width;
    final h = size.height;
    canvas.drawRect(
      Offset.zero & size,
      Paint()
        ..shader = LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: background,
        ).createShader(Offset.zero & size),
    );
    // Shirt / shoulders.
    canvas.drawOval(
      Rect.fromLTWH(w * 0.14, h * 0.72, w * 0.72, h * 0.55),
      Paint()..color = shirt,
    );
    // Neck + face.
    canvas.drawRect(
      Rect.fromLTWH(w * 0.44, h * 0.58, w * 0.12, h * 0.18),
      Paint()..color = skin,
    );
    canvas.drawOval(
      Rect.fromLTWH(w * 0.30, h * 0.18, w * 0.40, h * 0.48),
      Paint()..color = skin,
    );
    // Hair variants by style.
    final hairPaint = Paint()..color = hair;
    switch (traits.style % 4) {
      case 0: // cap
        canvas.drawArc(
          Rect.fromLTWH(w * 0.28, h * 0.12, w * 0.44, h * 0.42),
          3.14, 3.14, true, hairPaint,
        );
      case 1: // long sides
        canvas.drawOval(
          Rect.fromLTWH(w * 0.24, h * 0.12, w * 0.52, h * 0.62),
          hairPaint,
        );
        canvas.drawOval(
          Rect.fromLTWH(w * 0.32, h * 0.22, w * 0.36, h * 0.44),
          Paint()..color = skin,
        );
      case 2: // bun
        canvas.drawCircle(Offset(w * 0.5, h * 0.14), w * 0.11, hairPaint);
        canvas.drawArc(
          Rect.fromLTWH(w * 0.28, h * 0.14, w * 0.44, h * 0.40),
          3.14, 3.14, true, hairPaint,
        );
      default: // short / bald-ish fringe
        canvas.drawArc(
          Rect.fromLTWH(w * 0.30, h * 0.16, w * 0.40, h * 0.30),
          3.14, 3.14, true, hairPaint,
        );
    }
    // Eyes + smile.
    final eye = Paint()..color = const Color(0xFF2B2118);
    canvas.drawCircle(Offset(w * 0.42, h * 0.42), w * 0.025, eye);
    canvas.drawCircle(Offset(w * 0.58, h * 0.42), w * 0.025, eye);
    canvas.drawArc(
      Rect.fromLTWH(w * 0.42, h * 0.46, w * 0.16, h * 0.12),
      0.3, 2.5, false,
      Paint()
        ..color = const Color(0xFF2B2118)
        ..style = PaintingStyle.stroke
        ..strokeWidth = w * 0.02,
    );
    // Accessory: 1 glasses, 2 earrings, 3 cap brim.
    switch (traits.accessory) {
      case 1:
        final g = Paint()
          ..color = const Color(0xFF2B2118)
          ..style = PaintingStyle.stroke
          ..strokeWidth = w * 0.018;
        canvas.drawCircle(Offset(w * 0.42, h * 0.42), w * 0.075, g);
        canvas.drawCircle(Offset(w * 0.58, h * 0.42), w * 0.075, g);
        canvas.drawLine(Offset(w * 0.495, h * 0.42), Offset(w * 0.505, h * 0.42), g);
      case 2:
        final e = Paint()..color = const Color(0xFFFFC24B);
        canvas.drawCircle(Offset(w * 0.29, h * 0.50), w * 0.03, e);
        canvas.drawCircle(Offset(w * 0.71, h * 0.50), w * 0.03, e);
      case 3:
        canvas.drawOval(
          Rect.fromLTWH(w * 0.26, h * 0.20, w * 0.48, h * 0.10),
          Paint()..color = shirt,
        );
      default:
        break;
    }
  }

  @override
  bool shouldRepaint(_GeneratedAvatarPainter old) => old.traits != traits;
}

class CustomerAvatar extends StatelessWidget {
  const CustomerAvatar({
    super.key,
    this.conversation,
    required this.radius,
    this.name,
    this.avatarSeed,
    this.profilePictureUrl,
    this.origin,
  });

  final InboxConversation? conversation;
  final double radius;
  final String? name;
  final String? avatarSeed;
  final String? profilePictureUrl;
  final String? origin;

  @override
  Widget build(BuildContext context) {
    final c = conversation;
    final theme = Theme.of(context);
    final seed = avatarSeed ??
        c?.customerAvatarSeed ??
        (c == null ? (name ?? '') : GeneratedAvatar.seedKey(c));
    if (c == null) {
      final url = profilePictureUrl;
      if (url == null || url.isEmpty) {
        return GeneratedCustomerAvatar(seed: seed, radius: radius);
      }
    }
    final hash = GeneratedAvatar.fnv1a(seed);
    final colors = GeneratedAvatar.palettes[hash % 8];
    final angle = ((hash >> 5) % 8) * 0.7853981633974483;
    final displayName = (name ?? c?.customerName ?? '').trim();
    final initials = displayName
        .split(RegExp(r'\s+'))
        .where((w) => w.isNotEmpty)
        .take(2)
        .map((w) => w[0].toUpperCase())
        .join();
    Widget generated() => Stack(
      fit: StackFit.expand,
      children: <Widget>[
        DecoratedBox(
          decoration: BoxDecoration(
            gradient: LinearGradient(
              begin: Alignment(-_cos(angle), -_sin(angle)),
              end: Alignment(_cos(angle), _sin(angle)),
              colors: colors,
            ),
            shape: BoxShape.circle,
          ),
        ),
        CustomPaint(
          painter: _PatternPainter(
            pattern: (hash >> 3) % 4,
            seed: hash,
          ),
        ),
        Center(
          child: initials.isEmpty
              ? Icon(Icons.person, size: radius * 0.95, color: Colors.white)
              : Text(
                  initials,
                  style: TextStyle(
                    fontSize: radius * 0.72,
                    fontWeight: FontWeight.w700,
                    color: Colors.white,
                  ),
                ),
        ),
      ],
    );
    final url = resolveMediaUrl(
      profilePictureUrl ?? c?.customerProfilePictureUrl ?? c?.avatarUrl,
      origin,
    );
    return Stack(
      clipBehavior: Clip.none,
      children: <Widget>[
        SizedBox(
          width: radius * 2,
          height: radius * 2,
          child: (url != null && url.isNotEmpty)
              ? ClipOval(
                  child: Image.network(
                    url,
                    width: radius * 2,
                    height: radius * 2,
                    fit: BoxFit.cover,
                    // Decode cap: never decode full-size photos
                    // for a list avatar (perf budget).
                    cacheWidth: (radius * 4).round(),
                    errorBuilder: (context, error, stack) =>
                        GeneratedCustomerAvatar(seed: seed, radius: radius),
                    loadingBuilder: (context, child, progress) =>
                        progress == null ? child : generated(),
                  ),
                )
              : GeneratedCustomerAvatar(seed: seed, radius: radius),
        ),
        if (c != null)
          Positioned(
            right: -2,
          bottom: -2,
          child: Container(
            width: 18,
            height: 18,
            decoration: BoxDecoration(
              color: PlatformBrand.color(c.channel),
              shape: BoxShape.circle,
              border: Border.all(
                color: theme.scaffoldBackgroundColor,
                width: 2,
              ),
            ),
            alignment: Alignment.center,
            child: PlatformIcon(c.channel, size: 9, onDark: true),
          ),
        ),
      ],
    );
  }

  static double _cos(double a) => <double>[
    1,
    0.7071,
    0,
    -0.7071,
    -1,
    -0.7071,
    0,
    0.7071,
  ][(a / 0.7853981633974483).round() % 8];
  static double _sin(double a) => <double>[
    0,
    0.7071,
    1,
    0.7071,
    0,
    -0.7071,
    -1,
    -0.7071,
  ][(a / 0.7853981633974483).round() % 8];
}

class _PatternPainter extends CustomPainter {
  const _PatternPainter({required this.pattern, required this.seed});

  final int pattern;
  final int seed;

  @override
  void paint(Canvas canvas, Size size) {
    final paint = Paint()
      ..color = Colors.white.withValues(alpha: 0.16)
      ..style = PaintingStyle.stroke
      ..strokeWidth = size.width * 0.045;
    final center = Offset(size.width / 2, size.height / 2);
    canvas.save();
    canvas.clipPath(
      Path()..addOval(Rect.fromLTWH(0, 0, size.width, size.height)),
    );
    switch (pattern) {
      case 0: // rings
        for (var i = 1; i <= 3; i++) {
          canvas.drawCircle(center, size.width * 0.16 * i, paint);
        }
      case 1: // dots
        paint.style = PaintingStyle.fill;
        final step = size.width / 4;
        for (var x = 0; x < 4; x++) {
          for (var y = 0; y < 4; y++) {
            if ((x + y + seed) % 2 == 0) {
              canvas.drawCircle(
                Offset(step * x + step / 2, step * y + step / 2),
                size.width * 0.035,
                paint,
              );
            }
          }
        }
      case 2: // diagonal bands
        for (var i = -2; i < 5; i++) {
          final o = size.width * 0.22 * i;
          canvas.drawLine(
            Offset(o, size.height),
            Offset(o + size.width * 0.7, 0),
            paint,
          );
        }
      default: // arcs
        for (var i = 0; i < 3; i++) {
          canvas.drawArc(
            Rect.fromCircle(
              center: Offset(size.width * 0.85, size.height * 0.15),
              radius: size.width * (0.25 + 0.22 * i),
            ),
            0.6,
            2.2,
            false,
            paint,
          );
        }
    }
    canvas.restore();
  }

  @override
  bool shouldRepaint(_PatternPainter old) =>
      old.pattern != pattern || old.seed != seed;
}
