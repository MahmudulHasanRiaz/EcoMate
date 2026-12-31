/// Chat media grouping — pure logic, no widgets (Lane C,
/// Boss 2026-12-28: render ALL attachments, Messenger-style).
///
/// Messenger/Telegram send an album as several consecutive
/// photo/video messages (or one message with `attachments[]`).
/// Rendering each as its own full bubble buries the thread, so
/// consecutive visual messages from one sender inside a short
/// window collapse into ONE collage entry; the swipe viewer and
/// the chat media gallery walk the same flattened media list, so
/// counts can never disagree between bubble, viewer and gallery.
///
/// Structural numbers (asserted in tests, host-only — never
/// quoted as device fps): grouping is a single O(n) pass
/// (5,000 messages -> entries in one loop, no copies of message
/// bodies); collage shows at most [maxCollageTiles] tiles with a
/// `+N` overlay; tile decode width is capped by [tileCacheWidth].
library;

import 'inbox_models.dart';

/// Max tiles drawn in one collage bubble; the rest collapse into
/// a `+N` overlay on the last tile (tap opens the viewer there).
const int maxCollageTiles = 9;

/// Consecutive visual messages this close together (same sender)
/// are one album. Messenger album parts land within seconds;
/// 120 s also covers a slow upload queue without merging photos
/// sent in separate thoughts minutes apart.
const Duration albumWindow = Duration(seconds: 120);

/// One visual attachment in thread order — the unit the collage,
/// swipe viewer and gallery all index into.
class InboxMediaItem {
  const InboxMediaItem({
    required this.messageId,
    required this.attachment,
    required this.fromCustomer,
    this.createdAt,
    this.caption,
    this.timeLabel = '',
  });

  final String messageId;
  final InboxAttachment attachment;
  final bool fromCustomer;
  final DateTime? createdAt;
  final String? caption;
  final String timeLabel;

  bool get isVideo => attachment.isVideo;
  String get url => attachment.url;
}

/// Every visual attachment in the thread, oldest-first — the
/// gallery/viewer list. Deleted and internal-note media excluded
/// (a note's photo is staff-only; it still renders in its bubble).
List<InboxMediaItem> collectChatMedia(List<InboxMessage> messages) {
  final out = <InboxMediaItem>[];
  final seenUrls = <String>{};
  for (final m in messages) {
    if (m.deleted || m.isNote) continue;
    for (final a in m.visualAttachments) {
      // Broken/placeholder tiles are a defect (Boss 2026-12-31):
      // an attachment with no resolvable URL never becomes a
      // tile, and the same photo sent twice shows once.
      if (a.url.trim().isEmpty) continue;
      if (!seenUrls.add(a.url.trim())) continue;
      out.add(
        InboxMediaItem(
          messageId: m.id,
          attachment: a,
          fromCustomer: m.fromCustomer,
          createdAt: m.createdAt,
          caption: m.caption,
          timeLabel: m.timeLabel,
        ),
      );
    }
  }
  return out;
}

/// One rendered thread row: a single message, or an album run of
/// consecutive visual messages shown as one collage bubble.
class InboxThreadEntry {
  const InboxThreadEntry(this.messages);

  /// Oldest-first; length 1 for a normal bubble.
  final List<InboxMessage> messages;

  InboxMessage get anchor => messages.last;
  bool get isAlbum => messages.length > 1;

  /// Visual attachments across the whole run, in order.
  List<InboxMediaItem> get media => <InboxMediaItem>[
    for (final m in messages)
      for (final a in m.visualAttachments)
        InboxMediaItem(
          messageId: m.id,
          attachment: a,
          fromCustomer: m.fromCustomer,
          createdAt: m.createdAt,
          caption: m.caption,
          timeLabel: m.timeLabel,
        ),
  ];

  /// First real caption in the run (Messenger puts it on one part).
  String? get caption {
    for (final m in messages) {
      final c = m.caption;
      if (c != null) return c;
    }
    return null;
  }
}

bool _isAlbumPart(InboxMessage m) =>
    !m.deleted &&
    !m.isNote &&
    m.visualAttachments.isNotEmpty &&
    // A part carrying anything else (voice/file/catalog) keeps its
    // own bubble so nothing is hidden inside a collage.
    m.effectiveAttachments.every((a) => a.isVisual) &&
    m.catalogProducts.isEmpty;

/// Group [messages] (oldest-first) into render entries. A run of
/// 2+ album parts from the same sender, each within [albumWindow]
/// of the previous part (unknown timestamps group freely — seed/
/// optimistic rows), becomes one entry. Everything else is a
/// single-message entry. Order and count of messages preserved.
List<InboxThreadEntry> groupThreadEntries(List<InboxMessage> messages) {
  final entries = <InboxThreadEntry>[];
  var i = 0;
  while (i < messages.length) {
    final first = messages[i];
    if (!_isAlbumPart(first)) {
      entries.add(InboxThreadEntry(<InboxMessage>[first]));
      i++;
      continue;
    }
    var end = i + 1;
    while (end < messages.length) {
      final next = messages[end];
      final prev = messages[end - 1];
      if (!_isAlbumPart(next) || next.fromCustomer != first.fromCustomer) {
        break;
      }
      final a = prev.createdAt;
      final b = next.createdAt;
      if (a != null && b != null && b.difference(a).abs() > albumWindow) {
        break;
      }
      end++;
    }
    entries.add(InboxThreadEntry(messages.sublist(i, end)));
    i = end;
  }
  return entries;
}

/// Messenger-style collage row plan: tiles per row for [count]
/// visual attachments. 1->[1] 2->[2] 3->[1,2] 4->[2,2] 5->[2,3]
/// 6->[3,3] 7->[2,2,3] 8->[2,3,3] 9+->[3,3,3] (+N overlay).
List<int> collageRows(int count) {
  if (count <= 0) return const <int>[];
  return switch (count) {
    1 => const <int>[1],
    2 => const <int>[2],
    3 => const <int>[1, 2],
    4 => const <int>[2, 2],
    5 => const <int>[2, 3],
    6 => const <int>[3, 3],
    7 => const <int>[2, 2, 3],
    8 => const <int>[2, 3, 3],
    _ => const <int>[3, 3, 3],
  };
}

/// Decode cap for a tile shown at [logicalWidth] dp: decode at
/// display size x devicePixelRatio, clamped 96..1024 px so a
/// 3-across tile (~86 dp) never decodes a 4000 px camera photo
/// (memory budget <180 MB with viewer open) and a full-width
/// single photo still gets pinch headroom in the viewer (which
/// uses its own 720..2048 cap).
int tileCacheWidth(double logicalWidth, double devicePixelRatio) =>
    (logicalWidth * devicePixelRatio).round().clamp(96, 1024);

/// Human file size for attachment rows (1023 -> "1023 B",
/// 1536 -> "1.5 KB", 2 MiB -> "2.0 MB"). Null/0 -> empty.
String formatAttachmentSize(int? bytes) {
  if (bytes == null || bytes <= 0) return '';
  if (bytes < 1024) return '$bytes B';
  if (bytes < 1024 * 1024) {
    return '${(bytes / 1024).toStringAsFixed(1)} KB';
  }
  return '${(bytes / (1024 * 1024)).toStringAsFixed(1)} MB';
}

/// Profile preview: newest [max] items (default 6 = 3 cols x
/// 2 rows, Telegram/Messenger profile shape). One pass over the
/// already-collected list; the panel must call collectChatMedia
/// ONCE per build and reuse it (the old panel re-collected per
/// tile and per tap).
List<InboxMediaItem> profileMediaPreview(
  List<InboxMediaItem> items, {
  int max = 6,
}) {
  if (items.length <= max) return items.reversed.toList(growable: false);
  return items.sublist(items.length - max).reversed.toList(growable: false);
}

/// Thumbnail URL for a grid tile. Our own storage
/// (`/api/files?key=...`) supports `&w=320` server variants
/// (allowlisted 160/320/640) so a tile downloads tens of KB,
/// never the multi-MB camera original. External provider CDN
/// URLs (Messenger/Instagram) are returned unchanged — they are
/// signed and already CDN-sized; the disk cache + decode cap
/// cover repeat opens. The full-screen viewer always uses the
/// original URL, never this.
String thumbnailUrl(String url, {int width = 320}) {
  final uri = Uri.tryParse(url);
  if (uri == null || !uri.path.endsWith('/api/files')) return url;
  if (!uri.queryParameters.containsKey('key')) return url;
  final params = Map<String, String>.of(uri.queryParameters)
    ..['w'] = '$width';
  return uri.replace(queryParameters: params).toString();
}

/// Stable disk-cache identity for a thumbnail URL: signed-URL
/// churn (`exp`/`sig`) must not orphan the cached file, while
/// the storage `key` (and thumbnail `w`) stay part of identity.
String thumbCacheKey(String url) {
  final uri = Uri.tryParse(url);
  if (uri == null) return url;
  final params = Map<String, String>.of(uri.queryParameters)
    ..remove('exp')
    ..remove('sig');
  return uri.replace(queryParameters: params).toString();
}
