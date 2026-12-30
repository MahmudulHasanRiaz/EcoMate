import 'dart:convert';

import 'package:crypto/crypto.dart';
import 'package:material_ui/material_ui.dart';

/// Staff avatar, web parity (`apps/admin` PersonAvatar): manually
/// uploaded / office-set photo first, Gravatar by email (`d=404`)
/// second, initials last. Every staff surface (header user widget,
/// assignee indicator, assign picker, profile) uses this one widget
/// so the Gravatar step can never be forgotten again (Boss
/// 2026-12-28: header showed a bare "Z" letter).

/// Gravatar photo URL for an email, or null when there is no email.
/// Same rule as web `lib/gravatar.ts`: MD5 of trimmed lower-cased
/// email, `d=404` so a missing photo falls through to initials.
String? gravatarUrl(String? email, {int size = 144}) {
  final clean = (email ?? '').trim().toLowerCase();
  if (clean.isEmpty || !clean.contains('@')) return null;
  final hash = md5.convert(utf8.encode(clean)).toString();
  return 'https://www.gravatar.com/avatar/$hash?s=$size&d=404';
}

/// Resolve a possibly-relative media URL (`/api/files?key=...`, the
/// shape the Rust chat-upload/media layer returns) against the
/// tenant [origin]. Absolute and protocol-relative URLs pass
/// through; null/empty stays null. Root cause of round-4 dead
/// images/voice: the app handed the raw relative URL to
/// Image.network / the audio player, which cannot load it.
String? resolveMediaUrl(String? url, String? origin) {
  final clean = (url ?? '').trim();
  if (clean.isEmpty) return null;
  if (clean.startsWith('http://') || clean.startsWith('https://')) {
    return clean;
  }
  if (clean.startsWith('//')) return 'https:$clean';
  final base = (origin ?? '').trim().replaceAll(RegExp(r'/+$'), '');
  if (base.isEmpty) return clean;
  return clean.startsWith('/') ? '$base$clean' : '$base/$clean';
}

/// Initials like web: first + last name letters, else email local
/// part first letter, else '?'.
String staffInitials(String? name, String? email) {
  final parts = (name ?? '')
      .trim()
      .split(RegExp(r'\s+'))
      .where((p) => p.isNotEmpty)
      .toList(growable: false);
  if (parts.isNotEmpty) {
    final first = parts.first[0];
    final last = parts.length > 1 ? parts.last[0] : '';
    return (first + last).toUpperCase();
  }
  final local = (email ?? '').trim();
  return local.isEmpty ? '?' : local[0].toUpperCase();
}

class StaffAvatar extends StatefulWidget {
  const StaffAvatar({
    super.key,
    this.name,
    this.email,
    this.imageUrl,
    this.origin,
    this.radius = 17,
    this.backgroundColor,
    this.foregroundColor,
  });

  final String? name;
  final String? email;

  /// Manual / office-set photo (may be relative — resolved with
  /// [origin]).
  final String? imageUrl;
  final String? origin;
  final double radius;
  final Color? backgroundColor;
  final Color? foregroundColor;

  @override
  State<StaffAvatar> createState() => _StaffAvatarState();
}

class _StaffAvatarState extends State<StaffAvatar> {
  int _index = 0;

  List<String> get _sources {
    final list = <String>[];
    final manual = resolveMediaUrl(widget.imageUrl, widget.origin);
    if (manual != null) list.add(manual);
    final gravatar = gravatarUrl(widget.email);
    if (gravatar != null && gravatar != manual) list.add(gravatar);
    return list;
  }

  @override
  void didUpdateWidget(StaffAvatar oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.imageUrl != widget.imageUrl ||
        oldWidget.email != widget.email) {
      _index = 0;
    }
  }

  Widget _fallback(Color fg) {
    final initials = staffInitials(widget.name, widget.email);
    // Never a bare '?': an unknown staff member gets a clean
    // generic person icon (Boss-visible in the assignee slot).
    if (initials == '?') {
      return Icon(Icons.person, size: widget.radius * 1.15, color: fg);
    }
    return Text(
      initials,
      style: TextStyle(
        fontSize: widget.radius * 0.72,
        fontWeight: FontWeight.w700,
        color: fg,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final sources = _sources;
    final src = _index < sources.length ? sources[_index] : null;
    final bg = widget.backgroundColor ?? theme.colorScheme.primaryContainer;
    final fg = widget.foregroundColor ?? theme.colorScheme.onPrimaryContainer;
    if (src == null) {
      return CircleAvatar(
        radius: widget.radius,
        backgroundColor: bg,
        child: _fallback(fg),
      );
    }
    return CircleAvatar(
      radius: widget.radius,
      backgroundColor: bg,
      child: ClipOval(
        child: Image.network(
          src,
          width: widget.radius * 2,
          height: widget.radius * 2,
          fit: BoxFit.cover,
          cacheWidth: (widget.radius * 4).round().clamp(48, 288),
          gaplessPlayback: true,
          // A failed source (404 Gravatar, dead manual URL) advances
          // the chain instead of leaving a broken disc.
          errorBuilder: (context, error, stackTrace) {
            WidgetsBinding.instance.addPostFrameCallback((_) {
              if (mounted) setState(() => _index++);
            });
            return Center(child: _fallback(fg));
          },
        ),
      ),
    );
  }
}
