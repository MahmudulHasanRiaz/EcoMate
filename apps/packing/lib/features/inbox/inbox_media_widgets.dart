/// Collage bubble, swipe viewer and chat media gallery
/// (Lane C, Boss 2026-12-28). Messenger-style grouped tiles,
/// PageView swipe between every photo/video in the chat, and a
/// grid gallery from the thread header.
///
/// Scroll/perf shape: tiles are RepaintBoundary-isolated and
/// decode capped per tile ([tileCacheWidth]); the gallery is a
/// lazy GridView.builder (only visible + 600 px cache rows
/// build); the viewer builds one page either side (PageView
/// default) and decodes at 720..2048 px for pinch headroom.
/// Video has no player dependency in the app yet, so a video
/// tile/page shows play badge + duration + name/size honestly —
/// never a fake playing state (playback = Boss-approved dep).
library;

import 'dart:typed_data';

import 'package:material_ui/material_ui.dart';

import '../../core/l10n/app_strings.dart';
import 'inbox_media.dart';
import 'inbox_motion.dart';
import 'staff_avatar.dart' show resolveMediaUrl;

/// Grouped visual attachments inside one bubble. [width] is the
/// bubble content width (Messenger album ~264 dp). Tap a tile ->
/// [onTap] with that item's index in [items]; overflow beyond
/// [maxCollageTiles] shows `+N` on the last tile.
class InboxMediaCollage extends StatelessWidget {
  const InboxMediaCollage({
    super.key,
    required this.items,
    required this.onTap,
    this.origin,
    this.width = 264,
    this.localBytesFor,
  });

  final List<InboxMediaItem> items;
  final ValueChanged<int> onTap;
  final String? origin;
  final double width;

  /// Optimistic-send local bytes for an item, when available.
  final Uint8List? Function(InboxMediaItem item)? localBytesFor;

  static const double _gap = 3;

  @override
  Widget build(BuildContext context) {
    final rows = collageRows(items.length);
    final overflow = items.length - maxCollageTiles;
    // First tile index of each row (pure, no build-time mutation).
    final rowStarts = <int>[];
    var running = 0;
    for (final row in rows) {
      rowStarts.add(running);
      running += row;
    }
    return ClipRRect(
      borderRadius: BorderRadius.circular(14),
      child: SizedBox(
        width: width,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            for (var r = 0; r < rows.length; r++) ...<Widget>[
              if (r > 0) const SizedBox(height: _gap),
              Row(
                children: <Widget>[
                  for (var c = 0; c < rows[r]; c++) ...<Widget>[
                    if (c > 0) const SizedBox(width: _gap),
                    Expanded(
                      child: _tile(
                        context,
                        rowStarts[r] + c,
                        tileWidth: (width - _gap * (rows[r] - 1)) / rows[r],
                        // Single photo keeps a taller 4:3 frame;
                        // album tiles are square-ish (Messenger).
                        aspect: items.length == 1
                            ? 4 / 3
                            : rows[r] == 1
                            ? 16 / 10
                            : 1,
                        overflowLabel:
                            overflow > 0 &&
                                rowStarts[r] + c == maxCollageTiles - 1
                            ? '+$overflow'
                            : null,
                      ),
                    ),
                  ],
                ],
              ),
            ],
          ],
        ),
      ),
    );
  }

  Widget _tile(
    BuildContext context,
    int i, {
    required double tileWidth,
    required double aspect,
    String? overflowLabel,
  }) {
    final item = items[i];
    final theme = Theme.of(context);
    final local = localBytesFor?.call(item);
    final url = resolveMediaUrl(item.url, origin);
    final cacheWidth = tileCacheWidth(
      tileWidth,
      MediaQuery.devicePixelRatioOf(context),
    );
    Widget media;
    if (item.isVideo) {
      media = Container(
        color: theme.colorScheme.surfaceContainerHighest,
        child: Icon(
          Icons.videocam_outlined,
          color: theme.colorScheme.onSurfaceVariant,
          size: 28,
        ),
      );
    } else if (local != null) {
      media = Image.memory(
        local,
        fit: BoxFit.cover,
        cacheWidth: cacheWidth,
        gaplessPlayback: true,
      );
    } else if (url == null) {
      media = Container(
        color: theme.colorScheme.surfaceContainerHighest,
        child: Icon(
          Icons.broken_image_outlined,
          color: theme.colorScheme.onSurfaceVariant,
        ),
      );
    } else {
      media = Image.network(
        url,
        fit: BoxFit.cover,
        cacheWidth: cacheWidth,
        gaplessPlayback: true,
        loadingBuilder: (context, child, progress) => progress == null
            ? child
            : Container(
                color: theme.colorScheme.surfaceContainerHighest,
                child: const Center(
                  child: SizedBox(
                    width: 18,
                    height: 18,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  ),
                ),
              ),
        errorBuilder: (context, error, stackTrace) => Container(
          color: theme.colorScheme.surfaceContainerHighest,
          child: Icon(
            Icons.broken_image_outlined,
            color: theme.colorScheme.onSurfaceVariant,
          ),
        ),
      );
    }
    return RepaintBoundary(
      child: PressScale(
        onTap: () => onTap(i),
        child: AspectRatio(
          aspectRatio: aspect,
          child: Stack(
            fit: StackFit.expand,
            children: <Widget>[
              media,
              if (item.isVideo)
                const Center(
                  child: DecoratedBox(
                    decoration: BoxDecoration(
                      color: Color(0x66000000),
                      shape: BoxShape.circle,
                    ),
                    child: Padding(
                      padding: EdgeInsets.all(8),
                      child: Icon(Icons.play_arrow, color: Colors.white),
                    ),
                  ),
                ),
              if (item.isVideo && (item.attachment.durationSeconds ?? 0) > 0)
                Positioned(
                  right: 6,
                  bottom: 6,
                  child: _badge(
                    _durationLabel(item.attachment.durationSeconds!),
                  ),
                ),
              if (overflowLabel != null)
                ColoredBox(
                  color: const Color(0x99000000),
                  child: Center(
                    child: Text(
                      overflowLabel,
                      style: const TextStyle(
                        color: Colors.white,
                        fontSize: 22,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

Widget _badge(String label) => Container(
  padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
  decoration: BoxDecoration(
    color: const Color(0x99000000),
    borderRadius: BorderRadius.circular(999),
  ),
  child: Text(label, style: const TextStyle(color: Colors.white, fontSize: 11)),
);

String _durationLabel(int seconds) =>
    '${seconds ~/ 60}:${(seconds % 60).toString().padLeft(2, '0')}';

/// Open the swipe viewer over [items] at [initialIndex]:
/// fade+scale enter 220 ms, swipe = PageView physics, pinch
/// zoom per page (0.8..5x), counter + caption chrome.
Future<void> openInboxMediaViewer(
  BuildContext context, {
  required List<InboxMediaItem> items,
  required int initialIndex,
  String? origin,
}) {
  if (items.isEmpty) return Future<void>.value();
  return Navigator.of(context).push<void>(
    PageRouteBuilder<void>(
      opaque: false,
      barrierColor: Colors.black,
      transitionDuration: InboxMotion.of(context, InboxMotion.viewerEnter),
      reverseTransitionDuration: InboxMotion.of(
        context,
        InboxMotion.viewerEnter,
      ),
      pageBuilder: (context, animation, secondary) => InboxMediaViewer(
        items: items,
        initialIndex: initialIndex,
        origin: origin,
      ),
      transitionsBuilder: (context, animation, secondary, child) =>
          FadeTransition(
            opacity: animation,
            child: ScaleTransition(
              scale: Tween<double>(begin: 0.96, end: 1).animate(
                CurvedAnimation(parent: animation, curve: InboxMotion.enter),
              ),
              child: child,
            ),
          ),
    ),
  );
}

class InboxMediaViewer extends StatefulWidget {
  const InboxMediaViewer({
    super.key,
    required this.items,
    required this.initialIndex,
    this.origin,
  });

  final List<InboxMediaItem> items;
  final int initialIndex;
  final String? origin;

  @override
  State<InboxMediaViewer> createState() => _InboxMediaViewerState();
}

class _InboxMediaViewerState extends State<InboxMediaViewer> {
  late final PageController _controller = PageController(
    initialPage: widget.initialIndex.clamp(0, widget.items.length - 1),
  );
  late int _index = widget.initialIndex.clamp(0, widget.items.length - 1);

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final strings = context.strings;
    final item = widget.items[_index];
    return Scaffold(
      backgroundColor: Colors.black,
      body: SafeArea(
        child: Stack(
          children: <Widget>[
            PageView.builder(
              controller: _controller,
              itemCount: widget.items.length,
              onPageChanged: (i) => setState(() => _index = i),
              itemBuilder: (context, i) =>
                  _page(context, widget.items[i], strings),
            ),
            Positioned(
              top: 4,
              left: 4,
              child: IconButton(
                icon: const Icon(Icons.close, color: Colors.white),
                onPressed: () => Navigator.of(context).pop(),
              ),
            ),
            Positioned(
              top: 16,
              right: 16,
              child: _badge(
                '${strings.numText(_index + 1)} / '
                '${strings.numText(widget.items.length)}',
              ),
            ),
            if ((item.caption ?? '').isNotEmpty || item.timeLabel.isNotEmpty)
              Positioned(
                left: 16,
                right: 16,
                bottom: 16,
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    if ((item.caption ?? '').isNotEmpty)
                      Text(
                        item.caption!,
                        style: const TextStyle(color: Colors.white),
                      ),
                    if (item.timeLabel.isNotEmpty)
                      Text(
                        strings.digits(item.timeLabel),
                        style: const TextStyle(
                          color: Colors.white70,
                          fontSize: 12,
                        ),
                      ),
                  ],
                ),
              ),
          ],
        ),
      ),
    );
  }

  Widget _page(BuildContext context, InboxMediaItem item, AppStrings strings) {
    if (item.isVideo) {
      final size = formatAttachmentSize(item.attachment.sizeBytes);
      return Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            const DecoratedBox(
              decoration: BoxDecoration(
                color: Color(0x33FFFFFF),
                shape: BoxShape.circle,
              ),
              child: Padding(
                padding: EdgeInsets.all(20),
                child: Icon(Icons.play_arrow, color: Colors.white, size: 40),
              ),
            ),
            const SizedBox(height: 14),
            Text(
              item.attachment.name ?? strings.inboxVideo,
              style: const TextStyle(color: Colors.white),
            ),
            if (size.isNotEmpty || (item.attachment.durationSeconds ?? 0) > 0)
              Text(
                <String>[
                  if ((item.attachment.durationSeconds ?? 0) > 0)
                    _durationLabel(item.attachment.durationSeconds!),
                  if (size.isNotEmpty) size,
                ].join(' · '),
                style: const TextStyle(color: Colors.white70, fontSize: 12),
              ),
          ],
        ),
      );
    }
    final url = resolveMediaUrl(item.url, widget.origin);
    if (url == null) {
      return const Center(
        child: Icon(Icons.broken_image_outlined, color: Colors.white, size: 48),
      );
    }
    return InteractiveViewer(
      minScale: 0.8,
      maxScale: 5,
      child: Center(
        child: Image.network(
          url,
          fit: BoxFit.contain,
          // ~2x screen width decode cap: pinch headroom without
          // holding a full camera frame in memory.
          cacheWidth:
              (MediaQuery.sizeOf(context).width *
                      MediaQuery.devicePixelRatioOf(context) *
                      2)
                  .round()
                  .clamp(720, 2048),
          loadingBuilder: (context, child, progress) => progress == null
              ? child
              : const CircularProgressIndicator(color: Colors.white),
          errorBuilder: (context, error, stackTrace) => const Icon(
            Icons.broken_image_outlined,
            color: Colors.white,
            size: 48,
          ),
        ),
      ),
    );
  }
}

/// Chat media gallery sheet body: every photo/video in the chat,
/// newest first (Telegram shared-media order), 3-column lazy
/// grid, tap opens the viewer at that item.
class InboxMediaGallery extends StatelessWidget {
  const InboxMediaGallery({super.key, required this.items, this.origin});

  /// Oldest-first (collectChatMedia order); displayed reversed.
  final List<InboxMediaItem> items;
  final String? origin;

  @override
  Widget build(BuildContext context) {
    final strings = context.strings;
    final theme = Theme.of(context);
    final newestFirst = items.reversed.toList(growable: false);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Padding(
          padding: const EdgeInsets.fromLTRB(20, 4, 20, 12),
          child: Row(
            children: <Widget>[
              Text(
                strings.inboxChatMedia,
                style: const TextStyle(
                  fontSize: 17,
                  fontWeight: FontWeight.w700,
                ),
              ),
              const SizedBox(width: 8),
              Text(
                strings.numText(items.length),
                style: TextStyle(color: theme.colorScheme.onSurfaceVariant),
              ),
            ],
          ),
        ),
        Expanded(
          child: newestFirst.isEmpty
              ? Center(
                  child: Text(
                    strings.inboxNoMedia,
                    style: TextStyle(color: theme.colorScheme.onSurfaceVariant),
                  ),
                )
              : GridView.builder(
                  // Lazy: visible rows + ~2 rows of cache build,
                  // however long the chat's media history is.
                  scrollCacheExtent: const ScrollCacheExtent.pixels(600),
                  padding: const EdgeInsets.fromLTRB(12, 0, 12, 16),
                  gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
                    crossAxisCount: 3,
                    mainAxisSpacing: 3,
                    crossAxisSpacing: 3,
                  ),
                  itemCount: newestFirst.length,
                  itemBuilder: (context, i) {
                    final item = newestFirst[i];
                    // Viewer walks oldest-first; map the index.
                    final viewerIndex = items.length - 1 - i;
                    return RepaintBoundary(
                      child: PressScale(
                        onTap: () => openInboxMediaViewer(
                          context,
                          items: items,
                          initialIndex: viewerIndex,
                          origin: origin,
                        ),
                        child: ClipRRect(
                          borderRadius: BorderRadius.circular(10),
                          child: Stack(
                            fit: StackFit.expand,
                            children: <Widget>[
                              if (item.isVideo)
                                Container(
                                  color:
                                      theme.colorScheme.surfaceContainerHighest,
                                  child: Icon(
                                    Icons.videocam_outlined,
                                    color: theme.colorScheme.onSurfaceVariant,
                                  ),
                                )
                              else
                                Image.network(
                                  resolveMediaUrl(item.url, origin) ?? '',
                                  fit: BoxFit.cover,
                                  // ~128 dp tile x2 dpr cap.
                                  cacheWidth: 256,
                                  gaplessPlayback: true,
                                  errorBuilder: (context, error, stack) =>
                                      Container(
                                        color: theme
                                            .colorScheme
                                            .surfaceContainerHighest,
                                        child: Icon(
                                          Icons.broken_image_outlined,
                                          color: theme
                                              .colorScheme
                                              .onSurfaceVariant,
                                        ),
                                      ),
                                ),
                              if (item.isVideo)
                                const Center(
                                  child: DecoratedBox(
                                    decoration: BoxDecoration(
                                      color: Color(0x66000000),
                                      shape: BoxShape.circle,
                                    ),
                                    child: Padding(
                                      padding: EdgeInsets.all(6),
                                      child: Icon(
                                        Icons.play_arrow,
                                        color: Colors.white,
                                        size: 18,
                                      ),
                                    ),
                                  ),
                                ),
                            ],
                          ),
                        ),
                      ),
                    );
                  },
                ),
        ),
      ],
    );
  }
}
