/// In-app update from the public EcoMate-Releases repo (Boss
/// 2026-12-30): until Play/App Store, every app checks its own
/// rolling release (`<flavour>-latest/update.json`, published by
/// CI), shows one clean banner when a newer build exists, and
/// downloads + hands to the platform installer. Android installs
/// over the current app (same signing key, monotonic versionCode);
/// Windows/macOS download the zip and open it; iOS/web open the
/// download page (unsigned iOS cannot self-install).
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io' show File, IOSink;

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:http/http.dart' as http;
import 'package:material_ui/material_ui.dart';
import 'package:path_provider/path_provider.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../app/app_flavor.dart';
import '../../core/l10n/app_strings.dart';
import '../../core/utils/app_version.dart';
import '../../core/utils/logger.dart';

class AppUpdateInfo {
  const AppUpdateInfo({
    required this.buildNumber,
    required this.version,
    required this.assets,
  });

  final int buildNumber;
  final String version;

  /// filename -> download URL
  final Map<String, String> assets;

  static AppUpdateInfo? parse(Object? json) {
    if (json is! Map) return null;
    final build = json['buildNumber'];
    final assets = json['assets'];
    if (build is! int || assets is! Map) return null;
    return AppUpdateInfo(
      buildNumber: build,
      version: '${json['version'] ?? ''}',
      assets: {
        for (final e in assets.entries)
          if (e.value is String) '${e.key}': e.value as String,
      },
    );
  }

  bool isNewerThan(int currentBuild) => buildNumber > currentBuild;

  /// Asset for this platform; [abi] only matters on Android
  /// (split APKs for EcoChat, universal for the others).
  String? assetUrl({required TargetPlatform platform, String? abi}) {
    String? pick(bool Function(String name) test) {
      for (final e in assets.entries) {
        if (test(e.key)) return e.value;
      }
      return null;
    }

    if (kIsWeb) return null;
    // Android fallback is the UNIVERSAL apk only — never another
    // ABI's split (it cannot install/run on this device; offering
    // it was a dead update button). A name with no ABI suffix is
    // the universal build the other flavours publish.
    bool isUniversalApk(String n) {
      if (!n.endsWith('.apk')) return false;
      if (n.contains('universal')) return true;
      const abiSuffixes = <String>[
        '-arm64.apk',
        '-arm32.apk',
        '-armeabi-v7a.apk',
        '-arm64-v8a.apk',
        '-x86.apk',
        '-x86_64.apk',
      ];
      return !abiSuffixes.any(n.endsWith);
    }

    return switch (platform) {
      TargetPlatform.android =>
        (abi == null
                ? null
                : pick((n) => n.endsWith('-$abi.apk'))) ??
            pick(isUniversalApk),
      TargetPlatform.windows => pick((n) => n.endsWith('-Windows.zip')),
      TargetPlatform.macOS => pick((n) => n.endsWith('-macOS.zip')),
      TargetPlatform.iOS => pick((n) => n.endsWith('-iOS.zip')),
      TargetPlatform.linux => pick((n) => n.endsWith('-Linux.zip')),
      TargetPlatform.fuchsia => null,
    };
  }
}

class AppUpdateService {
  AppUpdateService({http.Client? client, this.currentBuild})
    : _client = client ?? http.Client();

  final http.Client _client;

  /// Test seam; production reads the CI-stamped build number.
  final int? currentBuild;

  static const _channel = MethodChannel('com.ecomate.ecomate_packing/update');
  static const _storage = FlutterSecureStorage();

  Uri manifestUri(AppFlavor flavor) => Uri.parse(
    'https://github.com/MahmudulHasanRiaz/EcoMate-Releases/'
    'releases/download/${flavor.id}-latest/update.json',
  );

  Future<AppUpdateInfo?> check(AppFlavor flavor) async =>
      (await checkDetailed(flavor)).info;

  /// Manual-check truth: a failed check (offline, non-200, bad
  /// manifest) is NOT "up to date" — the tile must say so.
  Future<({AppUpdateInfo? info, bool failed})> checkDetailed(
    AppFlavor flavor,
  ) async {
    try {
      final res = await _client
          .get(manifestUri(flavor))
          .timeout(const Duration(seconds: 12));
      if (res.statusCode != 200) return (info: null, failed: true);
      final info = AppUpdateInfo.parse(jsonDecode(res.body));
      if (info == null) return (info: null, failed: true);
      if (!info.isNewerThan(currentBuild ?? AppVersion.buildNumber)) {
        return (info: null, failed: false);
      }
      return (info: info, failed: false);
    } catch (e) {
      Logger.debug('update', 'check failed: $e');
      return (info: null, failed: true);
    }
  }

  Future<bool> isDismissed(AppFlavor flavor, int build) async {
    try {
      return await _storage.read(key: 'update_dismissed_${flavor.id}') ==
          '$build';
    } catch (_) {
      return false;
    }
  }

  Future<void> dismiss(AppFlavor flavor, int build) async {
    try {
      await _storage.write(
        key: 'update_dismissed_${flavor.id}',
        value: '$build',
      );
    } catch (_) {}
  }

  /// Download the platform asset with progress, then install/open.
  /// Returns false when nothing could be opened (caller shows the
  /// download page instead — never a dead button).
  Future<bool> downloadAndInstall(
    AppFlavor flavor,
    AppUpdateInfo info, {
    void Function(double? progress)? onProgress,
  }) async {
    if (kIsWeb || defaultTargetPlatform == TargetPlatform.iOS) {
      return launchUrl(
        Uri.parse('https://mahmudulhasanriaz.github.io/EcoMate-Releases/'),
        mode: LaunchMode.externalApplication,
      );
    }
    String? abi;
    if (defaultTargetPlatform == TargetPlatform.android) {
      try {
        abi = await _channel.invokeMethod<String>('abi');
      } catch (_) {}
    }
    final url = info.assetUrl(platform: defaultTargetPlatform, abi: abi);
    if (url == null) return false;
    final name = Uri.parse(url).pathSegments.last;
    final dir = await getApplicationSupportDirectory();
    final file = File('${dir.path}/updates/$name');
    await file.parent.create(recursive: true);
    // Bounded + always closed: a stalled stream used to hang the
    // banner in "downloading" forever and leak the file sink; a
    // failed download removes the partial file so a later retry
    // never installs a truncated APK.
    IOSink? sink;
    try {
      final req = http.Request('GET', Uri.parse(url));
      final streamed = await _client
          .send(req)
          .timeout(const Duration(seconds: 30));
      if (streamed.statusCode != 200) return false;
      final total = streamed.contentLength ?? 0;
      var received = 0;
      sink = file.openWrite();
      await for (final chunk in streamed.stream.timeout(
        const Duration(seconds: 60),
      )) {
        received += chunk.length;
        sink.add(chunk);
        onProgress?.call(total > 0 ? received / total : null);
      }
      await sink.flush();
    } catch (e) {
      Logger.error('update', 'download failed', e);
      try {
        await sink?.close();
      } catch (_) {}
      sink = null;
      try {
        if (await file.exists()) await file.delete();
      } catch (_) {}
      return false;
    } finally {
      try {
        await sink?.close();
      } catch (_) {}
    }
    if (defaultTargetPlatform == TargetPlatform.android) {
      try {
        return await _channel.invokeMethod<bool>('installApk', {
              'path': file.path,
            }) ??
            false;
      } catch (e) {
        Logger.error('update', 'install intent failed', e);
        return false;
      }
    }
    return launchUrl(file.uri, mode: LaunchMode.externalApplication);
  }
}

/// One clean pill banner over the app (all flavours). Checks once
/// shortly after start; dismiss hides that build only.
class AppUpdateBanner extends StatefulWidget {
  const AppUpdateBanner({super.key, required this.flavor, this.service});

  final AppFlavor flavor;
  final AppUpdateService? service;

  @override
  State<AppUpdateBanner> createState() => _AppUpdateBannerState();
}

class _AppUpdateBannerState extends State<AppUpdateBanner>
    with WidgetsBindingObserver {
  late final AppUpdateService _service = widget.service ?? AppUpdateService();
  AppUpdateInfo? _info;
  double? _progress;
  bool _busy = false;
  bool _checking = false;
  DateTime? _lastCheckAt;
  Timer? _checkTimer;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    // Cancellable: an uncancellable Future.delayed outlives dispose
    // (pending-timer test failure, build #100) and would still fire
    // a network check for a banner that no longer exists.
    _checkTimer = Timer(const Duration(seconds: 3), _check);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _checkTimer?.cancel();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // Recheck on resume (throttled): a build published while the
    // app sat backgrounded for days must still surface without a
    // cold start.
    if (state != AppLifecycleState.resumed || _busy || _info != null) {
      return;
    }
    final last = _lastCheckAt;
    if (last != null &&
        DateTime.now().difference(last) < const Duration(minutes: 5)) {
      return;
    }
    unawaited(_check());
  }

  Future<void> _check() async {
    if (_checking) return;
    _checking = true;
    _lastCheckAt = DateTime.now();
    try {
      final info = await _service.check(widget.flavor);
      if (!mounted || info == null) return;
      if (await _service.isDismissed(widget.flavor, info.buildNumber)) {
        return;
      }
      if (mounted) setState(() => _info = info);
    } finally {
      _checking = false;
    }
  }

  Future<void> _update() async {
    final info = _info;
    if (info == null || _busy) return;
    setState(() {
      _busy = true;
      _progress = null;
    });
    var ok = false;
    try {
      ok = await _service.downloadAndInstall(
        widget.flavor,
        info,
        onProgress: (p) {
          if (mounted) setState(() => _progress = p);
        },
      );
    } catch (_) {
      ok = false;
    } finally {
      if (mounted) setState(() => _busy = false);
    }
    if (!mounted) return;
    if (!ok) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(context.strings.updateCheckFailed)),
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    final info = _info;
    if (info == null) return const SizedBox.shrink();
    final strings = context.strings;
    final theme = Theme.of(context);
    return Positioned(
      left: 16,
      right: 16,
      bottom: MediaQuery.paddingOf(context).bottom + 84,
      child: Material(
        elevation: 6,
        borderRadius: BorderRadius.circular(20),
        color: theme.colorScheme.primaryContainer,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 10, 8, 10),
          child: Row(
            children: [
              Icon(
                Icons.system_update_alt_rounded,
                color: theme.colorScheme.onPrimaryContainer,
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      strings.updateReady(widget.flavor.displayName),
                      style: theme.textTheme.titleSmall?.copyWith(
                        color: theme.colorScheme.onPrimaryContainer,
                      ),
                    ),
                    if (_busy)
                      Padding(
                        padding: const EdgeInsets.only(top: 6),
                        child: LinearProgressIndicator(value: _progress),
                      )
                    else
                      Text(
                        strings.digits(
                          'v${info.version} · ${info.buildNumber}',
                        ),
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: theme.colorScheme.onPrimaryContainer,
                        ),
                      ),
                  ],
                ),
              ),
              FilledButton(
                onPressed: _busy ? null : _update,
                child: Text(
                  _busy ? strings.downloadingUpdate : strings.updateNow,
                ),
              ),
              IconButton(
                icon: const Icon(Icons.close_rounded),
                tooltip: strings.dismiss,
                onPressed: _busy
                    ? null
                    : () {
                        unawaited(
                          _service.dismiss(widget.flavor, info.buildNumber),
                        );
                        setState(() => _info = null);
                      },
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Manual check row for user/more menus — always available, even
/// after the banner was dismissed.
class AppUpdateTile extends StatelessWidget {
  const AppUpdateTile({super.key, required this.flavor, this.service});

  final AppFlavor flavor;
  final AppUpdateService? service;

  @override
  Widget build(BuildContext context) {
    final strings = context.strings;
    return ListTile(
      contentPadding: EdgeInsets.zero,
      leading: const Icon(Icons.system_update_alt_outlined),
      title: Text(strings.checkForUpdate),
      subtitle: Text(
        strings.digits(
          '${flavor.displayName} v${AppVersion.version} · '
          '${AppVersion.buildNumber}',
        ),
      ),
      onTap: () async {
        final svc = service ?? AppUpdateService();
        final result = await svc.checkDetailed(flavor);
        if (!context.mounted) return;
        final info = result.info;
        if (info == null) {
          // A failed check must never claim "up to date".
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(
              content: Text(
                result.failed ? strings.updateCheckFailed : strings.upToDate,
              ),
            ),
          );
          return;
        }
        await showDialog<void>(
          context: context,
          builder: (dialogContext) => AlertDialog(
            title: Text(strings.updateReady(flavor.displayName)),
            content: Text(
              strings.digits('v${info.version} · ${info.buildNumber}'),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(dialogContext),
                child: Text(strings.cancel),
              ),
              FilledButton(
                onPressed: () async {
                  Navigator.pop(dialogContext);
                  final ok = await svc.downloadAndInstall(flavor, info);
                  if (!ok && context.mounted) {
                    ScaffoldMessenger.of(context).showSnackBar(
                      SnackBar(content: Text(strings.updateCheckFailed)),
                    );
                  }
                },
                child: Text(strings.updateNow),
              ),
            ],
          ),
        );
      },
    );
  }
}
