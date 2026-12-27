/// Inbox customer avatar (Boss, 2026-12-27).
///
/// Real provider/Live Chat photo first; otherwise a deterministic,
/// varied, self-hosted generated avatar — never a letter disc and
/// never an external avatar service. The illustration is drawn
/// locally with [CustomPaint]; the same seed produces the same
/// kind/palette/shapes in Flutter, tenant admin and console (shared
/// FNV-1a + mulberry32 spec, golden-tested on each surface).
/// Human-like illustrated bust, deliberately not a human photo.
library;

import 'dart:convert';

import 'package:material_ui/material_ui.dart';

class CustomerAvatarTraits {
  const CustomerAvatarTraits({
    required this.style,
    required this.background,
    required this.skin,
    required this.hair,
    required this.shirt,
    required this.accessory,
  });

  /// 0 short, 1 bun, 2 curly, 3 long, 4 cap, 5 beard, 6 hijab, 7 spiky.
  final int style;
  final int background;
  final int skin;
  final int hair;
  final int shirt;

  /// 0 none, 1 glasses, 2 earrings+necklace, 3 star pin.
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

const List<List<Color>> customerAvatarBackgrounds = <List<Color>>[
  <Color>[Color(0xFFBFE3FF), Color(0xFF5B8CFF)],
  <Color>[Color(0xFFFFE3B3), Color(0xFFF2A65A)],
  <Color>[Color(0xFFC9F2DF), Color(0xFF2FBF9B)],
  <Color>[Color(0xFFFFD6E7), Color(0xFFF2789F)],
  <Color>[Color(0xFFE4DEFF), Color(0xFF8B7CF6)],
  <Color>[Color(0xFFCFF6FA), Color(0xFF4FC3D9)],
  <Color>[Color(0xFFFFE8D6), Color(0xFFE07B39)],
  <Color>[Color(0xFFD9F99D), Color(0xFF65A30D)],
];

const List<Color> customerAvatarSkins = <Color>[
  Color(0xFFFFDFC4),
  Color(0xFFF1C27D),
  Color(0xFFE0AC69),
  Color(0xFFC68642),
  Color(0xFF8D5524),
  Color(0xFF5C3836),
];

const List<Color> customerAvatarHairs = <Color>[
  Color(0xFF2B2118),
  Color(0xFF4A2F23),
  Color(0xFF7A4A21),
  Color(0xFFB07D4F),
  Color(0xFF3B3B98),
  Color(0xFF7C3AED),
];

const List<Color> customerAvatarShirts = <Color>[
  Color(0xFF2563EB),
  Color(0xFF059669),
  Color(0xFFD97706),
  Color(0xFFDB2777),
  Color(0xFF7C3AED),
  Color(0xFF0891B2),
  Color(0xFFDC2626),
  Color(0xFF4D7C0F),
];

/// Shared deterministic trait derivation (Flutter + web + console).
CustomerAvatarTraits customerAvatarTraits(String seed) {
  const mask = 0xffffffff;
  var hash = 2166136261;
  for (final byte in utf8.encode(seed.isEmpty ? 'customer' : seed)) {
    hash ^= byte;
    hash = (hash * 16777619) & mask;
  }
  var state = hash;
  double next() {
    state = (state + 0x6d2b79f5) & mask;
    var t = state;
    t = ((t ^ (t >> 15)) * (t | 1)) & mask;
    t ^= (t + (((t ^ (t >> 7)) * (t | 61)) & mask)) & mask;
    t &= mask;
    return (t ^ (t >> 14)) / 4294967296;
  }

  int pick(int count) => (next() * count).floor();
  return CustomerAvatarTraits(
    style: pick(8),
    background: pick(customerAvatarBackgrounds.length),
    skin: pick(customerAvatarSkins.length),
    hair: pick(customerAvatarHairs.length),
    shirt: pick(customerAvatarShirts.length),
    accessory: pick(4),
  );
}

class GeneratedCustomerAvatar extends StatelessWidget {
  const GeneratedCustomerAvatar({
    super.key,
    required this.seed,
    required this.radius,
  });

  final String seed;
  final double radius;

  @override
  Widget build(BuildContext context) {
    final diameter = radius * 2;
    return ExcludeSemantics(
      child: CustomPaint(
        size: Size.square(diameter),
        painter: _GeneratedCustomerAvatarPainter(customerAvatarTraits(seed)),
      ),
    );
  }
}

class CustomerAvatar extends StatelessWidget {
  const CustomerAvatar({
    super.key,
    required this.name,
    required this.radius,
    this.profilePictureUrl,
    this.avatarSeed,
  });

  final String name;
  final double radius;
  final String? profilePictureUrl;
  final String? avatarSeed;

  @override
  Widget build(BuildContext context) {
    final diameter = radius * 2;
    final seed = (avatarSeed == null || avatarSeed!.isEmpty)
        ? (name.isEmpty ? 'customer' : name)
        : avatarSeed!;
    final generated = GeneratedCustomerAvatar(seed: seed, radius: radius);
    final url = profilePictureUrl;
    return ExcludeSemantics(
      child: SizedBox.square(
        dimension: diameter,
        child: ClipOval(
          child: url == null || url.isEmpty
              ? generated
              : Image.network(
                  url,
                  width: diameter,
                  height: diameter,
                  fit: BoxFit.cover,
                  cacheWidth: (diameter * 2).round(),
                  errorBuilder: (context, error, stackTrace) => generated,
                  loadingBuilder: (context, child, progress) =>
                      progress == null ? child : generated,
                ),
        ),
      ),
    );
  }
}

class _GeneratedCustomerAvatarPainter extends CustomPainter {
  const _GeneratedCustomerAvatarPainter(this.traits);

  final CustomerAvatarTraits traits;

  Paint _fill(Color color) => Paint()
    ..color = color
    ..style = PaintingStyle.fill
    ..isAntiAlias = true;

  Paint _stroke(Color color, double width) => Paint()
    ..color = color
    ..style = PaintingStyle.stroke
    ..strokeWidth = width
    ..strokeCap = StrokeCap.round
    ..isAntiAlias = true;

  @override
  void paint(Canvas canvas, Size size) {
    canvas.save();
    canvas.scale(size.width / 96, size.height / 96);
    final background = customerAvatarBackgrounds[traits.background];
    final skin = customerAvatarSkins[traits.skin];
    final hair = customerAvatarHairs[traits.hair];
    final shirt = customerAvatarShirts[traits.shirt];

    final bgPaint = Paint()
      ..shader = LinearGradient(
        begin: Alignment.topLeft,
        end: Alignment.bottomRight,
        colors: background,
      ).createShader(const Rect.fromLTWH(0, 0, 96, 96));
    canvas.drawRect(const Rect.fromLTWH(0, 0, 96, 96), bgPaint);
    canvas.drawCircle(
      const Offset(16, 18),
      10,
      _fill(Colors.white.withValues(alpha: 0.22)),
    );
    canvas.drawCircle(
      const Offset(82, 28),
      14,
      _fill(Colors.white.withValues(alpha: 0.16)),
    );
    canvas.drawCircle(
      const Offset(78, 78),
      8,
      _fill(Colors.white.withValues(alpha: 0.18)),
    );

    _hairBehind(canvas, hair, shirt);

    // Shoulders / shirt + collar.
    final shoulders = Path()
      ..moveTo(12, 96)
      ..cubicTo(16, 77, 31, 68, 48, 68)
      ..cubicTo(65, 68, 80, 77, 84, 96)
      ..close();
    canvas.drawPath(shoulders, _fill(shirt));
    final collar = Path()
      ..moveTo(39, 69)
      ..lineTo(48, 80)
      ..lineTo(57, 69)
      ..cubicTo(53, 67, 43, 67, 39, 69)
      ..close();
    canvas.drawPath(collar, _fill(Colors.white.withValues(alpha: 0.9)));

    // Neck, ears, face.
    canvas.drawRRect(
      RRect.fromRectAndRadius(
        const Rect.fromLTWH(42, 56, 12, 15),
        const Radius.circular(5),
      ),
      _fill(skin),
    );
    canvas.drawCircle(const Offset(30, 44), 5, _fill(skin));
    canvas.drawCircle(const Offset(66, 44), 5, _fill(skin));
    canvas.drawOval(
      Rect.fromCenter(center: const Offset(48, 43), width: 36, height: 42),
      _fill(skin),
    );

    _hairFront(canvas, hair, shirt);

    // Face.
    canvas.drawPath(
      Path()
        ..moveTo(36, 40)
        ..quadraticBezierTo(40, 37, 44, 40),
      _stroke(hair, 2.4),
    );
    canvas.drawPath(
      Path()
        ..moveTo(52, 40)
        ..quadraticBezierTo(56, 37, 60, 40),
      _stroke(hair, 2.4),
    );
    canvas.drawCircle(const Offset(40, 45), 2.2, _fill(const Color(0xFF241A12)));
    canvas.drawCircle(const Offset(56, 45), 2.2, _fill(const Color(0xFF241A12)));
    canvas.drawPath(
      Path()
        ..moveTo(48, 46)
        ..lineTo(46.5, 52)
        ..quadraticBezierTo(48, 53.5, 50, 52.5),
      _stroke(Colors.black.withValues(alpha: 0.2), 1.8),
    );
    canvas.drawPath(
      Path()
        ..moveTo(41, 57)
        ..quadraticBezierTo(48, 63, 55, 57),
      _stroke(const Color(0xFF7C2D12), 2.6),
    );
    canvas.drawCircle(
      const Offset(35, 53),
      3.4,
      _fill(const Color(0xFFFB7185).withValues(alpha: 0.45)),
    );
    canvas.drawCircle(
      const Offset(61, 53),
      3.4,
      _fill(const Color(0xFFFB7185).withValues(alpha: 0.45)),
    );

    switch (traits.accessory) {
      case 1:
        final glasses = _stroke(const Color(0xFF1F2937), 2.4);
        canvas.drawCircle(const Offset(40, 45), 7, glasses);
        canvas.drawCircle(const Offset(56, 45), 7, glasses);
        canvas.drawLine(const Offset(47, 45), const Offset(49, 45), glasses);
      case 2:
        canvas.drawCircle(const Offset(30, 51), 2.6, _fill(const Color(0xFFFACC15)));
        canvas.drawCircle(const Offset(66, 51), 2.6, _fill(const Color(0xFFFACC15)));
        canvas.drawPath(
          Path()
            ..moveTo(39, 70)
            ..quadraticBezierTo(48, 79, 57, 70),
          _stroke(const Color(0xFFFACC15), 2.4),
        );
      case 3:
        final star = Path()
          ..moveTo(63, 76)
          ..lineTo(65.2, 81)
          ..lineTo(70.5, 81.3)
          ..lineTo(66.4, 84.6)
          ..lineTo(67.7, 89.7)
          ..lineTo(63, 86.8)
          ..lineTo(58.3, 89.7)
          ..lineTo(59.6, 84.6)
          ..lineTo(55.5, 81.3)
          ..lineTo(60.8, 81)
          ..close();
        canvas.drawPath(star, _fill(const Color(0xFFFDE68A)));
        canvas.drawPath(star, _stroke(const Color(0xFFD97706), 1));
    }
    canvas.restore();
  }

  void _hairBehind(Canvas canvas, Color hair, Color shirt) {
    if (traits.style == 3) {
      final path = Path()
        ..moveTo(28, 78)
        ..lineTo(28, 42)
        ..cubicTo(28, 24, 36, 14, 48, 14)
        ..cubicTo(60, 14, 68, 24, 68, 42)
        ..lineTo(68, 78)
        ..cubicTo(61, 72, 58, 64, 58, 52)
        ..lineTo(38, 52)
        ..cubicTo(38, 64, 35, 72, 28, 78)
        ..close();
      canvas.drawPath(path, _fill(hair));
    } else if (traits.style == 6) {
      final scarf = Path()
        ..moveTo(48, 8)
        ..cubicTo(32, 8, 24, 22, 24, 40)
        ..cubicTo(24, 58, 30, 74, 38, 84)
        ..lineTo(58, 84)
        ..cubicTo(66, 74, 72, 58, 72, 40)
        ..cubicTo(72, 22, 64, 8, 48, 8)
        ..close();
      canvas.drawPath(scarf, _fill(hair));
      final drape = Path()
        ..moveTo(30, 82)
        ..cubicTo(38, 74, 58, 74, 66, 82)
        ..lineTo(70, 96)
        ..lineTo(26, 96)
        ..close();
      canvas.drawPath(drape, _fill(hair.withValues(alpha: 0.88)));
      canvas.drawCircle(const Offset(48, 16), 3, _fill(shirt));
    }
  }

  void _hairFront(Canvas canvas, Color hair, Color shirt) {
    switch (traits.style) {
      case 0:
        canvas.drawPath(
          Path()
            ..moveTo(30, 40)
            ..cubicTo(29, 24, 37, 16, 48, 16)
            ..cubicTo(59, 16, 67, 24, 66, 40)
            ..cubicTo(60, 30, 55, 28, 48, 28)
            ..cubicTo(41, 28, 36, 30, 30, 40)
            ..close(),
          _fill(hair),
        );
      case 1:
        canvas.drawCircle(const Offset(48, 13), 9, _fill(hair));
        canvas.drawPath(
          Path()
            ..moveTo(30, 40)
            ..cubicTo(30, 25, 38, 17, 48, 17)
            ..cubicTo(58, 17, 66, 25, 66, 40)
            ..cubicTo(60, 31, 55, 29, 48, 29)
            ..cubicTo(41, 29, 36, 31, 30, 40)
            ..close(),
          _fill(hair),
        );
      case 2:
        for (final (center, radius) in <(Offset, double)>[
          (const Offset(33, 30), 9),
          (const Offset(42, 21), 10),
          (const Offset(54, 21), 10),
          (const Offset(63, 30), 9),
          (const Offset(48, 27), 10),
        ]) {
          canvas.drawCircle(center, radius, _fill(hair));
        }
      case 3:
        canvas.drawPath(
          Path()
            ..moveTo(31, 38)
            ..cubicTo(32, 24, 39, 17, 48, 17)
            ..cubicTo(57, 17, 64, 24, 65, 38)
            ..cubicTo(59, 29, 54, 27, 48, 27)
            ..cubicTo(42, 27, 37, 29, 31, 38)
            ..close(),
          _fill(hair),
        );
      case 4:
        canvas.drawPath(
          Path()
            ..moveTo(29, 36)
            ..cubicTo(31, 22, 39, 15, 48, 15)
            ..cubicTo(57, 15, 65, 22, 67, 36)
            ..close(),
          _fill(shirt),
        );
        canvas.drawPath(
          Path()
            ..moveTo(24, 38)
            ..cubicTo(36, 33, 60, 33, 72, 38)
            ..cubicTo(68, 43, 58, 45, 48, 45)
            ..cubicTo(38, 45, 28, 43, 24, 38)
            ..close(),
          _fill(hair),
        );
        canvas.drawCircle(const Offset(48, 15), 3.5, _fill(hair));
      case 5:
        canvas.drawPath(
          Path()
            ..moveTo(31, 46)
            ..cubicTo(31, 62, 38, 72, 48, 72)
            ..cubicTo(58, 72, 65, 62, 65, 46)
            ..cubicTo(62, 58, 56, 63, 48, 63)
            ..cubicTo(40, 63, 34, 58, 31, 46)
            ..close(),
          _fill(hair),
        );
      case 6:
        canvas.drawPath(
          Path()
            ..moveTo(33, 42)
            ..cubicTo(34, 27, 40, 20, 48, 20)
            ..cubicTo(56, 20, 62, 27, 63, 42),
          _stroke(shirt, 3),
        );
      case 7:
        final spikes = Path()
          ..moveTo(30, 40)
          ..lineTo(34, 20)
          ..lineTo(41, 31)
          ..lineTo(46, 12)
          ..lineTo(52, 29)
          ..lineTo(58, 14)
          ..lineTo(62, 30)
          ..lineTo(67, 22)
          ..lineTo(66, 40)
          ..lineTo(58, 31)
          ..lineTo(48, 29)
          ..lineTo(38, 31)
          ..close();
        canvas.drawPath(spikes, _fill(hair));
    }
  }

  @override
  bool shouldRepaint(_GeneratedCustomerAvatarPainter oldDelegate) =>
      traits != oldDelegate.traits;
}
