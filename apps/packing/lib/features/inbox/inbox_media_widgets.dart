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
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';
import 'package:http/http.dart' as http;
import 'package:material_ui/material_ui.dart';
import 'package:path_provider/path_provider.dart';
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
                                CachedMediaThumb(
                                  url: thumbnailUrl(
                                    resolveMediaUrl(item.url, origin) ?? '',
                                  ),
                                  // ~128 dp tile x2 dpr cap.
                                  cacheWidth: 256,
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


/// Disk cache for chat thumbnails (profile grid + gallery).
///
/// Flutter's Image.network cache is memory-only and the old
/// profile tile did not even cap decode: every profile open
/// re-downloaded up to 6 full-size camera photos and decoded
/// them at 12MP. Now tiles load the server thumbnail variant
/// (see thumbnailUrl), decode capped to tile size, and the
/// bytes persist on disk (app cache dir, LRU-pruned) so repeat
/// opens are instant and offline-safe. No new plugin: http,
/// crypto and path_provider are already dependencies.
class InboxThumbCache {
  InboxThumbCache._();

  static final Map<String, File> _memory = <String, File>{};
  static final Map<String, Future<File?>> _inflight =
      <String, Future<File?>>{};
  static Directory? _dir;

  /// Synchronous hit (already resolved this session) so a tile
  /// paints its photo on first frame, no skeleton flash.
  static File? peek(String url) => _memory[thumbCacheKey(url)];

  static Future<File?> resolve(String url) {
    if (url.isEmpty) return Future<File?>.value(null);
    final key = thumbCacheKey(url);
    final hit = _memory[key];
    if (hit != null) return Future<File?>.value(hit);
    return _inflight.putIfAbsent(
      key,
      () => _load(url, key).whenComplete(() => _inflight.remove(key)),
    );
  }

  /// Warm the cache ahead of need (thread open -> profile grid
  /// is already on disk when Boss taps the customer name).
  static void prefetch(Iterable<String> urls) {
    for (final url in urls) {
      unawaited(resolve(url).catchError((_) => null));
    }
  }

  static void evict(String url) {
    final file = _memory.remove(thumbCacheKey(url));
    if (file != null) unawaited(file.delete().catchError((_) => file));
  }

  static Future<Directory> _cacheDir() async {
    final existing = _dir;
    if (existing != null) return existing;
    final base = await getApplicationCacheDirectory();
    final dir = Directory('${base.path}/inbox_thumbs');
    await dir.create(recursive: true);
    return _dir = dir;
  }

  static bool _looksLikeImage(Uint8List b) =>
      b.length > 12 &&
      ((b[0] == 0xFF && b[1] == 0xD8) || // jpeg
          (b[0] == 0x89 && b[1] == 0x50) || // png
          (b[0] == 0x47 && b[1] == 0x49) || // gif
          (b[0] == 0x52 && b[8] == 0x57)); // RIFF....WEBP

  static Future<File?> _load(String url, String key) async {
    try {
      final dir = await _cacheDir();
      final name = sha256.convert(utf8.encode(key)).toString();
      final file = File('${dir.path}/$name.img');
      if (await file.exists() && await file.length() > 0) {
        return _memory[key] = file;
      }
      final response = await http
          .get(Uri.parse(url))
          .timeout(const Duration(seconds: 20));
      if (response.statusCode != 200 || !_looksLikeImage(response.bodyBytes)) {
        return null;
      }
      final part = File('${file.path}.part');
      await part.writeAsBytes(response.bodyBytes, flush: true);
      await part.rename(file.path);
      unawaited(_prune(dir));
      return _memory[key] = file;
    } catch (_) {
      return null;
    }
  }

  /// Keep at most ~240 thumbnails (tens of KB each): delete the
  /// oldest beyond that. Best-effort, never blocks a tile.
  static Future<void> _prune(Directory dir) async {
    try {
      final files = await dir
          .list()
          .where((e) => e is File && e.path.endsWith('.img'))
          .cast<File>()
          .toList();
      if (files.length <= 240) return;
      final stats = <(File, DateTime)>[
        for (final f in files) (f, (await f.stat()).modified),
      ]..sort((a, b) => a.$2.compareTo(b.$2));
      for (final (file, _) in stats.take(files.length - 240)) {
        await file.delete().catchError((_) => file);
      }
    } catch (_) {
      // Pruning is housekeeping only.
    }
  }
}

/// Pulsing skeleton tile shown while a thumbnail downloads —
/// the grid shape is visible instantly, never a blank void or
/// a layout jump when the photo lands.
class MediaThumbSkeleton extends StatefulWidget {
  const MediaThumbSkeleton({super.key});

  @override
  State<MediaThumbSkeleton> createState() => _MediaThumbSkeletonState();
}

class _MediaThumbSkeletonState extends State<MediaThumbSkeleton>
    with SingleTickerProviderStateMixin {
  late final AnimationController _pulse = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 900),
  );

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (MediaQuery.disableAnimationsOf(context)) {
      _pulse.stop();
    } else if (!_pulse.isAnimating) {
      _pulse.repeat(reverse: true);
    }
  }

  @override
  void dispose() {
    _pulse.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return AnimatedBuilder(
      animation: _pulse,
      builder: (context, _) => ColoredBox(
        color: theme.colorScheme.surfaceContainerHighest.withValues(
          alpha: 0.45 + 0.4 * _pulse.value,
        ),
        child: Icon(
          Icons.image_outlined,
          color: theme.colorScheme.onSurfaceVariant.withValues(alpha: 0.5),
        ),
      ),
    );
  }
}

/// One grid thumbnail: disk-cached file when available (first
/// frame, no network), skeleton while downloading, network
/// fallback if the cache write failed, broken-image tile on
/// real failure. Decode is always capped to [cacheWidth] px.
class CachedMediaThumb extends StatefulWidget {
  const CachedMediaThumb({super.key, required this.url, this.cacheWidth = 320});

  final String url;
  final int cacheWidth;

  @override
  State<CachedMediaThumb> createState() => _CachedMediaThumbState();
}

class _CachedMediaThumbState extends State<CachedMediaThumb> {
  File? _file;
  bool _cacheFailed = false;

  @override
  void initState() {
    super.initState();
    _resolve();
  }

  @override
  void didUpdateWidget(CachedMediaThumb oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.url != widget.url) {
      _file = null;
      _cacheFailed = false;
      _resolve();
    }
  }

  void _resolve() {
    final hit = InboxThumbCache.peek(widget.url);
    if (hit != null) {
      _file = hit;
      return;
    }
    unawaited(
      InboxThumbCache.resolve(widget.url).then((file) {
        if (!mounted) return;
        setState(() {
          _file = file;
          _cacheFailed = file == null;
        });
      }),
    );
  }

  Widget _broken(BuildContext context) {
    final theme = Theme.of(context);
    return ColoredBox(
      color: theme.colorScheme.surfaceContainerHighest,
      child: Icon(
        Icons.broken_image_outlined,
        color: theme.colorScheme.onSurfaceVariant,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    if (widget.url.isEmpty) return _broken(context);
    final file = _file;
    if (file != null) {
      return Image.file(
        file,
        fit: BoxFit.cover,
        cacheWidth: widget.cacheWidth,
        gaplessPlayback: true,
        errorBuilder: (context, error, stack) {
          InboxThumbCache.evict(widget.url);
          return _broken(context);
        },
      );
    }
    if (_cacheFailed) {
      return Image.network(
        widget.url,
        fit: BoxFit.cover,
        cacheWidth: widget.cacheWidth,
        gaplessPlayback: true,
        loadingBuilder: (context, child, progress) =>
            progress == null ? child : const MediaThumbSkeleton(),
        errorBuilder: (context, error, stack) => _broken(context),
      );
    }
    return const MediaThumbSkeleton();
  }
}

/// Customer-profile media preview: newest 6 as a 3x2 grid of
/// small square tiles (never one huge tile). [items] is the
/// full oldest-first chat media list; [onTap] receives the
/// item's index in that list for the swipe viewer.
class ProfileMediaGrid extends StatelessWidget {
  const ProfileMediaGrid({
    super.key,
    required this.items,
    required this.origin,
    required this.onTap,
  });

  final List<InboxMediaItem> items;
  final String? origin;
  final ValueChanged<int> onTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final preview = profileMediaPreview(items);
    return LayoutBuilder(
      builder: (context, constraints) {
        final tileWidth = (constraints.maxWidth - 8) / 3;
        final cacheWidth = tileCacheWidth(
          tileWidth,
          MediaQuery.devicePixelRatioOf(context),
        );
        return GridView.builder(
          shrinkWrap: true,
          physics: const NeverScrollableScrollPhysics(),
          gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
            crossAxisCount: 3,
            mainAxisSpacing: 4,
            crossAxisSpacing: 4,
            childAspectRatio: 1,
          ),
          itemCount: preview.length,
          itemBuilder: (context, i) {
            final item = preview[i];
            final url = resolveMediaUrl(item.url, origin);
            return RepaintBoundary(
              child: PressScale(
                onTap: () => onTap(items.length - 1 - i),
                child: ClipRRect(
                  borderRadius: BorderRadius.circular(8),
                  child: item.isVideo || url == null
                      ? ColoredBox(
                          color: theme.colorScheme.surfaceContainerHighest,
                          child: Icon(
                            item.isVideo
                                ? Icons.play_circle_outline
                                : Icons.image_outlined,
                            color: theme.colorScheme.onSurfaceVariant,
                          ),
                        )
                      : CachedMediaThumb(
                          url: thumbnailUrl(url),
                          cacheWidth: cacheWidth,
                        ),
                ),
              ),
            );
          },
        );
      },
    );
  }
}
