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

class CustomerAvatar extends StatelessWidget {
  const CustomerAvatar(this.conversation, {super.key, required this.radius});

  final InboxConversation conversation;
  final double radius;

  @override
  Widget build(BuildContext context) {
    final c = conversation;
    final theme = Theme.of(context);
    final hash = GeneratedAvatar.hashFor(c);
    final colors = GeneratedAvatar.palettes[hash % 8];
    final angle = ((hash >> 5) % 8) * 0.7853981633974483;
    final name = c.customerName.trim();
    final initials = name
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
            pattern: GeneratedAvatar.patternFor(c),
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
    final url = c.avatarUrl;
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
                    errorBuilder: (context, error, stack) => generated(),
                    loadingBuilder: (context, child, progress) =>
                        progress == null ? child : generated(),
                  ),
                )
              : generated(),
        ),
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
