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
/// Video plays inline in the viewer via the official
/// flutter.dev `video_player` plugin (ExoPlayer/AVPlayer/web);
/// tiles keep the play badge + duration. Platforms without a
/// video_player implementation (Windows/Linux) fall back to
/// opening the file externally — never a fake playing state.
library;

import 'dart:async';
import 'dart:typed_data';

import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';
import 'package:video_player/video_player.dart';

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
              itemBuilder: (context, i) => _page(
                context,
                widget.items[i],
                strings,
                active: i == _index,
              ),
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

  Widget _page(
    BuildContext context,
    InboxMediaItem item,
    AppStrings strings, {
    required bool active,
  }) {
    if (item.isVideo) {
      return _InboxVideoPlayer(
        item: item,
        origin: widget.origin,
        active: active,
        strings: strings,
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

/// Inline video playback for the swipe viewer (official
/// flutter.dev video_player). Only the active page initializes
/// and plays; swiping away pauses, swiping back resumes.
/// Tap toggles play/pause; the progress bar seeks. Any failure
/// (unsupported platform, bad URL, decode error) shows an
/// honest error with Retry and Open externally.
class _InboxVideoPlayer extends StatefulWidget {
  const _InboxVideoPlayer({
    required this.item,
    required this.origin,
    required this.active,
    required this.strings,
  });

  final InboxMediaItem item;
  final String? origin;
  final bool active;
  final AppStrings strings;

  @override
  State<_InboxVideoPlayer> createState() => _InboxVideoPlayerState();
}

class _InboxVideoPlayerState extends State<_InboxVideoPlayer> {
  VideoPlayerController? _controller;
  bool _failed = false;
  bool _starting = false;

  String? get _url => resolveMediaUrl(widget.item.url, widget.origin);

  @override
  void initState() {
    super.initState();
    if (widget.active) unawaited(_start());
  }

  @override
  void didUpdateWidget(_InboxVideoPlayer oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.active && !oldWidget.active) {
      final controller = _controller;
      if (controller != null && controller.value.isInitialized) {
        unawaited(controller.play());
      } else if (!_starting && !_failed) {
        unawaited(_start());
      }
    } else if (!widget.active && oldWidget.active) {
      final controller = _controller;
      if (controller != null && controller.value.isPlaying) {
        unawaited(controller.pause());
      }
    }
  }

  @override
  void dispose() {
    unawaited(_controller?.dispose() ?? Future<void>.value());
    super.dispose();
  }

  Future<void> _start() async {
    if (_starting) return;
    final url = _url;
    final uri = url == null ? null : Uri.tryParse(url);
    if (uri == null || !(uri.isScheme('https') || uri.isScheme('http'))) {
      if (mounted) setState(() => _failed = true);
      return;
    }
    _starting = true;
    final controller = VideoPlayerController.networkUrl(uri);
    _controller = controller;
    try {
      await controller.initialize();
      if (!mounted) return;
      setState(() => _failed = false);
      if (widget.active) await controller.play();
    } catch (_) {
      if (mounted) setState(() => _failed = true);
    } finally {
      _starting = false;
    }
  }

  Future<void> _retry() async {
    final old = _controller;
    _controller = null;
    if (mounted) setState(() => _failed = false);
    await old?.dispose();
    await _start();
  }

  Future<void> _openExternally() async {
    final url = _url;
    final uri = url == null ? null : Uri.tryParse(url);
    if (uri == null) return;
    try {
      await launchUrl(uri, mode: LaunchMode.externalApplication);
    } catch (_) {
      // Error state stays visible; nothing else honest to do.
    }
  }

  void _toggle() {
    final controller = _controller;
    if (controller == null || !controller.value.isInitialized) return;
    if (controller.value.isPlaying) {
      unawaited(controller.pause());
    } else {
      if (controller.value.position >= controller.value.duration) {
        unawaited(controller.seekTo(Duration.zero));
      }
      unawaited(controller.play());
    }
    setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    final strings = widget.strings;
    final controller = _controller;
    if (_failed) {
      return Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            const Icon(
              Icons.videocam_off_outlined,
              color: Colors.white,
              size: 40,
            ),
            const SizedBox(height: 12),
            Text(
              strings.inboxVideoFailed,
              style: const TextStyle(color: Colors.white),
            ),
            const SizedBox(height: 12),
            Wrap(
              spacing: 8,
              alignment: WrapAlignment.center,
              children: <Widget>[
                OutlinedButton(
                  onPressed: () => unawaited(_retry()),
                  child: Text(strings.retry),
                ),
                OutlinedButton(
                  onPressed: () => unawaited(_openExternally()),
                  child: Text(strings.inboxOpenExternally),
                ),
              ],
            ),
          ],
        ),
      );
    }
    if (controller == null || !controller.value.isInitialized) {
      return const Center(
        child: CircularProgressIndicator(color: Colors.white),
      );
    }
    return Center(
      child: AspectRatio(
        aspectRatio: controller.value.aspectRatio == 0
            ? 16 / 9
            : controller.value.aspectRatio,
        child: Stack(
          alignment: Alignment.center,
          children: <Widget>[
            GestureDetector(onTap: _toggle, child: VideoPlayer(controller)),
            ValueListenableBuilder<VideoPlayerValue>(
              valueListenable: controller,
              builder: (context, value, _) => Stack(
                alignment: Alignment.center,
                children: <Widget>[
                  if (value.isBuffering)
                    const CircularProgressIndicator(color: Colors.white)
                  else if (!value.isPlaying)
                    GestureDetector(
                      onTap: _toggle,
                      child: const DecoratedBox(
                        decoration: BoxDecoration(
                          color: Color(0x66000000),
                          shape: BoxShape.circle,
                        ),
                        child: Padding(
                          padding: EdgeInsets.all(18),
                          child: Icon(
                            Icons.play_arrow,
                            color: Colors.white,
                            size: 40,
                          ),
                        ),
                      ),
                    ),
                  Positioned(
                    left: 12,
                    right: 12,
                    bottom: 8,
                    child: VideoProgressIndicator(
                      controller,
                      allowScrubbing: true,
                      colors: const VideoProgressColors(
                        playedColor: Colors.white,
                        bufferedColor: Colors.white38,
                        backgroundColor: Colors.white24,
                      ),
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
}
