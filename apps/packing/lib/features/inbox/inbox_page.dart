import 'dart:async';
import 'dart:io';

import 'package:audioplayers/audioplayers.dart';
import 'package:file_selector/file_selector.dart';
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/services.dart';
import 'package:get_it/get_it.dart';
import 'package:material_ui/material_ui.dart';
import 'package:path_provider/path_provider.dart';
import 'package:image_picker/image_picker.dart';
import 'package:photo_manager/photo_manager.dart';
import 'package:record/record.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../core/api/api_exceptions.dart';
import '../../core/api/attendance_api.dart';
import '../../core/api/inbox_api.dart';
import '../../core/api/module_access_api.dart';
import '../../core/api/tenant_api.dart';
import '../../core/auth/auth_repository.dart';
import '../../core/auth/session_store.dart';
import '../../app/app_flavor.dart';
import '../../core/l10n/app_strings.dart';
import '../../shared/widgets/brand_mark.dart';
import '../update/app_update.dart';
import '../../core/l10n/locale_controller.dart';
import '../../core/theme/theme_controller.dart';
import '../../core/utils/connectivity.dart';
import '../../core/utils/logger.dart';
import 'attendance_pill.dart';
import 'customer_avatar.dart';
import 'customer_identity.dart';
import 'inbox_access.dart';
import 'inbox_background_send.dart';
import 'inbox_cache.dart';
import 'inbox_media.dart';
import 'inbox_media_widgets.dart';

import 'package:mobile_scanner/mobile_scanner.dart';

import 'inbox_models.dart';
import 'order_draft.dart';
import 'inbox_motion.dart';
import 'inbox_permissions.dart';
import 'platform_icon.dart';
import 'staff_avatar.dart';
import 'inbox_realtime.dart';
import 'inbox_repository.dart';
import 'inbox_searchable_dropdown.dart';
import 'inbox_seed.dart';
import 'inbox_send_outbox.dart';
import 'staff_performance_page.dart';
import 'inbox_voice_record.dart';

/// EcoChat — Phase 1 UI shell (Boss approved 2026-12-27).
///
/// Telegram principles, EcoMate skin: chat list first, folder chips,
/// swipe right = assign to me, swipe left = resolve (confirm-gated),
/// long-press multi-select, grouped bubbles, one-row composer with
/// `/` saved replies and per-conversation drafts, optimistic send.
/// Phase 2: real staging `/api/inbox/*` + Socket.IO `/inbox`
/// behind the same widgets — cursor-paginated list (30/page,
/// folder/channel/search mapped to real query params), optimistic
/// send (socket ack, HTTP fallback, same idempotency key), WS
/// delta updates, online-first with stale-labelled cache offline.
/// Seed data is test/preview only: it renders only when injected
/// or when no repository is registered (bare widget tests); the
/// app always registers the real repository in bootstrap.
/// Performance shape: fixed-height virtualised rows, leaf state,
/// RepaintBoundary rows.
class InboxPage extends StatefulWidget {
  const InboxPage({
    super.key,
    this.seedConversations,
    this.seedMessages,
    this.loadingDuration = const Duration(milliseconds: 600),
    this.repository,
    this.realtime,
    this.myUserId,
    this.myName,
    this.permissions,
    this.orderDraftStore,
  });

  /// Injected in tests; forces seed mode.
  final List<InboxConversation>? seedConversations;

  /// Injected in tests (perf harness: 5,000-message thread).
  final Map<String, List<InboxMessage>>? seedMessages;

  /// Skeleton duration (zero in tests).
  final Duration loadingDuration;

  /// Injected in tests; defaults to the GetIt-registered staging
  /// repository.
  final InboxRepository? repository;
  final InboxRealtimeSource? realtime;

  /// Signed-in user (assign-to-me / Mine). Defaults to the session
  /// user from [AuthRepository].
  final String? myUserId;
  final String? myName;

  /// Effective permission keys from the access gate. Without
  /// create/edit the thread is view-only: no composer. Null =
  /// seed/test mode (composer enabled).
  final Set<String>? permissions;

  /// Injected in tests so the create-order draft never touches
  /// the platform keystore; production uses secure storage.
  final OrderDraftStore? orderDraftStore;

  @override
  State<InboxPage> createState() => _InboxPageState();
}

class _InboxPageState extends State<InboxPage> with WidgetsBindingObserver {
  late List<InboxConversation> _conversations;
  final Map<String, List<InboxMessage>> _messages =
      <String, List<InboxMessage>>{};
  final Map<String, String> _drafts = <String, String>{};
  final Set<String> _selected = <String>{};
  final TextEditingController _composer = TextEditingController();

  /// Leaf state for the composer bar: every keystroke used to
  /// setState the whole page (list + thread rebuild per character).
  /// Only the composer subtree listens to this now.
  final ValueNotifier<int> _composerRevision = ValueNotifier<int>(0);
  final ScrollController _threadScroll = ScrollController();
  final ScrollController _listScroll = ScrollController();

  InboxRepository? _repo;
  InboxRealtimeSource? _realtime;
  String? _myUserId;

  /// Tenant profile id (canonical assignee identity). _myUserId
  /// from the session is the central Better Auth id; legacy rows
  /// may carry either, so Mine matches both and new assigns
  /// always write the profile id.
  String? _myProfileId;
  String? _myName;
  final Map<String, DateTime> _lastAutoRetry = <String, DateTime>{};
  bool get _real => _repo != null;
  bool get _canSend => inboxCanSend(widget.permissions);
  InboxApi get _api => _repo!.api;

  String? _nextCursor;
  bool _loadingMore = false;
  bool _listError = false;
  bool _stale = false;

  /// Header live-dot truth. Leaving the app must not flip this to
  /// offline (Boss 2026-12-30): background disconnects and the
  /// return trip show reconnecting until the socket proves itself.
  InboxLinkState _linkState = InboxLinkState.reconnecting;
  bool get _live => _linkState == InboxLinkState.live;
  bool _wasLive = false;
  bool _appResumed = true;
  DateTime? _backgroundedAt;
  Timer? _linkTimer;
  StreamSubscription<bool>? _connectivitySub;

  /// Durable send queue: every tapped send is persisted before
  /// its first attempt and retried (same idempotency key) after
  /// backgrounding / reconnect / relaunch until the server acks.
  final InboxSendOutbox _outbox = InboxSendOutbox();
  String _orgKey = '';
  final Map<String, PendingInboxSend> _pendingSends =
      <String, PendingInboxSend>{};
  final Set<String> _inFlightSends = <String>{};
  final Map<String, Timer> _retryTimers = <String, Timer>{};
  final Map<String, List<int>> _pendingUploadBytes = <String, List<int>>{};
  InboxOverviewCounts? _overview;
  bool _threadLoading = false;
  bool _threadError = false;
  int _threadTotal = 0;
  String? _olderCursor;
  bool _loadingOlder = false;
  List<InboxSavedReply> _savedReplies = const <InboxSavedReply>[];
  StreamSubscription<InboxRealtimeEvent>? _eventSub;
  StreamSubscription<bool>? _connectionSub;
  Timer? _searchDebounce;
  Timer? _typingStop;
  Timer? _queuedPoll;
  Timer? _presenceHeartbeat;
  bool _typingSent = false;
  final Map<String, Timer> _typingExpiry = <String, Timer>{};
  int _loadSeq = 0;

  /// Work-queue toggles that combine (Mine+Unread etc.) — row 1.
  /// Platform is its own row 2; advanced filters live in the sheet.
  InboxQueueToggles _toggles = const InboxQueueToggles();
  InboxChannel? _channel;

  /// Server total for the current list query — the All count
  /// truth (overview `all` includes RESOLVED + every channel, so
  /// it can disagree with the rows on screen; Boss screenshot
  /// All 9 vs 3 rows).
  int? _listTotal;

  /// Single-instance guard: rapid filter taps must never stack
  /// sheets (Boss 2026-12-27).
  bool _filterSheetOpen = false;

  /// Filter-sheet options, preloaded at page open so the sheet
  /// opens same-frame; null = still loading (skeleton inside).
  List<({String id, bool isEntity, String label, String channel})>?
  _accountOptions;
  List<({String id, String name, String? email, String? imageUrl})>?
  _staffOptions;
  List<String>? _tagOptions;

  /// Attendance header widget gate: HR entitled (`admin_hr`) —
  /// the pill itself probes linked-employee + appAllowed and
  /// falls back to the Live pill when not applicable.
  AttendanceApi? _attendanceApi;
  bool _hrEntitled = false;
  String _query = '';
  bool _searchOpen = false;

  // Web-admin filter parity (server params only).
  String _fStatus = '';
  String _fSort = 'newest';

  /// Specific staff assignee from the sheet ('' = none). Mine /
  /// Unassigned live in the queue toggles, not duplicated here.
  String _fAssigned = '';
  String _fTag = '';
  String _fActivityFrom = '';
  String _fActivityTo = '';
  String _fCustomerState = '';
  String _fOrderState = '';
  String _fAccountId = '';
  bool _fAccountIsEntity = true;
  String _fAccountLabel = '';

  Map<String, String> get _extraFilters => <String, String>{
    if (_fStatus.isNotEmpty) 'status': _fStatus,
    if (_fSort != 'newest') 'sort': _fSort,
    if (_fAssigned.isNotEmpty) 'assigned': _fAssigned,
    if (_fTag.isNotEmpty) 'tag': _fTag,
    if (_fActivityFrom.isNotEmpty) 'activityFrom': _fActivityFrom,
    if (_fActivityTo.isNotEmpty) 'activityTo': _fActivityTo,
    if (_fCustomerState.isNotEmpty) 'customerState': _fCustomerState,
    if (_fOrderState.isNotEmpty) 'orderState': _fOrderState,
    if (_fAccountId.isNotEmpty && _fAccountIsEntity)
      'salesChannelEntityId': _fAccountId,
    if (_fAccountId.isNotEmpty && !_fAccountIsEntity)
      'connectionId': _fAccountId,
  };

  int get _activeFilterCount => _extraFilters.length;
  String? _openId;
  bool _mobileThread = false;
  bool _customerOpen = false;
  bool _loading = true;
  bool _showJump = false;
  InboxMessage? _replyTo;
  int _sendSeq = 0;

  // Phase 3 work tools state.
  final Map<String, InboxAttachment> _pendingAttachments =
      <String, InboxAttachment>{};
  bool _uploading = false;
  // Lazy: AudioRecorder() fires the platform 'create' call in its
  // constructor and caches any failure forever (record 7
  // _createFuture), so constructing it as a State field poisoned
  // every later voice press with the same MissingPluginException
  // if create ran before the plugin handler was live. Create on
  // first voice use; a MissingPlugin start drops the instance so
  // the next rung retries with a fresh recorder.
  AudioRecorder? _recorderInstance;
  AudioRecorder get _recorder => _recorderInstance ??= AudioRecorder();
  final AudioPlayer _player = AudioPlayer();
  bool _recording = false;
  Timer? _recordTicker;
  int _recordSeconds = 0;
  String? _playingMessageId;
  String? _pausedMessageId;
  int _playElapsedSeconds = 0;
  int _playDurationSeconds = 0;
  StreamSubscription<Duration>? _positionSub;
  StreamSubscription<Duration>? _durationSub;
  StreamSubscription<void>? _completeSub;

  /// Tenant origin for resolving relative media URLs
  /// (`/api/files?key=...`) — images/voice/avatar (round-4 root).
  String? _mediaOrigin;
  String? _myEmail;
  String? _myImageUrl;

  /// Local bytes for optimistic image bubbles, keyed by
  /// clientMessageId — the photo shows instantly, never a grey
  /// placeholder while upload/send settles.
  final Map<String, List<int>> _localImageBytes = <String, List<int>>{};
  int _imageRetryNonce = 0;
  // Message-enter priming (Lane C): the newest bubble animates
  // only when it appears AFTER the thread first rendered, never
  // on open/load-older/scroll.
  String? _primedThreadId;
  String? _primedAnchorId;

  // Telegram-grade voice state machine: hold -> (slide left cancel /
  // slide up lock) -> locked pause/resume -> preview -> send.
  bool _voiceLocked = false;
  bool _voicePaused = false;
  bool _voiceCancelArmed = false;
  String? _voicePreviewPath;
  int _voicePreviewSeconds = 0;
  bool _voicePreviewPlaying = false;
  bool _voicePreviewStarted = false;
  final List<double> _amplitudes = <double>[];

  /// Amplitude ring buffer: capped so a 120s take at 100ms ticks
  /// never grows an unbounded list (the bar only ever paints the
  /// latest levels that fit its width).
  void _pushAmplitude(double level) {
    _amplitudes.add(level);
    const cap = 240;
    if (_amplitudes.length > cap) {
      _amplitudes.removeRange(0, _amplitudes.length - cap);
    }
  }

  // Start-in-flight guard (Boss voice-failed after Allow): the
  // permission dialog outlives the long-press, so hold-release
  // used to call stop()/send on a recorder that had not started
  // yet, and a second tap could start a parallel session.
  bool _voiceStartInFlight = false;
  bool _voiceHoldReleased = false;
  bool _voiceStartCancelled = false;
  StreamSubscription<Amplitude>? _amplitudeSub;
  double _playProgress = 0;
  double _playRate = 1;
  final Set<String> _listened = <String>{};
  final List<String> _recentSaved = <String>[];

  @override
  void initState() {
    super.initState();
    final getIt = GetIt.instance;
    _repo =
        widget.repository ??
        (widget.seedConversations == null &&
                getIt.isRegistered<InboxRepository>()
            ? getIt<InboxRepository>()
            : null);
    _realtime =
        widget.realtime ??
        (_real && getIt.isRegistered<InboxRealtimeSource>()
            ? getIt<InboxRealtimeSource>()
            : null);
    final sessionUser = getIt.isRegistered<AuthRepository>()
        ? getIt<AuthRepository>().currentUser
        : null;
    _myUserId = widget.myUserId ?? sessionUser?.id;
    _myName = widget.myName ?? sessionUser?.name;
    _myEmail = sessionUser?.email;
    _myImageUrl = sessionUser?.image;
    _conversations = _real
        ? <InboxConversation>[]
        : List<InboxConversation>.of(
            widget.seedConversations ?? InboxSeedData.conversations(),
          );
    if (!_real) {
      for (final c in _conversations) {
        _messages[c.id] = List<InboxMessage>.of(
          widget.seedMessages?[c.id] ?? InboxSeedData.threadFor(c),
        );
      }
    }
    _threadScroll.addListener(() {
      final show = _threadScroll.hasClients && _threadScroll.offset > 300;
      if (show != _showJump && mounted) setState(() => _showJump = show);
    });
    _listScroll.addListener(() {
      if (!_real || _loadingMore || _nextCursor == null) return;
      if (_listScroll.hasClients && _listScroll.position.extentAfter < 400) {
        unawaited(_loadList(more: true));
      }
    });
    if (_real) {
      _loading = true;
      // Perceived speed (Boss 2026-12-27): paint last-known rows
      // from local cache first, server delta replaces them;
      // skeleton only when truly empty. Heavy warm-up (filter
      // options, attendance gate) defers past first frame.
      unawaited(
        _api
            .tenantOrigin()
            .then((origin) {
              if (mounted) setState(() => _mediaOrigin = origin);
            })
            .catchError((_) {}),
      );
      unawaited(_resolveMyProfile());
      unawaited(_paintCachedList());
      unawaited(_loadList());
      unawaited(_loadOverview());
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted) return;
        unawaited(_preloadFilterOptions());
        unawaited(_probeAttendanceGate());
      });
      WidgetsBinding.instance.addObserver(this);
      // Sends tapped before a background kill/relaunch retry now.
      unawaited(_restorePendingSends());
      // Connectivity regain is a retry + reconnect trigger, like
      // Messenger: no waiting for the user to tap the failed bubble.
      if (getIt.isRegistered<ConnectivityService>()) {
        _connectivitySub = getIt<ConnectivityService>().online.listen((online) {
          if (!mounted || !online) return;
          _realtime?.reconnectNow();
          _retryPendingSends();
          // Delta sync on regain: cached content already paints;
          // refresh list/counts/open thread in place (no blank).
          unawaited(_loadList());
          unawaited(_loadOverview());
          final open = _open;
          if (open != null) unawaited(_loadThread(open));
        });
      }
      final realtime = _realtime;
      if (realtime != null) {
        _linkState = realtime.connected
            ? InboxLinkState.live
            : InboxLinkState.reconnecting;
        if (!realtime.connected) _armLinkTimer();
        realtime.acquire();
        _eventSub = realtime.events.listen(_onRealtimeEvent);
        _connectionSub = realtime.connectionChanges.listen((connected) {
          if (!mounted) return;
          if (connected) {
            _linkTimer?.cancel();
            setState(() => _linkState = InboxLinkState.live);
          } else {
            // A disconnect while backgrounded is the OS freezing
            // the socket, not "offline" — the return trip shows
            // reconnecting until the rebuilt socket proves itself.
            setState(
              () => _linkState = inboxLinkStateOnDisconnect(
                appResumed: _appResumed,
              ),
            );
          }
          if (connected) {
            // The server-side joined conversation dies with the
            // old socket: without re-joining, thread deltas
            // (messages, typing, settle patches) silently stop
            // after any reconnect until the thread is reopened.
            final open = _open;
            if (open != null) realtime.joinConversation(open.id);
          }
          // Reconnect heal: one list + open-thread reload covers
          // events missed while disconnected (never per message).
          if (connected && _wasLive) {
            unawaited(_loadList());
            final open = _open;
            if (open != null) unawaited(_loadThread(open));
          }
          if (connected) {
            _wasLive = true;
            _retryPendingSends();
          }
        });
        // Viewer-lock heartbeat (web parity, 15s vs 45s server
        // TTL): without it the lock expired while the thread was
        // open and presence lied to other staff.
        _presenceHeartbeat = Timer.periodic(const Duration(seconds: 15), (_) {
          if (mounted && _open != null) realtime.heartbeat();
        });
      }
    } else if (widget.loadingDuration == Duration.zero) {
      _loading = false;
    } else {
      Timer(widget.loadingDuration, () {
        if (mounted) setState(() => _loading = false);
      });
    }
  }

  /// Reconnecting must not spin forever: if the socket has not
  /// proven itself shortly after resume/connect, offline is truth.
  void _armLinkTimer() {
    _linkTimer?.cancel();
    _linkTimer = Timer(const Duration(seconds: 8), () {
      if (!mounted || _linkState != InboxLinkState.reconnecting) return;
      if (!(_realtime?.connected ?? false)) {
        setState(() => _linkState = InboxLinkState.offline);
      }
    });
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (!_real) return;
    switch (state) {
      case AppLifecycleState.resumed:
        final backgroundedAt = _backgroundedAt;
        _backgroundedAt = null;
        _appResumed = true;
        final away = backgroundedAt == null
            ? Duration.zero
            : DateTime.now().difference(backgroundedAt);
        final realtime = _realtime;
        if (realtime != null) {
          final action = inboxReconnectAction(
            connected: realtime.connected,
            backgroundDuration: away,
          );
          if (action != InboxReconnectAction.none) {
            // Amber reconnecting, never a red offline flash for
            // merely switching apps (Boss 2026-12-30).
            setState(() => _linkState = InboxLinkState.reconnecting);
            _armLinkTimer();
            realtime.reconnectNow(
              force: action == InboxReconnectAction.forceReconnect,
            );
          }
          realtime.heartbeat();
        }
        // Whatever was tapped before leaving finishes now; heal
        // anything missed while away.
        if (_pendingSends.isEmpty) unawaited(_restorePendingSends());
        _retryPendingSends();
        if (away >= const Duration(seconds: 2) || !_live) {
          unawaited(_loadList());
          final open = _open;
          if (open != null) unawaited(_loadThread(open));
          _armQueuedPoll();
        }
      case AppLifecycleState.inactive:
      case AppLifecycleState.hidden:
      case AppLifecycleState.paused:
        if (_appResumed) {
          _appResumed = false;
          _backgroundedAt = DateTime.now();
        }
      // Link state deliberately untouched: backgrounding is not
      // going offline, and in-flight sends keep running under
      // the dataSync foreground service / persisted outbox.
      case AppLifecycleState.detached:
        break;
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _linkTimer?.cancel();
    _restoreTimer?.cancel();
    _connectivitySub?.cancel();
    for (final timer in _retryTimers.values) {
      timer.cancel();
    }
    // Clear the map too: cancelled timers left in it made every
    // later _syncBackgroundService() believe a retry was still
    // armed, so the foreground service was never stopped after
    // dispose (stranded notification, dataSync quota burn).
    _retryTimers.clear();
    // Pending entries stay persisted for the next mount/relaunch.
    // An in-flight send keeps the service until its finally sync
    // stops it; with nothing in flight there is nothing left to
    // protect — the persisted outbox retries on next mount.
    if (_inFlightSends.isEmpty) {
      InboxBackgroundSend.stop();
    }
    _eventSub?.cancel();
    _connectionSub?.cancel();
    _realtime?.leaveConversation();
    _realtime?.release();
    _searchDebounce?.cancel();
    _typingStop?.cancel();
    _queuedPoll?.cancel();
    _presenceHeartbeat?.cancel();
    for (final timer in _typingExpiry.values) {
      timer.cancel();
    }
    _recordTicker?.cancel();
    unawaited(_recorderInstance?.dispose() ?? Future<void>.value());
    unawaited(_amplitudeSub?.cancel());
    unawaited(_positionSub?.cancel());
    unawaited(_durationSub?.cancel());
    unawaited(_completeSub?.cancel());
    unawaited(_player.dispose());
    _composer.dispose();
    _composerRevision.dispose();
    _threadScroll.dispose();
    _listScroll.dispose();
    super.dispose();
  }

  // ---- Real data loading (Phase 2) --------------------------------------

  Future<void> _loadOverview() async {
    try {
      final overview = await _repo!.overview();
      if (!mounted) return;
      setState(() => _overview = overview);
      final orgKey = await _resolveOrgKey();
      unawaited(InboxCache.saveOverview(orgKey, overview));
    } catch (_) {
      // Counts fall back to loaded rows; the list itself reports
      // its own error state.
    }
  }

  String _orgSlug = '';

  Future<void> _paintCachedList() async {
    final getIt = GetIt.instance;
    if (getIt.isRegistered<SessionStore>()) {
      final org = await getIt<SessionStore>().getActiveOrg();
      _orgSlug = org?.slug ?? '';
      if (_orgKey.isEmpty) {
        _orgKey = (org?.id.isNotEmpty ?? false) ? org!.id : _orgSlug;
      }
    }
    if (_orgKey.isEmpty && _orgSlug.isEmpty) return;
    final results = await Future.wait<Object?>(<Future<Object?>>[
      InboxCache.loadList(_orgKey, orgSlug: _orgSlug),
      InboxCache.loadOverview(_orgKey),
    ]);
    if (!mounted) return;
    final cached = results[0] as List<InboxConversation>;
    final counts = results[1] as InboxOverviewCounts?;
    setState(() {
      if (counts != null && _overview == null) _overview = counts;
      if (cached.isNotEmpty && _conversations.isEmpty) {
        _conversations = cached;
        _loading = false;
        _stale = true; // labelled until server delta lands
      }
    });
  }

  /// Warm the profile-grid thumbnails (newest 6, server `w=320`
  /// variant, disk cache) as soon as a thread's messages land,
  /// so opening the customer profile paints photos instantly
  /// instead of downloading full-size images on tap.
  void _prefetchProfileMedia(List<InboxMessage> messages) {
    final preview = profileMediaPreview(collectChatMedia(messages));
    InboxThumbCache.prefetch(
      <String>[
        for (final item in preview)
          if (!item.isVideo)
            thumbnailUrl(resolveMediaUrl(item.url, _mediaOrigin) ?? ''),
      ].where((url) => url.isNotEmpty),
    );
  }

  /// After the first server page: prefetch the threads staff are
  /// likeliest to open (unread/mine first, top 5) + precache
  /// their profile pics, so tap-to-thread paints instantly.
  void _warmUp(List<InboxConversation> rows) {
    if (!_real || !mounted) return;
    final ranked = List<InboxConversation>.of(rows)
      ..sort((a, b) {
        int score(InboxConversation c) =>
            (c.unread > 0 ? 2 : 0) + (_isMine(c) ? 1 : 0);
        return score(b).compareTo(score(a));
      });
    for (final c in ranked.take(12)) {
      final url = resolveMediaUrl(
        c.customerProfilePictureUrl ?? c.avatarUrl,
        _mediaOrigin,
      );
      if (url != null && url.isNotEmpty) {
        InboxThumbCache.prefetch(<String>[url]);
      }
    }
    for (final c in ranked.take(5)) {
      if (_messages[c.id]?.isNotEmpty ?? false) continue;
      unawaited(
        _repo!
            .thread(c.id)
            .then((page) {
              if (mounted && (_messages[c.id]?.isEmpty ?? true)) {
                _messages[c.id] = page.messages;
                _prefetchProfileMedia(page.messages);
                unawaited(
                  _resolveOrgKey().then(
                    (orgKey) =>
                        InboxCache.saveThread(orgKey, c.id, page.messages),
                  ),
                );
              }
            })
            .catchError((_) {}),
      );
    }
  }

  /// Fire-and-forget at page open: the filter sheet must open
  /// same-frame on tap, never after three sequential fetches
  /// (the old sheet awaited accounts+staff+tags before showing —
  /// late response, and every extra tap stacked another sheet).
  Future<void> _preloadFilterOptions() async {
    final repo = _repo;
    if (repo == null) return;
    final results = await Future.wait<Object?>(<Future<Object?>>[
      repo.accountOptions().catchError(
        (_) =>
            const <
              ({String id, bool isEntity, String label, String channel})
            >[],
      ),
      repo.staffOptions().catchError(
        (_) =>
            const <
              ({String id, String name, String? email, String? imageUrl})
            >[],
      ),
      repo
          .tags()
          .then((tags) => tags.map((t) => t.name).toList(growable: false))
          .catchError((_) => const <String>[]),
    ]);
    if (!mounted) return;
    setState(() {
      _accountOptions =
          results[0]
              as List<
                ({String id, bool isEntity, String label, String channel})
              >;
      _staffOptions =
          results[1]
              as List<
                ({String id, String name, String? email, String? imageUrl})
              >;
      _tagOptions = results[2] as List<String>;
    });
  }

  /// Attendance gate: only mount the clock when the tenant
  /// package carries `admin_hr` (standing Boss rule). The pill
  /// probes linked-employee/appAllowed itself.
  Future<void> _probeAttendanceGate() async {
    final getIt = GetIt.instance;
    if (!getIt.isRegistered<AttendanceApi>() ||
        !getIt.isRegistered<ModuleAccessApi>()) {
      return;
    }
    try {
      final access = await getIt<ModuleAccessApi>().loadAccess();
      if (!mounted) return;
      if (access.hasFeature('admin_hr')) {
        setState(() {
          _attendanceApi = getIt<AttendanceApi>();
          _hrEntitled = true;
        });
      }
    } catch (_) {
      // No entitlement proof = no clock; Live pill stays.
    }
  }

  Future<void> _loadList({bool more = false}) async {
    if (!_real) return;
    final seq = more ? _loadSeq : ++_loadSeq;
    if (more) {
      if (_loadingMore || _nextCursor == null) return;
      setState(() => _loadingMore = true);
    } else {
      setState(() {
        _loading = _conversations.isEmpty;
        _listError = false;
      });
    }
    try {
      final page = await _repo!.listPageToggles(
        toggles: _toggles,
        channel: _channel,
        search: _query,
        cursor: more ? _nextCursor : null,
        extra: _extraFilters,
      );
      if (!mounted || seq != _loadSeq) return;
      // Identity heal merge: a server row carrying a generic
      // name / no photo must never erase the real name/photo
      // already on screen or in the offline cache (Boss
      // 2027-01-01: existing name/photo disappeared).
      final previousById = <String, InboxConversation>{
        for (final c in _conversations) c.id: c,
      };
      final healedRows = <InboxConversation>[
        for (final row in page.rows)
          row.mergeIdentityFrom(previousById[row.id]),
      ];
      setState(() {
        // Pagination dedupe: cursor pages can overlap rows a
        // realtime delta already moved in — never show a chat
        // twice.
        if (more) {
          final known = _conversations.map((c) => c.id).toSet();
          _conversations = <InboxConversation>[
            ..._conversations,
            for (final row in healedRows)
              if (known.add(row.id)) row,
          ];
        } else {
          final known = <String>{};
          _conversations = <InboxConversation>[
            for (final row in healedRows)
              if (known.add(row.id)) row,
          ];
        }
        _nextCursor = page.nextCursor;
        if (!more) {
          _listTotal = page.total;
          // Only the unfiltered first page is the offline list;
          // a filtered/search page must never overwrite it.
          if (_toggles.isAll &&
              _channel == null &&
              _query.trim().isEmpty &&
              _extraFilters.isEmpty) {
            unawaited(
              _resolveOrgKey().then(
                (orgKey) => InboxCache.saveList(orgKey, healedRows),
              ),
            );
          }
          WidgetsBinding.instance.addPostFrameCallback(
            (_) => _warmUp(healedRows),
          );
        }
        _loading = false;
        _loadingMore = false;
        _listError = false;
        _stale = false;
      });
    } on OfflineException {
      if (!mounted || seq != _loadSeq) return;
      // Online-first: last-good rows stay, labelled stale.
      setState(() {
        _loading = false;
        _loadingMore = false;
        _stale = _conversations.isNotEmpty;
        _listError = _conversations.isEmpty;
      });
    } catch (_) {
      if (!mounted || seq != _loadSeq) return;
      setState(() {
        _loading = false;
        _loadingMore = false;
        _listError = _conversations.isEmpty;
        _stale = _conversations.isNotEmpty;
      });
    }
  }

  void _reloadForFilter() {
    if (!_real) return;
    _nextCursor = null;
    unawaited(_loadList());
    unawaited(_loadOverview());
  }

  Future<void> _loadThread(InboxConversation c) async {
    if (!_real) return;
    setState(() {
      _threadLoading = (_messages[c.id] ?? const <InboxMessage>[]).isEmpty;
      _threadError = false;
    });
    // Cache-first: a previously opened thread paints from
    // SQLite immediately (offline/slow network included);
    // the network page then replaces it in place.
    if ((_messages[c.id] ?? const <InboxMessage>[]).isEmpty) {
      unawaited(
        _resolveOrgKey()
            .then((orgKey) => InboxCache.loadThread(orgKey, c.id))
            .then((cached) {
              if (!mounted || cached.isEmpty) return;
              if ((_messages[c.id] ?? const <InboxMessage>[]).isNotEmpty) {
                return;
              }
              setState(() {
                _messages[c.id] = cached;
                _threadLoading = false;
                _stale = true;
              });
              _prefetchProfileMedia(cached);
            })
            .catchError((_) {}),
      );
    }
    try {
      final page = await _repo!.thread(c.id);
      if (!mounted || _openId != c.id) return;
      setState(() {
        // Keep optimistic rows the server has not echoed yet —
        // sending AND failed (a failed bubble whose send never
        // reached the server must survive leaving/re-entering,
        // with its retry key). Server rows dedupe by
        // clientMessageId; the customer read watermark marks
        // seen truthfully on load, not only on a live event.
        final pending = (_messages[c.id] ?? const <InboxMessage>[])
            .where(
              (m) =>
                  (m.status == InboxMessageStatus.sending ||
                      m.status == InboxMessageStatus.failed) &&
                  m.clientMessageId != null &&
                  !page.messages.any(
                    (server) => server.clientMessageId == m.clientMessageId,
                  ),
            )
            .toList(growable: false);
        _messages[c.id] = dedupeThreadMessages(
          applyReadWatermark(<InboxMessage>[
            ...page.messages,
            ...pending,
          ], page.conversation.customerReadThroughAt),
        );
        _threadTotal = page.messageCount;
        _olderCursor = page.messages.isEmpty ? null : page.messages.first.id;
        _threadLoading = false;
        _stale = false;
      });
      _prefetchProfileMedia(_messages[c.id] ?? const <InboxMessage>[]);
      unawaited(
        _resolveOrgKey().then(
          (orgKey) => InboxCache.saveThread(
            orgKey,
            c.id,
            _messages[c.id] ?? const <InboxMessage>[],
          ),
        ),
      );
      _update(page.conversation.copyWith(unread: 0));
      _armQueuedPoll();
    } on OfflineException {
      if (!mounted || _openId != c.id) return;
      setState(() {
        _threadLoading = false;
        _stale = true;
        _threadError = (_messages[c.id] ?? const <InboxMessage>[]).isEmpty;
      });
    } catch (_) {
      if (!mounted || _openId != c.id) return;
      setState(() {
        _threadLoading = false;
        _threadError = (_messages[c.id] ?? const <InboxMessage>[]).isEmpty;
      });
    }
  }

  /// QUEUED heal (Boss round-6): the worker now publishes the
  /// SENT/FAILED settle patch over realtime (Redis bridge), so
  /// the tick normally clears instantly; this 5s refetch is only
  /// the heal for a missed patch (socket down, bridge down).
  /// After 90s surface stuck as failed+retry (tap re-sends the
  /// same clientMessageId, server re-enqueues).
  int _queuedPollTicks = 0;

  void _armQueuedPoll() {
    _queuedPoll?.cancel();
    _queuedPollTicks = 0;
    if (!_real) return;
    _queuedPoll = Timer.periodic(const Duration(seconds: 5), (_) {
      if (!mounted) return;
      final open = _open;
      if (open == null) return;
      final thread = _messages[open.id] ?? const <InboxMessage>[];
      final sending = thread
          .where((m) => m.status == InboxMessageStatus.sending)
          .toList();
      if (sending.isEmpty) {
        // Heal for a missed DELIVERED/READ webhook patch: a
        // recent sent/delivered bubble refetches at 30s cadence
        // (never the 5s sending cadence) for up to 30 minutes,
        // so ticks settle in-thread even if realtime dropped
        // the event. Seen/failed/old bubbles stop the poll.
        final now = DateTime.now().toUtc();
        final awaitingReceipt = thread.any(
          (m) =>
              !m.fromCustomer &&
              (m.status == InboxMessageStatus.sent ||
                  m.status == InboxMessageStatus.delivered) &&
              m.createdAt != null &&
              now.difference(m.createdAt!).inMinutes < 30,
        );
        if (!awaitingReceipt) {
          _queuedPoll?.cancel();
          return;
        }
        if (++_queuedPollTicks % 6 == 0) unawaited(_loadThread(open));
        return;
      }
      final now = DateTime.now().toUtc();
      var changed = false;
      final next = thread.map((m) {
        if (m.status == InboxMessageStatus.sending &&
            !_pendingSends.containsKey(m.clientMessageId) &&
            m.createdAt != null &&
            now.difference(m.createdAt!).inSeconds >= 90) {
          changed = true;
          return m.copyWith(
            status: InboxMessageStatus.failed,
            lastError: context.strings.inboxSendStuck,
          );
        }
        return m;
      }).toList();
      if (changed) setState(() => _messages[open.id] = next);
      unawaited(_loadThread(open));
    });
  }

  Future<void> _loadOlder(InboxConversation c) async {
    if (!_real || _loadingOlder || _olderCursor == null) return;
    setState(() => _loadingOlder = true);
    try {
      final page = await _repo!.olderMessages(c.id, cursor: _olderCursor!);
      if (!mounted || _openId != c.id) return;
      setState(() {
        final existing = _messages[c.id] ?? const <InboxMessage>[];
        _messages[c.id] = dedupeThreadMessages(<InboxMessage>[
          ...page.messages,
          ...existing,
        ]);
        _olderCursor = page.nextCursor;
        _loadingOlder = false;
      });
    } catch (_) {
      if (mounted) setState(() => _loadingOlder = false);
    }
  }

  Future<void> _loadSavedReplies(InboxConversation c) async {
    if (!_real) return;
    try {
      final replies = await _repo!.savedReplies(c.channel);
      if (mounted && _openId == c.id) {
        setState(() => _savedReplies = replies);
      }
    } catch (_) {
      // Saved replies are an accelerator; absence hides the list.
    }
  }

  // ---- Realtime deltas ----------------------------------------------------

  /// Re-apply the customer read watermark after any settle: a
  /// message that was QUEUED when inbox.read arrived settles to
  /// SENT afterwards and must still become seen — the watermark
  /// event alone never re-fires for it.
  List<InboxMessage> _withWatermark(
    String conversationId,
    List<InboxMessage> thread,
  ) {
    for (final c in _conversations) {
      if (c.id == conversationId) {
        return applyReadWatermark(thread, c.customerReadThroughAt);
      }
    }
    return thread;
  }

  void _onRealtimeEvent(InboxRealtimeEvent event) {
    if (!mounted) return;
    final conversationId = event.conversationId;
    switch (event.name) {
      case 'inbox.message':
        final message = event.message;
        if (message == null || conversationId == null) return;
        setState(() {
          final thread = _messages[conversationId];
          if (thread != null) {
            _messages[conversationId] = _withWatermark(
              conversationId,
              applyMessageDelta(thread, message),
            );
          }
          final next = applyListDelta(
            _conversations,
            conversationId: conversationId,
            message: message,
            threadOpen: _openId == conversationId,
          );
          if (next != null) _conversations = next;
        });
        if (!_conversations.any((c) => c.id == conversationId)) {
          unawaited(_fetchSingleConversation(conversationId));
        }
        if (_openId == conversationId && message.fromCustomer) {
          _realtime?.emitRead(conversationId);
        }
      case 'inbox.typing':
        if (conversationId == null || event.actor == 'admin') return;
        final typing = event.typing ?? true;
        _setTyping(conversationId, typing);
        _typingExpiry[conversationId]?.cancel();
        if (typing) {
          _typingExpiry[conversationId] = Timer(
            const Duration(seconds: 4),
            () => _setTyping(conversationId, false),
          );
        }
      case 'inbox.read':
        if (conversationId == null) return;
        setState(() {
          final thread = _messages[conversationId];
          if (thread != null) {
            _messages[conversationId] = applyReadWatermark(
              thread,
              event.readThrough,
            );
          }
          _conversations = <InboxConversation>[
            for (final c in _conversations)
              c.id == conversationId
                  ? c.copyWith(customerReadThroughAt: event.readThrough)
                  : c,
          ];
        });
      case 'inbox.reaction' || 'inbox.message-updated':
        if (conversationId == null) return;
        setState(() {
          final thread = _messages[conversationId];
          if (thread == null) return;
          // Delivery status updates (QUEUED -> SENT/FAILED) arrive
          // here carrying the full message; ignoring its status
          // left fake ticks on undelivered replies (round-5).
          if (event.message != null) {
            _messages[conversationId] = _withWatermark(
              conversationId,
              applyMessageDelta(thread, event.message!),
            );
          } else if (event.messageId != null) {
            final patched = applyMessagePatch(
              thread,
              messageId: event.messageId!,
              reactions: event.reactions,
              body: event.body,
              deleted: event.deleted,
              status: event.status,
              lastError: event.lastError,
            );
            _messages[conversationId] = _withWatermark(conversationId, patched);
            // Identical list = no row matched (settle patch beat
            // the send ack; optimistic id still local). Heal
            // from the server instead of dropping the tick.
            if (identical(patched, thread) &&
                event.status != null &&
                _openId == conversationId) {
              final open = _open;
              if (open != null) {
                WidgetsBinding.instance.addPostFrameCallback((_) {
                  if (mounted) unawaited(_loadThread(open));
                });
              }
            }
          }
        });
      case 'inbox.updated':
        if (conversationId == null) return;
        if (event.message != null) {
          _onRealtimeEvent(
            InboxRealtimeEvent(
              name: 'inbox.message',
              conversationId: conversationId,
              message: event.message,
            ),
          );
        } else {
          // Status/assignment patch without fields: refresh that
          // one row only.
          unawaited(_fetchSingleConversation(conversationId));
        }
      default:
        // presence / viewer-request / viewer-evicted: no UI yet
        // (viewer lock is a later phase; never faked).
        return;
    }
  }

  void _setTyping(String conversationId, bool typing) {
    if (!mounted) return;
    setState(() {
      _conversations = <InboxConversation>[
        for (final c in _conversations)
          c.id == conversationId ? c.copyWith(typing: typing) : c,
      ];
    });
  }

  Future<void> _fetchSingleConversation(String id) async {
    try {
      final json = await _api.conversation(id);
      if (!mounted) return;
      final previous = _conversations.where((c) => c.id == id).firstOrNull;
      final row = conversationFromJson(json).mergeIdentityFrom(previous);
      setState(() {
        final index = _conversations.indexWhere((c) => c.id == id);
        if (index == -1) {
          if (_channel == null || _channel == row.channel) {
            _conversations = <InboxConversation>[row, ..._conversations];
          }
        } else {
          var replaced = false;
          _conversations = <InboxConversation>[
            for (final c in _conversations)
              if (c.id != id) c else if (!replaced && (replaced = true)) row,
          ];
        }
      });
    } catch (_) {
      // Next list reload heals it.
    }
  }

  InboxConversation? get _open {
    for (final c in _conversations) {
      if (c.id == _openId) return c;
    }
    return null;
  }

  void _update(InboxConversation next) {
    setState(() {
      _conversations = <InboxConversation>[
        for (final c in _conversations)
          c.id == next.id ? next.mergeIdentityFrom(c) : c,
      ];
    });
  }

  void _openConversation(InboxConversation c, {required bool mobile}) {
    if (_openId != null) _drafts[_openId!] = _composer.text;
    setState(() {
      _openId = c.id;
      _mobileThread = mobile;
      _replyTo = null;
      _composer.text = _drafts[c.id] ?? '';
    });
    if (c.unread > 0) _update(c.copyWith(unread: 0));
    if (_real) {
      _realtime?.joinConversation(c.id);
      _realtime?.emitRead(c.id);
      unawaited(_loadThread(c));
      unawaited(_loadSavedReplies(c));
      if (c.unread > 0) {
        unawaited(
          _api
              .updateConversation(c.id, const {'markRead': true})
              .catchError((Object _) => <String, dynamic>{}),
        );
      }
    }
  }

  Future<void> _resolveMyProfile() async {
    final profile = await _repo?.myProfile();
    if (!mounted || profile == null) return;
    setState(() {
      _myProfileId = profile.id;
      _myName = profile.name ?? _myName;
      _myEmail = profile.email ?? _myEmail;
      _myImageUrl = profile.imageUrl ?? _myImageUrl;
    });
  }

  bool _isMine(InboxConversation c) =>
      _real ? (c.isMineId(_myProfileId) || c.isMineId(_myUserId)) : c.isMine;

  /// Other-staff assignee identity: list rows often carry only
  /// assigneeId, so join staffOptions by id for name/email/photo
  /// instead of showing a generic marker for a known colleague.
  ({String id, String name, String? email, String? imageUrl})? _assigneeStaff(
    InboxConversation c,
  ) {
    final id = c.assigneeId;
    if (id == null || id.isEmpty) return null;
    for (final staff
        in _staffOptions ??
            const <
              ({String id, String name, String? email, String? imageUrl})
            >[]) {
      if (staff.id == id) return staff;
    }
    return null;
  }

  /// Profile id for writes, resolving first if the probe has not
  /// landed yet; central id only as last resort (server also
  /// canonicalises it now).
  Future<String?> _assignableMyId() async {
    if (_myProfileId == null) await _resolveMyProfile();
    return _myProfileId ?? _myUserId;
  }

  void _assignToMe(InboxConversation c) {
    final strings = context.strings;
    if (!_real) {
      _update(c.copyWith(assigneeName: InboxMe.name));
      _undoSnack(strings.inboxAssigned, () => _update(c));
      return;
    }
    final previous = c;
    unawaited(() async {
      final myId = await _assignableMyId();
      if (!mounted) return;
      if (myId == null || myId.isEmpty) {
        _snack(strings.inboxLoadFailed);
        return;
      }
      _update(
        c.copyWith(
          assigneeId: myId,
          assigneeName: _myName,
          assigneeEmail: _myEmail,
          assigneeImageUrl: _myImageUrl,
        ),
      );
      try {
        await _api.updateConversation(c.id, {'assignedToUserId': myId});
        if (!mounted) return;
        // Undo restores the previous assignee through the same real
        // PATCH route (null unassigns) — Boss swipe-guard rule.
        _undoSnack(strings.inboxAssigned, () {
          _update(previous);
          unawaited(
            _api
                .updateConversation(c.id, {
                  'assignedToUserId': previous.assigneeId,
                })
                .catchError((Object _) => <String, dynamic>{}),
          );
        });
      } catch (_) {
        if (!mounted) return;
        _update(previous);
        _snack(strings.inboxLoadFailed);
      }
    }());
  }

  void _undoSnack(String message, VoidCallback onUndo) {
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text(message),
          duration: const Duration(seconds: 5),
          action: SnackBarAction(
            label: context.strings.inboxUndo,
            onPressed: onUndo,
          ),
        ),
      );
  }

  Future<bool> _confirmResolve(InboxConversation c) async {
    final strings = context.strings;
    final ok = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: Text(strings.inboxResolve),
        content: Text(c.customerName),
        actions: <Widget>[
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: Text(strings.cancel),
          ),
          FilledButton(
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: Text(strings.inboxResolve),
          ),
        ],
      ),
    );
    if (ok == true && mounted) {
      _update(c.copyWith(resolved: true, unread: 0, status: 'RESOLVED'));
      if (_openId == c.id) {
        setState(() {
          _openId = null;
          _mobileThread = false;
        });
        _realtime?.leaveConversation();
      }
      if (_real) {
        try {
          await _api.updateConversation(c.id, const {'status': 'RESOLVED'});
        } catch (_) {
          if (mounted) {
            _update(c);
            _snack(strings.inboxLoadFailed);
          }
          return false;
        }
      }
      if (mounted) {
        // Undo reopens (status OPEN) — clear way back besides the
        // Resolved status filter. Inbound messages also auto-reopen
        // server-side (intake upsert sets status='OPEN').
        _undoSnack(strings.inboxResolved, () {
          _update(c);
          if (_real) {
            unawaited(
              _api
                  .updateConversation(c.id, const {'status': 'OPEN'})
                  .catchError((Object _) => <String, dynamic>{}),
            );
          }
        });
      }
    }
    return false; // Row removal is state-driven, never dismiss-driven.
  }

  void _snack(String message) {
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(content: Text(message), duration: const Duration(seconds: 2)),
      );
  }

  bool _windowBlockedSnack(InboxConversation c) {
    if (!_real || !c.windowBlocked) return false;
    _snack(
      c.messagingWindow == 'template_only'
          ? context.strings.inboxWindowTemplate
          : context.strings.inboxWindowClosed,
    );
    return true;
  }

  void _send() {
    if (!_canSend) return;
    final open = _open;
    if (open != null && _windowBlockedSnack(open)) return;
    final text = _composer.text.trim();
    if (open == null || text.isEmpty) return;
    final replyTo = _replyTo;
    if (!_real) {
      final message = InboxMessage(
        id: 'local-${_sendSeq++}',
        conversationId: open.id,
        body: text,
        fromCustomer: false,
        timeLabel: 'now',
        status: InboxMessageStatus.sending,
        quote: replyTo?.body,
      );
      setState(() {
        _messages[open.id] = <InboxMessage>[...?_messages[open.id], message];
        _composer.clear();
        _drafts.remove(open.id);
        _replyTo = null;
      });
      _update(open.copyWith(preview: text, waitingMinutes: 0));
      Timer(const Duration(milliseconds: 450), () {
        if (!mounted) return;
        setState(() {
          _messages[open.id] = <InboxMessage>[
            for (final m in _messages[open.id] ?? const <InboxMessage>[])
              m.id == message.id
                  ? m.copyWith(status: InboxMessageStatus.seen)
                  : m,
          ];
        });
      });
      return;
    }
    // Real send: optimistic bubble in the same frame, socket ack
    // first, HTTP fallback with the SAME idempotency key.
    final clientMessageId =
        'app-${DateTime.now().microsecondsSinceEpoch}-${_sendSeq++}';
    final optimistic = InboxMessage(
      id: 'optimistic:$clientMessageId',
      conversationId: open.id,
      body: text,
      fromCustomer: false,
      timeLabel: formatMessageTime(DateTime.now()),
      createdAt: DateTime.now().toUtc(),
      status: InboxMessageStatus.sending,
      quote: replyTo?.body,
      replyToMessageId: replyTo?.id,
      clientMessageId: clientMessageId,
    );
    setState(() {
      _messages[open.id] = <InboxMessage>[...?_messages[open.id], optimistic];
      _composer.clear();
      _drafts.remove(open.id);
      _replyTo = null;
    });
    _update(open.copyWith(preview: text, waitingMinutes: 0));
    _stopTyping();
    unawaited(_deliver(optimistic));
  }

  /// Resolve the org scope for the send outbox (id preferred,
  /// slug fallback — same tenant scoping as the list cache).
  Future<String> _resolveOrgKey() async {
    if (_orgKey.isNotEmpty) return _orgKey;
    final getIt = GetIt.instance;
    if (getIt.isRegistered<SessionStore>()) {
      final org = await getIt<SessionStore>().getActiveOrg();
      _orgSlug = org?.slug ?? _orgSlug;
      _orgKey = (org?.id.isNotEmpty ?? false) ? org!.id : _orgSlug;
    }
    return _orgKey;
  }

  InboxMessage _optimisticFromPending(PendingInboxSend pending) {
    final attachment = pending.attachment;
    final kind =
        attachment?['kind'] as String? ??
        ((pending.uploadMimeType ?? '').startsWith('audio/')
            ? 'voice'
            : (pending.uploadMimeType ?? '').startsWith('image/')
            ? 'image'
            : (pending.uploadMimeType ?? '').startsWith('video/')
            ? 'video'
            : pending.uploadFilePath != null
            ? 'file'
            : null);
    return InboxMessage(
      id: 'optimistic:${pending.clientMessageId}',
      conversationId: pending.conversationId,
      body: pending.body,
      fromCustomer: false,
      isNote: pending.internalNote,
      timeLabel: formatMessageTime(
        DateTime.fromMillisecondsSinceEpoch(pending.createdAtMs),
      ),
      createdAt: DateTime.fromMillisecondsSinceEpoch(
        pending.createdAtMs,
        isUtc: true,
      ),
      status: InboxMessageStatus.sending,
      replyToMessageId: pending.replyToMessageId,
      clientMessageId: pending.clientMessageId,
      isImage: kind == 'image',
      isVoice: kind == 'voice',
      voiceSeconds: pending.uploadDurationSeconds ?? 0,
      attachmentUrl:
          attachment?['url'] as String? ??
          (pending.uploadFilePath == null
              ? null
              : 'local:${pending.uploadFilePath}'),
      attachmentKind: kind,
      attachmentName: pending.uploadFilename,
      attachmentMimeType: pending.uploadMimeType,
    );
  }

  /// Relaunch / remount: restore persisted sends as sending
  /// bubbles and deliver them. The server dedupes by
  /// clientMessageId, so a send that actually landed before the
  /// process died settles instead of duplicating.
  int _restoreAttempts = 0;
  Timer? _restoreTimer;

  Future<void> _restorePendingSends() async {
    final orgKey = await _resolveOrgKey();
    if (!mounted) return;
    if (orgKey.isEmpty) {
      // Org scope not resolved yet (cold start race): retry a few
      // times instead of silently never restoring persisted sends
      // until the next relaunch.
      if (_restoreAttempts++ < 5) {
        _restoreTimer?.cancel();
        _restoreTimer = Timer(const Duration(seconds: 2), () {
          if (mounted) unawaited(_restorePendingSends());
        });
      }
      return;
    }
    _restoreAttempts = 0;
    final rows = await _outbox.load(orgKey);
    if (!mounted || rows.isEmpty) return;
    setState(() {
      for (final row in rows) {
        _pendingSends[row.clientMessageId] = row;
        final thread = _messages[row.conversationId] ?? const <InboxMessage>[];
        if (!thread.any((m) => m.clientMessageId == row.clientMessageId)) {
          _messages[row.conversationId] = <InboxMessage>[
            ...thread,
            _optimisticFromPending(row),
          ];
        }
      }
    });
    _retryPendingSends();
  }

  /// Activation retry (resume / reconnect / connectivity / tap):
  /// renew the automatic-attempt window for everything pending
  /// that is not already in flight.
  void _retryPendingSends() {
    if (!_real) return;
    _autoRetryFailed();
    if (_pendingSends.isEmpty) return;
    for (final pending in List<PendingInboxSend>.of(_pendingSends.values)) {
      if (_inFlightSends.contains(pending.clientMessageId)) continue;
      _retryTimers.remove(pending.clientMessageId)?.cancel();
      final renewed = pending.copyWith(attempts: 0);
      _pendingSends[pending.clientMessageId] = renewed;
      final thread =
          _messages[pending.conversationId] ?? const <InboxMessage>[];
      final found = thread.firstWhere(
        (m) => m.clientMessageId == pending.clientMessageId,
        orElse: () => _optimisticFromPending(renewed),
      );
      // An attempts-exhausted bubble shows failed+retry; once an
      // activation retries it, the clock is truthful again.
      final bubble = found.status == InboxMessageStatus.failed
          ? found.copyWith(status: InboxMessageStatus.sending)
          : found;
      if (!identical(bubble, found) && mounted) {
        setState(() {
          _messages[pending.conversationId] = <InboxMessage>[
            for (final m in thread)
              if (m.clientMessageId == pending.clientMessageId) bubble else m,
          ];
        });
      }
      unawaited(_deliver(bubble, pending: renewed));
    }
    _syncBackgroundService();
  }

  /// The dataSync foreground service runs only while a send is
  /// in flight or a backoff retry is armed — it exists so a
  /// tapped send finishes after the user leaves the app, never
  /// as a permanent connection keeper.
  void _syncBackgroundService() {
    if (_inFlightSends.isNotEmpty || _retryTimers.isNotEmpty) {
      if (mounted) {
        InboxBackgroundSend.start(title: context.strings.inboxSendingMessage);
      }
    } else {
      InboxBackgroundSend.stop();
    }
  }

  Future<void> _deliver(
    InboxMessage optimistic, {
    PendingInboxSend? pending,
  }) async {
    final clientMessageId = optimistic.clientMessageId;
    if (clientMessageId == null) return;
    if (_inFlightSends.contains(clientMessageId)) return;
    _inFlightSends.add(clientMessageId);
    // Foreground service FIRST, synchronously in the send tap,
    // before any await: Android 12+ refuses to start it once the
    // user has left the app, which froze tapped sends in the
    // background (Boss 2026-12-30).
    _syncBackgroundService();
    final conversationId = optimistic.conversationId;
    void settle(InboxMessage next) {
      if (!mounted) return;
      setState(() {
        final thread = _messages[conversationId];
        if (thread != null) {
          _messages[conversationId] = _withWatermark(
            conversationId,
            applyMessageDelta(thread, next),
          );
        }
      });
    }

    var entry = pending ?? _pendingSends[clientMessageId];
    try {
      // Persist BEFORE the first attempt: leaving the app, process
      // death or a dead socket can no longer lose a tapped send.
      final orgKey = await _resolveOrgKey();
      entry ??= PendingInboxSend(
        orgKey: orgKey,
        conversationId: conversationId,
        clientMessageId: clientMessageId,
        body: optimistic.body,
        internalNote: optimistic.isNote,
        replyToMessageId: optimistic.replyToMessageId,
        attachment: _pendingAttachments[clientMessageId]?.toJson(),
        createdAtMs:
            optimistic.createdAt?.millisecondsSinceEpoch ??
            DateTime.now().millisecondsSinceEpoch,
      );
      _pendingSends[clientMessageId] = entry;
      await _outbox.upsert(entry);
      _syncBackgroundService();

      // Upload leg first when the attachment is not on the server
      // yet (voice/photo/file). Bytes come from memory on the
      // first attempt, from the persisted copy after a relaunch.
      if (entry.needsUpload) {
        final bytes =
            _pendingUploadBytes[clientMessageId] ??
            await File(entry.uploadFilePath!).readAsBytes();
        final json = await _api.uploadMedia(
          conversationId: conversationId,
          bytes: bytes,
          filename: entry.uploadFilename ?? 'file',
          mimeType: entry.uploadMimeType ?? 'application/octet-stream',
          durationSeconds: entry.uploadDurationSeconds,
        );
        final attachment = attachmentFromUpload(
          json,
          fallbackMimeType: entry.uploadMimeType ?? '',
          fallbackName: entry.uploadFilename ?? 'file',
          fallbackSize: bytes.length,
          fallbackDurationSeconds: entry.uploadDurationSeconds,
        );
        if (attachment == null) {
          throw const FormatException('upload returned no url');
        }
        _pendingAttachments[clientMessageId] = attachment;
        entry = entry.copyWith(attachment: attachment.toJson());
        _pendingSends[clientMessageId] = entry;
        await _outbox.upsert(entry);
      }

      final attachment =
          _pendingAttachments[clientMessageId] ??
          (entry.attachment == null
              ? null
              : InboxAttachment(
                  kind: entry.attachment!['kind'] as String? ?? 'file',
                  url: entry.attachment!['url'] as String? ?? '',
                  mimeType: entry.attachment!['mimeType'] as String?,
                  sizeBytes: (entry.attachment!['sizeBytes'] as num?)?.toInt(),
                  durationSeconds:
                      (entry.attachment!['durationSeconds'] as num?)?.toInt(),
                  name: entry.attachment!['name'] as String?,
                  mediaId: entry.attachment!['mediaId'] as String?,
                ));
      // Socket + HTTP race in parallel, same idempotency key:
      // server dedupes by clientMessageId, first ack wins; slow
      // socket ack (was 3s before HTTP started) no longer delays
      // the tick (Boss 2026-12-29 slow send).
      final completer = Completer<InboxMessage>();
      var legs = 2;
      void offer(InboxMessage? m, Object? error) {
        if (completer.isCompleted) return;
        if (m != null) {
          completer.complete(m);
        } else if (--legs == 0) {
          completer.completeError(error ?? StateError('send failed'));
        }
      }

      unawaited(() async {
        try {
          offer(
            await _realtime?.sendMessage(
              conversationId: conversationId,
              body: optimistic.body,
              internalNote: optimistic.isNote,
              clientMessageId: clientMessageId,
              replyToMessageId: optimistic.replyToMessageId,
              attachment: attachment?.toJson(),
            ),
            null,
          );
        } catch (e) {
          offer(null, e);
        }
      }());
      unawaited(() async {
        try {
          final json = await _api
              .sendMessageHttp(
                conversationId: conversationId,
                body: optimistic.body,
                internalNote: optimistic.isNote,
                clientMessageId: clientMessageId,
                replyToMessageId: optimistic.replyToMessageId,
                attachment: attachment?.toJson(),
              )
              .timeout(const Duration(seconds: 25));
          offer(messageFromJson(json), null);
        } catch (e) {
          offer(null, e);
        }
      }());
      final settled = await completer.future;
      // Server ack: the persisted entry and upload copy retire.
      _pendingSends.remove(clientMessageId);
      _pendingAttachments.remove(clientMessageId);
      _pendingUploadBytes.remove(clientMessageId);
      await _outbox.remove(entry.orgKey, clientMessageId);
      await _outbox.deleteUploadFile(entry.uploadFilePath);
      settle(settled);
      _armQueuedPoll();
    } catch (error) {
      Logger.error('InboxSend', 'send attempt failed', error);
      final current = entry;
      if (current != null && isRetryableInboxSendError(error)) {
        // Not a failed bubble: the clock stays, the entry stays
        // persisted, and the retry fires on backoff — including
        // while backgrounded under the foreground service, then
        // on resume/reconnect after the window. Same key, so a
        // retry after a lost ack never double-sends.
        final attempted = current.copyWith(attempts: current.attempts + 1);
        _pendingSends[clientMessageId] = attempted;
        await _outbox.upsert(attempted);
        if (attempted.attempts < inboxSendMaxAutoAttempts) {
          _retryTimers[clientMessageId]?.cancel();
          _retryTimers[clientMessageId] = Timer(
            inboxSendBackoff(attempted.attempts),
            () {
              _retryTimers.remove(clientMessageId);
              if (!mounted) return;
              unawaited(_deliver(optimistic, pending: attempted));
            },
          );
        } else {
          // Automatic window exhausted: show failed + explicit
          // retry instead of a clock that spins forever. The
          // entry stays persisted; tap/resume renews attempts.
          settle(
            optimistic.copyWith(
              status: InboxMessageStatus.failed,
              lastError: mounted ? context.strings.inboxSendStuck : null,
            ),
          );
        }
      } else {
        // Terminal rejection: retire the entry, failed bubble
        // stays with its idempotency key; tap retries the same
        // key. The server reason is shown, never swallowed.
        _pendingSends.remove(clientMessageId);
        _pendingUploadBytes.remove(clientMessageId);
        if (current != null) {
          await _outbox.remove(current.orgKey, clientMessageId);
          await _outbox.deleteUploadFile(current.uploadFilePath);
        }
        settle(
          optimistic.copyWith(
            status: InboxMessageStatus.failed,
            lastError: error is ApiException ? error.localizedMessage : null,
          ),
        );
        if (mounted && _appResumed) {
          _snack(
            error is ApiException
                ? error.localizedMessage
                : context.strings.inboxSendFailed,
          );
        }
      }
    } finally {
      _inFlightSends.remove(clientMessageId);
      _syncBackgroundService();
    }
  }

  /// Raw provider/server reasons never reach the bubble: map to
  /// the clear localised reason (window / format / disconnected),
  /// else the generic tap-to-retry line. Detail stays in logs.
  String _friendlySendError(String? raw) {
    final strings = context.strings;
    final text = (raw ?? '').toLowerCase();
    if (text.contains('window') ||
        text.contains('human_agent') ||
        text.contains('template_required')) {
      return strings.inboxWindowClosed;
    }
    if (text.contains('unsupported') ||
        text.contains('format') ||
        text.contains('transcode') ||
        text.contains('conversion')) {
      return strings.inboxVoiceFormatUnsupported;
    }
    if (text.contains('disconnected') || text.contains('connection')) {
      return strings.inboxSendFailed;
    }
    return strings.inboxSendFailed;
  }

  bool _failedRetryable(InboxMessage m) {
    if (m.clientMessageId == null) return false;
    final text = (m.lastError ?? '').toLowerCase();
    if (text.contains('window_closed') ||
        text.contains('template_required') ||
        text.contains('disconnected') ||
        text.contains('unsupported') ||
        text.contains('provider_refused')) {
      return false;
    }
    return text.contains('transient') ||
        text.contains('unavailable') ||
        text.contains('timeout') ||
        text.contains('stuck') ||
        text.contains('still not delivered') ||
        text.contains('এখনো পৌঁছায়নি');
  }

  /// System recovered (reconnect/resume/connectivity): retry
  /// retryable FAILED bubbles too, at most once per 30s each —
  /// pending outbox entries already retry via _retryPendingSends.
  void _autoRetryFailed() {
    if (!_real) return;
    final now = DateTime.now();
    for (final thread in _messages.values) {
      for (final m in List<InboxMessage>.of(thread)) {
        if (m.fromCustomer || m.status != InboxMessageStatus.failed) {
          continue;
        }
        if (!_failedRetryable(m)) continue;
        final key = m.clientMessageId ?? m.id;
        final last = _lastAutoRetry[key];
        if (last != null && now.difference(last).inSeconds < 30) continue;
        _lastAutoRetry[key] = now;
        _retrySend(m);
      }
    }
  }

  void _retrySend(InboxMessage failed) {
    // Server-FAILED row with no clientMessageId: there is no
    // server retry/requeue endpoint in the inbox contract, and
    // _deliver keys everything on the cmid — flipping the bubble
    // to "sending" here faked a send that never happened and left
    // a stuck clock. Keep it failed and say so honestly.
    if (failed.clientMessageId == null) {
      _snack(context.strings.inboxRetryUnavailable);
      return;
    }
    // Tap on a pending bubble = retry now: cancel backoff first.
    final cmid = failed.clientMessageId!;
    _retryTimers.remove(cmid)?.cancel();
    // Server-FAILED media retry must resend its attachment, not
    // an empty body (the pending-attachment map retired on ack).
    // ALL attachments retry: the first rides the original bubble,
    // each extra gets its own optimistic bubble + idempotency key
    // (the send contract carries one attachment per message) —
    // previously extras were silently dropped.
    final attachments = failed.effectiveAttachments
        .where((a) => a.url.isNotEmpty && !a.url.startsWith('local:'))
        .toList(growable: false);
    final attachment = attachments.firstOrNull;
    if (attachment != null) {
      _pendingAttachments[cmid] = attachment;
    }
    final retryBody = failed.caption ?? (attachment == null ? failed.body : '');
    failed = failed.copyWith(body: retryBody);
    setState(() {
      final thread = _messages[failed.conversationId];
      if (thread != null) {
        // Direct replace, not applyMessageDelta: status
        // precedence would keep the failed state over the
        // retry's sending clock.
        _messages[failed.conversationId] = <InboxMessage>[
          for (final m in thread)
            if (m.id == failed.id)
              m.copyWith(status: InboxMessageStatus.sending)
            else
              m,
        ];
      }
    });
    _armQueuedPoll();
    final pending = _pendingSends[cmid]?.copyWith(attempts: 0);
    if (pending != null) _pendingSends[cmid] = pending;
    unawaited(_deliver(failed, pending: pending));
    for (var i = 1; i < attachments.length; i++) {
      final extra = attachments[i];
      final extraCmid =
          'app-${DateTime.now().microsecondsSinceEpoch}-${_sendSeq++}';
      _pendingAttachments[extraCmid] = extra;
      final bubble = InboxMessage(
        id: 'optimistic:$extraCmid',
        conversationId: failed.conversationId,
        body: '',
        fromCustomer: false,
        timeLabel: formatMessageTime(DateTime.now()),
        createdAt: DateTime.now().toUtc(),
        status: InboxMessageStatus.sending,
        clientMessageId: extraCmid,
        isImage: extra.isImage,
        isVoice: extra.isVoice,
        voiceSeconds: extra.durationSeconds ?? 0,
        attachmentUrl: extra.url,
        attachmentKind: extra.kind,
        attachmentName: extra.name,
        attachmentMimeType: extra.mimeType,
        attachmentSizeBytes: extra.sizeBytes,
        attachments: <InboxAttachment>[extra],
      );
      setState(() {
        _messages[failed.conversationId] = <InboxMessage>[
          ...?_messages[failed.conversationId],
          bubble,
        ];
      });
      unawaited(_deliver(bubble));
    }
  }

  void _onComposerChanged(String value) {
    final open = _open;
    if (open != null) _drafts[open.id] = value;
    _composerRevision.value++;
    if (!_real || open == null) return;
    if (value.trim().isEmpty) {
      _stopTyping();
      return;
    }
    if (!_typingSent) {
      _typingSent = true;
      _realtime?.emitTyping(true);
      unawaited(_api.typing(open.id, true).catchError((Object _) {}));
    }
    _typingStop?.cancel();
    _typingStop = Timer(const Duration(seconds: 2), _stopTyping);
  }

  void _stopTyping() {
    _typingStop?.cancel();
    if (!_typingSent) return;
    _typingSent = false;
    _realtime?.emitTyping(false);
    final open = _open;
    if (_real && open != null) {
      unawaited(_api.typing(open.id, false).catchError((Object _) {}));
    }
  }

  @override
  Widget build(BuildContext context) {
    // Android back (Boss round-4): conversation -> list, never
    // straight out of the app. Sheets/dialogs/menus are routes
    // above this page and close first; only the list may exit.
    return PopScope(
      canPop: !_mobileThread && !_customerOpen,
      onPopInvokedWithResult: (didPop, result) {
        if (didPop) return;
        setState(() {
          if (_customerOpen) {
            _customerOpen = false;
          } else {
            _mobileThread = false;
            _replyTo = null;
          }
        });
      },
      child: LayoutBuilder(
        builder: (context, constraints) {
          final width = constraints.maxWidth;
          final wide = width >= 900;
          final medium = width >= 700;
          final open = _open;
          if (!medium) {
            return (_mobileThread && open != null)
                ? _thread(open, mobile: true)
                : _list(mobile: true);
          }
          return Row(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: <Widget>[
              SizedBox(width: 360, child: _list(mobile: false)),
              const VerticalDivider(width: 1, thickness: 1),
              Expanded(
                child: open == null
                    ? _emptyThread()
                    : _thread(open, mobile: false),
              ),
              if (wide && _customerOpen && open != null) ...<Widget>[
                const VerticalDivider(width: 1, thickness: 1),
                SizedBox(width: 320, child: _customerPanel(open)),
              ],
            ],
          );
        },
      ),
    );
  }

  // ---- Chat list -------------------------------------------------------

  Widget _list({required bool mobile}) {
    final strings = context.strings;
    final theme = Theme.of(context);
    // Real mode: the server already filtered (queue/channel/search
    // query params). Seed mode filters locally.
    final rows = _real
        ? _conversations
        : InboxFilter.applyCombined(
            _conversations,
            toggles: _toggles,
            channel: _channel,
            query: _query,
          );
    return Scaffold(
      appBar: AppBar(
        toolbarHeight: 52,
        centerTitle: false,
        titleSpacing: 16,
        title: const AppBrandTitle('EcoChat'),
        actions: <Widget>[
          // Performance: visible header entry for every staff
          // member (Boss 2027-01-01: own analytics in own
          // inbox; owner/admin see the team). Hidden otherwise.
          if (_real && GetIt.instance.isRegistered<AuthRepository>())
            FutureBuilder<ActiveOrg?>(
              future: GetIt.instance<AuthRepository>().activeOrg,
              builder: (context, snapshot) {
                if (!inboxCanViewStaffPerformance(
                  widget.permissions,
                  snapshot.data?.role,
                )) {
                  return const SizedBox.shrink();
                }
                return IconButton(
                  tooltip: strings.staffPerfTitle,
                  icon: const Icon(Icons.insights_outlined),
                  onPressed: () => Navigator.of(context).push(
                    MaterialPageRoute<void>(
                      builder: (_) => StaffPerformancePage(api: _api),
                    ),
                  ),
                );
              },
            ),
          IconButton(
            tooltip: strings.inboxFilters,
            icon: Badge(
              isLabelVisible: _activeFilterCount > 0,
              label: Text(strings.numText(_activeFilterCount)),
              child: const Icon(Icons.tune),
            ),
            onPressed: () => unawaited(_filterSheet(strings)),
          ),
          IconButton(
            tooltip: strings.inboxSearchHint,
            icon: Icon(_searchOpen ? Icons.close : Icons.search),
            onPressed: () => setState(() {
              _searchOpen = !_searchOpen;
              if (!_searchOpen && _query.isNotEmpty) {
                _query = '';
                _reloadForFilter();
              }
            }),
          ),
          if (_real) ...<Widget>[
            if (_hrEntitled && _attendanceApi != null)
              AttendancePill(
                api: _attendanceApi!,
                live: _live,
                fallback: const SizedBox.shrink(),
              ),
            _userWidget(strings),
          ] else
            IconButton(
              tooltip: strings.inboxSeedNotice,
              icon: const Icon(Icons.info_outline),
              onPressed: () => _snack(strings.inboxSeedNotice),
            ),
        ],
      ),
      body: Column(
        children: <Widget>[
          if (_searchOpen)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
              child: SizedBox(
                height: 44,
                child: TextField(
                  autofocus: true,
                  onChanged: (value) {
                    // Real mode: server filters; a page setState per
                    // keystroke only rebuilds the list for nothing.
                    if (_real) {
                      _query = value;
                    } else {
                      setState(() => _query = value);
                    }
                    if (_real) {
                      _searchDebounce?.cancel();
                      _searchDebounce = Timer(
                        const Duration(milliseconds: 350),
                        _reloadForFilter,
                      );
                    }
                  },
                  style: const TextStyle(fontSize: 15),
                  decoration: InputDecoration(
                    hintText: strings.inboxSearchHint,
                    hintStyle: TextStyle(
                      fontSize: 14.5,
                      color: theme.colorScheme.onSurfaceVariant,
                    ),
                    prefixIcon: Icon(
                      Icons.search,
                      size: 20,
                      color: theme.colorScheme.onSurfaceVariant,
                    ),
                    isDense: true,
                    filled: true,
                    fillColor: theme.colorScheme.surfaceContainerHighest
                        .withValues(alpha: 0.55),
                    contentPadding: const EdgeInsets.symmetric(vertical: 11),
                    border: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(12),
                      borderSide: BorderSide.none,
                    ),
                    enabledBorder: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(12),
                      borderSide: BorderSide.none,
                    ),
                    focusedBorder: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(12),
                      borderSide: BorderSide(
                        color: theme.colorScheme.primary,
                        width: 1.4,
                      ),
                    ),
                  ),
                ),
              ),
            ),
          _filterChips(strings),
          if (_activeFilterCount > 0) _activeFilterChips(strings),
          if (_stale)
            Material(
              color: theme.colorScheme.errorContainer,
              child: Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: 12,
                  vertical: 6,
                ),
                child: Row(
                  children: <Widget>[
                    const Icon(Icons.cloud_off_outlined, size: 16),
                    const SizedBox(width: 8),
                    Expanded(child: Text(strings.inboxOfflineStale)),
                    TextButton(
                      onPressed: _reloadForFilter,
                      child: Text(strings.inboxRetry),
                    ),
                  ],
                ),
              ),
            ),
          if (_selected.isNotEmpty) _bulkBar(strings),
          Expanded(
            child: _loading
                ? const _InboxSkeleton()
                : _listError
                ? Center(
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        Text(
                          strings.inboxLoadFailed,
                          style: theme.textTheme.bodyMedium,
                        ),
                        const SizedBox(height: 10),
                        FilledButton(
                          onPressed: _reloadForFilter,
                          child: Text(strings.inboxRetry),
                        ),
                      ],
                    ),
                  )
                : rows.isEmpty
                ? Center(
                    child: Text(
                      strings.inboxEmptyFolder,
                      style: theme.textTheme.bodyMedium,
                    ),
                  )
                : RefreshIndicator(
                    onRefresh: () async {
                      if (_real) {
                        await _loadList();
                        await _loadOverview();
                      }
                    },
                    child: ListView.builder(
                      controller: _listScroll,
                      physics: InboxMotion.scrollPhysics,
                      // Pre-build ~10 rows ahead: fling stays ahead of
                      // the frame budget without holding the list.
                      scrollCacheExtent: const ScrollCacheExtent.pixels(720),
                      // Fixed row height = virtualisation without
                      // measuring; the Telegram-smooth shape.
                      itemExtent: 84,
                      itemCount: rows.length + (_loadingMore ? 1 : 0),
                      itemBuilder: (context, index) {
                        if (index >= rows.length) {
                          return const Center(
                            child: SizedBox(
                              width: 22,
                              height: 22,
                              child: CircularProgressIndicator(strokeWidth: 2),
                            ),
                          );
                        }
                        return _row(rows[index], mobile: mobile);
                      },
                    ),
                  ),
          ),
        ],
      ),
    );
  }

  /// Two purposeful rows (Boss UX grouping 2026-12-27):
  /// Row 1 = work queue — what needs doing, toggles COMBINE
  /// (Mine+Unread, Waiting+Mine; All = none on). Staff hit these
  /// constantly, so they are first, biggest, always visible.
  /// Row 2 = platform — where it came from, single-select with
  /// real brand glyphs, only when >1 platform actually present.
  /// Account/Page, status, sort, tag, dates stay in the sheet:
  /// needed rarely, would crowd the daily path.
  /// Obvious settings place (header gear): theme System/Light/Dark,
  /// persisted, default system (Boss 2026-12-28).
  void _settingsSheet(AppStrings strings) {
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(24)),
      ),
      builder: (sheetContext) => SafeArea(
        child: SingleChildScrollView(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(20, 4, 20, 20),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Builder(
                  builder: (context) {
                    final user = GetIt.instance.isRegistered<AuthRepository>()
                        ? GetIt.instance<AuthRepository>().currentUser
                        : null;
                    final name = (user?.name ?? '').trim().isNotEmpty
                        ? user!.name!.trim()
                        : (user?.email ?? '');
                    return Row(
                      children: <Widget>[
                        StaffAvatar(
                          name: user?.name,
                          email: user?.email,
                          imageUrl: user?.image,
                          origin: _mediaOrigin,
                          radius: 22,
                        ),
                        const SizedBox(width: 12),
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: <Widget>[
                              Text(
                                name,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: const TextStyle(
                                  fontSize: 16,
                                  fontWeight: FontWeight.w700,
                                ),
                              ),
                              if ((user?.email ?? '').isNotEmpty &&
                                  user!.email != name)
                                Text(
                                  user.email,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(
                                    fontSize: 13,
                                    color: Theme.of(context)
                                        .colorScheme
                                        .onSurfaceVariant,
                                  ),
                                ),
                            ],
                          ),
                        ),
                      ],
                    );
                  },
                ),
                const SizedBox(height: 20),
                _orgSection(strings, sheetContext),
                const SizedBox(height: 16),
                Text(
                  strings.themeModeLabel,
                  style: TextStyle(
                    fontSize: 11,
                    fontWeight: FontWeight.w700,
                    letterSpacing: 0.8,
                    color: Theme.of(sheetContext).colorScheme.onSurfaceVariant,
                  ),
                ),
                const SizedBox(height: 8),
                AnimatedBuilder(
                  animation: ThemeController.instance,
                  builder: (context, _) => SegmentedButton<ThemeMode>(
                    showSelectedIcon: false,
                    segments: <ButtonSegment<ThemeMode>>[
                      ButtonSegment<ThemeMode>(
                        value: ThemeMode.system,
                        icon: const Icon(Icons.brightness_auto_outlined),
                        label: Text(strings.themeSystem),
                      ),
                      ButtonSegment<ThemeMode>(
                        value: ThemeMode.light,
                        icon: const Icon(Icons.light_mode_outlined),
                        label: Text(strings.themeLight),
                      ),
                      ButtonSegment<ThemeMode>(
                        value: ThemeMode.dark,
                        icon: const Icon(Icons.dark_mode_outlined),
                        label: Text(strings.themeDark),
                      ),
                    ],
                    selected: <ThemeMode>{ThemeController.instance.mode},
                    onSelectionChanged: (selection) => unawaited(
                      ThemeController.instance.setMode(selection.first),
                    ),
                  ),
                ),
                const SizedBox(height: 16),
                Text(
                  strings.languageTitle,
                  style: TextStyle(
                    fontSize: 11,
                    fontWeight: FontWeight.w700,
                    letterSpacing: 0.8,
                    color: Theme.of(sheetContext).colorScheme.onSurfaceVariant,
                  ),
                ),
                const SizedBox(height: 8),
                AnimatedBuilder(
                  animation: LocaleController.instance,
                  builder: (context, _) => SegmentedButton<AppLanguage>(
                    showSelectedIcon: false,
                    segments: <ButtonSegment<AppLanguage>>[
                      ButtonSegment<AppLanguage>(
                        value: AppLanguage.en,
                        label: Text(strings.languageEnglish),
                      ),
                      ButtonSegment<AppLanguage>(
                        value: AppLanguage.bn,
                        label: Text(strings.languageBangla),
                      ),
                    ],
                    selected: <AppLanguage>{LocaleController.instance.language},
                    onSelectionChanged: (selection) => unawaited(
                      LocaleController.instance.setLanguage(selection.first),
                    ),
                  ),
                ),
                // Performance: every staff member with view_inbox
                // (own analytics; team for owner/admin), hidden
                // otherwise. Role from the ACTIVE org membership.
                if (_real && GetIt.instance.isRegistered<AuthRepository>())
                  FutureBuilder<ActiveOrg?>(
                    future: GetIt.instance<AuthRepository>().activeOrg,
                    builder: (context, snapshot) {
                      if (!inboxCanViewStaffPerformance(
                        widget.permissions,
                        snapshot.data?.role,
                      )) {
                        return const SizedBox.shrink();
                      }
                      return ListTile(
                        contentPadding: EdgeInsets.zero,
                        leading: const Icon(Icons.insights_outlined),
                        title: Text(strings.staffPerfTitle),
                        trailing: const Icon(Icons.chevron_right),
                        onTap: () {
                          Navigator.of(sheetContext).pop();
                          Navigator.of(context).push(
                            MaterialPageRoute<void>(
                              builder: (_) => StaffPerformancePage(api: _api),
                            ),
                          );
                        },
                      );
                    },
                  ),
                const AppUpdateTile(flavor: AppFlavor.inbox),
                const SizedBox(height: 8),
                ListTile(
                  contentPadding: EdgeInsets.zero,
                  leading: Icon(
                    Icons.logout_outlined,
                    color: Theme.of(sheetContext).colorScheme.error,
                  ),
                  title: Text(
                    strings.signOut,
                    style: TextStyle(
                      color: Theme.of(sheetContext).colorScheme.error,
                    ),
                  ),
                  onTap: () async {
                    Navigator.of(sheetContext).pop();
                    if (GetIt.instance.isRegistered<AuthRepository>()) {
                      await GetIt.instance<AuthRepository>().signOut();
                    }
                    if (mounted) {
                      Navigator.of(context)
                          .pushNamedAndRemoveUntil('/login', (_) => false);
                    }
                  },
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  /// Organization section in the user menu (Boss 2026-12-28): every
  /// app must let multi-tenant staff switch inside the app, not only
  /// the main app. Current organization always shown; the switch
  /// list appears only with >1 organization (single-org staff see
  /// the name only, no dead control). Switching reuses the same
  /// flow as OrgPickerPage: resolve tenant host, set active
  /// server-side + persist, remount `/app` — inbox data reloads,
  /// in-memory drafts drop, cache is org-slug scoped, attendance
  /// re-probes for the new tenant.
  Widget _orgSection(AppStrings strings, BuildContext sheetContext) {
    if (!GetIt.instance.isRegistered<AuthRepository>()) {
      return const SizedBox.shrink();
    }
    final auth = GetIt.instance<AuthRepository>();
    final labelStyle = TextStyle(
      fontSize: 11,
      fontWeight: FontWeight.w700,
      letterSpacing: 0.8,
      color: Theme.of(sheetContext).colorScheme.onSurfaceVariant,
    );
    return FutureBuilder<(List<OrgItem>, ActiveOrg?)>(
      future: () async {
        final orgs = await auth.listOrganizations();
        return (orgs, await auth.activeOrg);
      }(),
      builder: (context, snapshot) {
        if (snapshot.connectionState == ConnectionState.waiting) {
          return Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text(strings.switchOrganization.toUpperCase(), style: labelStyle),
              const SizedBox(height: 8),
              const SizedBox(
                width: 18,
                height: 18,
                child: CircularProgressIndicator(strokeWidth: 2),
              ),
            ],
          );
        }
        final orgs = snapshot.data?.$1 ?? const <OrgItem>[];
        final active = snapshot.data?.$2;
        if (snapshot.hasError || orgs.isEmpty) {
          // Name only from local session; never a broken switcher.
          if ((active?.name ?? '').isEmpty) return const SizedBox.shrink();
          return Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text(strings.switchOrganization.toUpperCase(), style: labelStyle),
              const SizedBox(height: 4),
              Text(active!.name, style: const TextStyle(fontSize: 15)),
            ],
          );
        }
        final multi = orgs.length > 1;
        return Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text(
              (multi ? strings.switchOrganization : strings.organizationLabel)
                  .toUpperCase(),
              style: labelStyle,
            ),
            const SizedBox(height: 4),
            for (final org in orgs)
              ListTile(
                contentPadding: EdgeInsets.zero,
                dense: true,
                leading: Icon(
                  org.id == active?.id
                      ? Icons.check_circle
                      : Icons.circle_outlined,
                  color: org.id == active?.id
                      ? Theme.of(sheetContext).colorScheme.primary
                      : Theme.of(sheetContext).colorScheme.onSurfaceVariant,
                ),
                title: Text(org.name),
                subtitle: org.slug.isEmpty ? null : Text(org.slug),
                onTap: !multi || org.id == active?.id
                    ? null
                    : () async {
                        try {
                          final host = GetIt.instance.isRegistered<TenantApi>()
                              ? (await GetIt.instance<TenantApi>()
                                        .resolveTenantHost(org.id))
                                    .host
                              : null;
                          await auth.setActiveOrganization(org, host: host);
                          if (!context.mounted) return;
                          Navigator.of(context)
                              .pushNamedAndRemoveUntil('/app', (_) => false);
                        } on ApiException catch (e) {
                          if (mounted) _snack(e.localizedMessage);
                        }
                      },
              ),
          ],
        );
      },
    );
  }

  /// Header user widget: avatar + live dot (the old standalone
  /// Live pill is merged here); tap opens profile/theme/language/
  /// logout menu. Attendance pill sits beside it when entitled.
  Widget _userWidget(AppStrings strings) {
    final theme = Theme.of(context);
    final user = GetIt.instance.isRegistered<AuthRepository>()
        ? GetIt.instance<AuthRepository>().currentUser
        : null;
    return Padding(
      padding: const EdgeInsets.only(right: 14, left: 4),
      child: InkWell(
        customBorder: const CircleBorder(),
        onTap: () => _settingsSheet(strings),
        child: Stack(
          clipBehavior: Clip.none,
          children: <Widget>[
            StaffAvatar(
              name: user?.name ?? _myName,
              email: user?.email ?? _myEmail,
              imageUrl: user?.image ?? _myImageUrl,
              origin: _mediaOrigin,
              radius: 17,
            ),
            Positioned(
              right: -1,
              bottom: -1,
              child: Container(
                width: 11,
                height: 11,
                decoration: BoxDecoration(
                  color: switch (_linkState) {
                    InboxLinkState.live => const Color(0xFF16A34A),
                    InboxLinkState.reconnecting => const Color(0xFFF59E0B),
                    InboxLinkState.offline => theme.colorScheme.error,
                  },
                  shape: BoxShape.circle,
                  border: Border.all(
                    color: theme.scaffoldBackgroundColor,
                    width: 2,
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  /// Desktop emoji grid: inserts at cursor (never '/').
  void _emojiPicker() {
    const emojis = <String>[
      '😀',
      '😂',
      '😍',
      '🙏',
      '👍',
      '❤️',
      '🔥',
      '🎉',
      '😮',
      '😢',
      '👏',
      '💯',
      '✅',
      '⭐',
      '🙂',
      '🤝',
    ];
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (sheetContext) => SafeArea(
        child: GridView.count(
          crossAxisCount: 8,
          shrinkWrap: true,
          padding: const EdgeInsets.all(16),
          children: <Widget>[
            for (final emoji in emojis)
              InkWell(
                customBorder: const CircleBorder(),
                onTap: () {
                  final selection = _composer.selection;
                  final text = _composer.text;
                  final start = selection.start < 0
                      ? text.length
                      : selection.start;
                  final end = selection.end < 0 ? text.length : selection.end;
                  _composer.text = text.replaceRange(start, end, emoji);
                  _composer.selection = TextSelection.collapsed(
                    offset: start + emoji.length,
                  );
                  _composerRevision.value++;
                  Navigator.of(sheetContext).pop();
                },
                child: Center(
                  child: Text(emoji, style: const TextStyle(fontSize: 24)),
                ),
              ),
          ],
        ),
      ),
    );
  }

  Widget _filterChips(AppStrings strings) {
    final queue = <({String label, int? count, bool on, VoidCallback tap})>[
      (
        label: strings.inboxFolderAll,
        count: _real
            ? (_toggles.isAll && _channel == null && _activeFilterCount == 0
                  ? (_listTotal ?? _overview?.countFor(InboxFolder.all))
                  : _overview?.countFor(InboxFolder.all))
            : _conversations.where((c) => !c.resolved).length,
        on: _toggles.isAll,
        tap: () {
          setState(() {
            _toggles = const InboxQueueToggles();
            _fAssigned = '';
          });
          _reloadForFilter();
        },
      ),
      (
        label: strings.inboxFolderUnread,
        count: _overview?.countFor(InboxFolder.unread),
        on: _toggles.unread,
        tap: () => _toggleQueue(_toggles.copyWith(unread: !_toggles.unread)),
      ),
      (
        label: strings.inboxFolderMine,
        count: _overview?.countFor(InboxFolder.mine),
        on: _toggles.mine,
        tap: () => _toggleQueue(_toggles.copyWith(mine: !_toggles.mine)),
      ),
      (
        label: strings.inboxFolderUnassigned,
        count: _overview?.countFor(InboxFolder.unassigned),
        on: _toggles.unassigned,
        tap: () =>
            _toggleQueue(_toggles.copyWith(unassigned: !_toggles.unassigned)),
      ),
      (
        label: strings.inboxFolderWaiting,
        count: _overview?.countFor(InboxFolder.waiting),
        on: _toggles.waiting,
        tap: () => _toggleQueue(_toggles.copyWith(waiting: !_toggles.waiting)),
      ),
    ];
    final platforms = _presentPlatforms();
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        Container(
          height: 46,
          margin: const EdgeInsets.fromLTRB(12, 2, 12, 6),
          decoration: BoxDecoration(
            color: Theme.of(context).colorScheme.surfaceContainerHighest
                .withValues(alpha: 0.45),
            borderRadius: BorderRadius.circular(999),
          ),
          child: ListView(
            scrollDirection: Axis.horizontal,
            padding: const EdgeInsets.all(6),
            children: <Widget>[
              for (final item in queue)
                _pill(
                  label: item.label,
                  count: _real ? item.count : null,
                  selected: item.on,
                  onTap: item.tap,
                ),
            ],
          ),
        ),
        if (platforms.length > 1)
          SizedBox(
            height: 38,
            child: ListView(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 6),
              children: <Widget>[
                _pill(
                  label: strings.inboxAllPlatforms,
                  selected: _channel == null,
                  outlined: true,
                  onTap: () {
                    setState(() => _channel = null);
                    _reloadForFilter();
                  },
                ),
                for (final channel in platforms)
                  _pill(
                    label: _channelLabel(channel),
                    icon: PlatformIcon(channel, size: 14),
                    selected: _channel == channel,
                    outlined: true,
                    onTap: () {
                      setState(
                        () => _channel = _channel == channel ? null : channel,
                      );
                      _reloadForFilter();
                    },
                  ),
              ],
            ),
          ),
      ],
    );
  }

  void _toggleQueue(InboxQueueToggles next) {
    setState(() {
      _toggles = next;
      // Mine/Unassigned are separate from the staff dropdown
      // (Boss round-7): one assignee dimension at a time, else
      // the explicit `assigned` param silently overrides the
      // Mine queue seed while the Mine pill still looks on.
      if (next.mine || next.unassigned) _fAssigned = '';
    });
    _reloadForFilter();
  }

  /// Platforms worth a pill: server byChannel when known, else
  /// channels in the loaded rows / seed. One platform = no row.
  List<InboxChannel> _presentPlatforms() {
    final byChannel = _overview?.byChannel;
    if (_real && byChannel != null && byChannel.isNotEmpty) {
      return InboxChannel.values
          .where((c) => (byChannel[c] ?? 0) > 0)
          .toList(growable: false);
    }
    final present = _conversations.map((c) => c.channel).toSet();
    return InboxChannel.values.where(present.contains).toList(growable: false);
  }

  Widget _pill({
    required String label,
    required bool selected,
    required VoidCallback onTap,
    int? count,
    Widget? icon,
    bool outlined = false,
  }) {
    final theme = Theme.of(context);
    // Selected outlined pill sits on primaryContainer: text must be
    // onPrimaryContainer, never primary-on-primary (Boss screenshot:
    // selected Instagram label invisible).
    final fg = selected
        ? (outlined
              ? theme.colorScheme.onPrimaryContainer
              : theme.colorScheme.primary)
        : theme.colorScheme.onSurfaceVariant;
    return Padding(
      padding: const EdgeInsets.only(right: 8),
      child: Material(
        color: Colors.transparent,
        child: InkWell(
          onTap: onTap,
          borderRadius: BorderRadius.circular(999),
          child: AnimatedContainer(
            duration: const Duration(milliseconds: 180),
            curve: Curves.easeOut,
            height: 32,
            padding: const EdgeInsets.symmetric(horizontal: 12),
            decoration: BoxDecoration(
              color: selected
                  ? (outlined
                        ? theme.colorScheme.primaryContainer
                        : theme.colorScheme.surface)
                  : Colors.transparent,
              borderRadius: BorderRadius.circular(999),
              border: outlined
                  ? Border.all(
                      color: selected
                          ? theme.colorScheme.primary.withValues(alpha: 0.45)
                          : theme.colorScheme.outlineVariant,
                    )
                  : null,
              boxShadow: selected && !outlined
                  ? <BoxShadow>[
                      BoxShadow(
                        color: theme.colorScheme.shadow.withValues(alpha: 0.12),
                        blurRadius: 6,
                        offset: const Offset(0, 2),
                      ),
                    ]
                  : null,
            ),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                if (icon != null) ...<Widget>[icon, const SizedBox(width: 6)],
                Text(
                  label,
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: selected ? FontWeight.w700 : FontWeight.w500,
                    color: fg,
                  ),
                ),
                if (count != null) ...<Widget>[
                  const SizedBox(width: 6),
                  Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 6,
                      vertical: 1,
                    ),
                    decoration: BoxDecoration(
                      color: selected
                          ? theme.colorScheme.primary
                          : theme.colorScheme.surfaceContainerHighest,
                      borderRadius: BorderRadius.circular(999),
                    ),
                    child: Text(
                      context.strings.numText(count),
                      style: TextStyle(
                        fontSize: 11,
                        fontWeight: FontWeight.w700,
                        color: selected ? theme.colorScheme.onPrimary : fg,
                      ),
                    ),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }

  /// Removable active-filter chips (web parity).
  Widget _activeFilterChips(AppStrings strings) {
    final chips = <({String label, VoidCallback clear})>[
      if (_fAccountId.isNotEmpty)
        (
          label: _fAccountLabel.isEmpty ? strings.inboxAccount : _fAccountLabel,
          clear: () => setState(() {
            _fAccountId = '';
            _fAccountLabel = '';
          }),
        ),
      if (_fAssigned.isNotEmpty)
        (
          label:
              _staffOptions
                  ?.where((m) => m.id == _fAssigned)
                  .map((m) => m.name)
                  .firstOrNull ??
              strings.inboxAssignee,
          clear: () => setState(() => _fAssigned = ''),
        ),
      if (_fStatus.isNotEmpty)
        (label: _fStatus, clear: () => setState(() => _fStatus = '')),
      if (_fSort != 'newest')
        (label: _fSort, clear: () => setState(() => _fSort = 'newest')),
      if (_fTag.isNotEmpty)
        (label: _fTag, clear: () => setState(() => _fTag = '')),
      if (_fActivityFrom.isNotEmpty || _fActivityTo.isNotEmpty)
        (
          label: '$_fActivityFrom → $_fActivityTo',
          clear: () => setState(() {
            _fActivityFrom = '';
            _fActivityTo = '';
          }),
        ),
      if (_fCustomerState.isNotEmpty)
        (
          label: _fCustomerState == 'matched'
              ? strings.inboxKnownCustomer
              : strings.inboxUnknownCustomer,
          clear: () => setState(() => _fCustomerState = ''),
        ),
      if (_fOrderState.isNotEmpty)
        (
          label: _fOrderState == 'has_orders'
              ? strings.inboxHasOrders
              : strings.inboxNoOrders,
          clear: () => setState(() => _fOrderState = ''),
        ),
    ];
    return SizedBox(
      height: 36,
      child: ListView(
        scrollDirection: Axis.horizontal,
        padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
        children: <Widget>[
          for (final chip in chips)
            Padding(
              padding: const EdgeInsets.only(right: 8),
              child: InputChip(
                label: Text(chip.label, style: const TextStyle(fontSize: 12)),
                visualDensity: VisualDensity.compact,
                onDeleted: () {
                  chip.clear();
                  _reloadForFilter();
                },
              ),
            ),
          TextButton(
            onPressed: () {
              setState(_clearFilters);
              _reloadForFilter();
            },
            child: Text(strings.inboxClearAll),
          ),
        ],
      ),
    );
  }

  void _clearFilters() {
    _channel = null;
    _fStatus = '';
    _fSort = 'newest';
    _fAssigned = '';
    _fTag = '';
    _fActivityFrom = '';
    _fActivityTo = '';
    _fCustomerState = '';
    _fOrderState = '';
    _fAccountId = '';
    _fAccountLabel = '';
  }

  /// Filter sheet — advanced filters only (account/Page, status,
  /// sort, staff, tag, customer, orders, dates); daily queue +
  /// platform live on the two rows above. Opens INSTANTLY:
  /// options were preloaded at page open, skeleton inside if
  /// they are still in flight, and a single-instance guard makes
  /// rapid taps no-ops (Boss 2026-12-27: late sheet + stacking).
  Future<void> _filterSheet(AppStrings strings) async {
    if (_filterSheetOpen) return;
    _filterSheetOpen = true;
    var optionsKicked = false;
    try {
      await showModalBottomSheet<void>(
        context: context,
        isScrollControlled: true,
        showDragHandle: true,
        shape: const RoundedRectangleBorder(
          borderRadius: BorderRadius.vertical(top: Radius.circular(24)),
        ),
        builder: (sheetContext) {
          return StatefulBuilder(
            builder: (context, setSheet) {
              final theme = Theme.of(context);
              void apply(VoidCallback change) {
                setState(change);
                setSheet(() {});
                _reloadForFilter();
              }

              Widget sectionLabel(String title) => Padding(
                padding: const EdgeInsets.fromLTRB(20, 14, 20, 6),
                child: Text(
                  title.toUpperCase(),
                  style: TextStyle(
                    fontSize: 11,
                    fontWeight: FontWeight.w700,
                    letterSpacing: 0.8,
                    color: theme.colorScheme.onSurfaceVariant,
                  ),
                ),
              );

              Widget chip({
                required String label,
                required bool selected,
                required VoidCallback onTap,
                Widget? icon,
              }) {
                return Material(
                  color: selected
                      ? theme.colorScheme.primaryContainer
                      : theme.colorScheme.surfaceContainerLow,
                  borderRadius: BorderRadius.circular(999),
                  child: InkWell(
                    onTap: onTap,
                    borderRadius: BorderRadius.circular(999),
                    child: Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 11,
                        vertical: 7,
                      ),
                      decoration: BoxDecoration(
                        borderRadius: BorderRadius.circular(999),
                        border: Border.all(
                          color: selected
                              ? theme.colorScheme.primary.withValues(alpha: 0.5)
                              : theme.colorScheme.outlineVariant,
                        ),
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: <Widget>[
                          if (icon != null) ...<Widget>[
                            icon,
                            const SizedBox(width: 7),
                          ],
                          Text(
                            label,
                            style: TextStyle(
                              fontSize: 13,
                              fontWeight: selected
                                  ? FontWeight.w700
                                  : FontWeight.w500,
                              color: selected
                                  ? theme.colorScheme.onPrimaryContainer
                                  : theme.colorScheme.onSurface,
                            ),
                          ),
                          if (selected) ...<Widget>[
                            const SizedBox(width: 5),
                            Icon(
                              Icons.check,
                              size: 15,
                              color: theme.colorScheme.primary,
                            ),
                          ],
                        ],
                      ),
                    ),
                  ),
                );
              }

              Widget section(
                String title,
                List<({String value, String label, InboxChannel? channel})>
                options,
                String current,
                ValueChanged<String> onPick,
              ) {
                return Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    sectionLabel(title),
                    Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 16),
                      child: Wrap(
                        spacing: 8,
                        runSpacing: 8,
                        children: <Widget>[
                          for (final option in options)
                            chip(
                              label: option.label,
                              icon: option.channel == null
                                  ? null
                                  : PlatformIcon(option.channel!, size: 14),
                              selected: current == option.value,
                              onTap: () => apply(() => onPick(option.value)),
                            ),
                        ],
                      ),
                    ),
                  ],
                );
              }

              Widget skeleton() => Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16),
                child: Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: <Widget>[
                    for (final width in <double>[110, 90, 130, 80])
                      Container(
                        width: width,
                        height: 36,
                        decoration: BoxDecoration(
                          color: theme.colorScheme.surfaceContainerHighest
                              .withValues(alpha: 0.6),
                          borderRadius: BorderRadius.circular(999),
                        ),
                      ),
                  ],
                ),
              );

              if (_accountOptions == null && !optionsKicked && _real) {
                optionsKicked = true;
                unawaited(
                  _preloadFilterOptions().then((_) {
                    if (sheetContext.mounted) setSheet(() {});
                  }),
                );
              }
              final accounts = _accountOptions;
              final staff = _staffOptions;
              final tags = _tagOptions;
              final maxHeight = MediaQuery.sizeOf(context).height * 0.86;
              return SafeArea(
                child: ConstrainedBox(
                  constraints: BoxConstraints(maxHeight: maxHeight),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      Padding(
                        padding: const EdgeInsets.fromLTRB(20, 2, 12, 0),
                        child: Row(
                          children: <Widget>[
                            Expanded(
                              child: Text(
                                strings.inboxFilters,
                                style: const TextStyle(
                                  fontSize: 18,
                                  fontWeight: FontWeight.w700,
                                ),
                              ),
                            ),
                            if (_activeFilterCount > 0)
                              TextButton(
                                onPressed: () => apply(_clearFilters),
                                child: Text(strings.inboxClearAll),
                              ),
                          ],
                        ),
                      ),
                      Flexible(
                        child: SingleChildScrollView(
                          padding: const EdgeInsets.only(bottom: 8),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: <Widget>[
                              sectionLabel(strings.inboxAccount),
                              if (accounts == null)
                                skeleton()
                              else
                                Padding(
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 16,
                                  ),
                                  // Channel + Page/account in ONE
                                  // searchable dropdown (Boss
                                  // round-7): type to filter,
                                  // tap to select. Channel entry
                                  // filters the channel; account
                                  // entry filters that Page/account
                                  // (and aligns the channel pill).
                                  child: InboxSearchableDropdown(
                                    key: const ValueKey<String>(
                                      'filter-account-dropdown',
                                    ),
                                    searchHint: strings.inboxSearchOptions,
                                    selectedValue: _fAccountId.isNotEmpty
                                        ? 'account:${_fAccountIsEntity ? 'entity' : 'connection'}:$_fAccountId'
                                        : _channel == null
                                        ? 'all'
                                        : 'channel:${_channel!.name}',
                                    options: <InboxDropdownOption>[
                                      InboxDropdownOption(
                                        value: 'all',
                                        label: strings.inboxAllChannels,
                                      ),
                                      for (final channel in _presentPlatforms())
                                        InboxDropdownOption(
                                          value: 'channel:${channel.name}',
                                          label: _channelLabel(channel),
                                          searchText: _channelLabel(channel),
                                          leading: PlatformIcon(
                                            channel,
                                            size: 16,
                                          ),
                                        ),
                                      for (final account in accounts)
                                        InboxDropdownOption(
                                          value:
                                              'account:${account.isEntity ? 'entity' : 'connection'}:${account.id}',
                                          label: account.label,
                                          subtitle:
                                              PlatformBrand.fromWire(
                                                    account.channel,
                                                  ) ==
                                                  null
                                              ? null
                                              : _channelLabel(
                                                  PlatformBrand.fromWire(
                                                    account.channel,
                                                  )!,
                                                ),
                                          searchText:
                                              '${account.label} ${account.channel}',
                                          leading:
                                              PlatformBrand.fromWire(
                                                    account.channel,
                                                  ) ==
                                                  null
                                              ? null
                                              : PlatformIcon(
                                                  PlatformBrand.fromWire(
                                                    account.channel,
                                                  )!,
                                                  size: 16,
                                                ),
                                        ),
                                    ],
                                    onSelected: (value) => apply(() {
                                      if (value == 'all') {
                                        _channel = null;
                                        _fAccountId = '';
                                        _fAccountLabel = '';
                                      } else if (value.startsWith('channel:')) {
                                        _channel = InboxChannel.values
                                            .where(
                                              (c) =>
                                                  c.name == value.substring(8),
                                            )
                                            .firstOrNull;
                                        _fAccountId = '';
                                        _fAccountLabel = '';
                                      } else {
                                        final parts = value.split(':');
                                        final id = parts.sublist(2).join(':');
                                        final account = accounts
                                            .where(
                                              (a) =>
                                                  a.id == id &&
                                                  a.isEntity ==
                                                      (parts[1] == 'entity'),
                                            )
                                            .firstOrNull;
                                        if (account != null) {
                                          _fAccountId = account.id;
                                          _fAccountIsEntity = account.isEntity;
                                          _fAccountLabel = account.label;
                                          _channel = PlatformBrand.fromWire(
                                            account.channel,
                                          );
                                        }
                                      }
                                    }),
                                  ),
                                ),
                              section(
                                strings.inboxStatusLabel,
                                <
                                  ({
                                    String value,
                                    String label,
                                    InboxChannel? channel,
                                  })
                                >[
                                  (
                                    value: '',
                                    label: strings.inboxFolderAll,
                                    channel: null,
                                  ),
                                  (
                                    value: 'OPEN',
                                    label: strings.inboxOpen,
                                    channel: null,
                                  ),
                                  (
                                    value: 'PENDING',
                                    label: strings.inboxPending,
                                    channel: null,
                                  ),
                                  (
                                    value: 'RESOLVED',
                                    label: strings.inboxResolved,
                                    channel: null,
                                  ),
                                ],
                                _fStatus,
                                (value) => _fStatus = value,
                              ),
                              section(
                                strings.inboxSortLabel,
                                <
                                  ({
                                    String value,
                                    String label,
                                    InboxChannel? channel,
                                  })
                                >[
                                  (
                                    value: 'newest',
                                    label: strings.inboxNewest,
                                    channel: null,
                                  ),
                                  (
                                    value: 'waiting',
                                    label: strings.inboxWaitingLongest,
                                    channel: null,
                                  ),
                                  (
                                    value: 'unread',
                                    label: strings.inboxMostUnread,
                                    channel: null,
                                  ),
                                  (
                                    value: 'oldest',
                                    label: strings.inboxOldest,
                                    channel: null,
                                  ),
                                ],
                                _fSort,
                                (value) => _fSort = value,
                              ),
                              if (staff == null || staff.isNotEmpty)
                                sectionLabel(strings.inboxAssignee),
                              if (staff == null)
                                skeleton()
                              else if (staff.isNotEmpty)
                                Padding(
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 16,
                                  ),
                                  // Staff searchable dropdown
                                  // (Boss round-7). Mine is NOT
                                  // an entry here — it stays the
                                  // separate queue pill; picking
                                  // a staff member turns Mine /
                                  // Unassigned off (one assignee
                                  // dimension).
                                  child: InboxSearchableDropdown(
                                    key: const ValueKey<String>(
                                      'filter-staff-dropdown',
                                    ),
                                    searchHint: strings.inboxSearchOptions,
                                    selectedValue: _fAssigned,
                                    options: <InboxDropdownOption>[
                                      InboxDropdownOption(
                                        value: '',
                                        label: strings.inboxAnyone,
                                      ),
                                      for (final member in staff)
                                        InboxDropdownOption(
                                          value: member.id,
                                          label: member.name,
                                          subtitle: member.email,
                                          searchText:
                                              '${member.name} ${member.email ?? ''}',
                                          leading: StaffAvatar(
                                            name: member.name,
                                            email: member.email,
                                            imageUrl: member.imageUrl,
                                            origin: _mediaOrigin,
                                            radius: 11,
                                          ),
                                        ),
                                    ],
                                    onSelected: (value) => apply(() {
                                      _fAssigned = value;
                                      if (value.isNotEmpty) {
                                        _toggles = _toggles.copyWith(
                                          mine: false,
                                          unassigned: false,
                                        );
                                      }
                                    }),
                                  ),
                                ),
                              if (tags != null && tags.isNotEmpty)
                                section(
                                  strings.inboxTags,
                                  <
                                    ({
                                      String value,
                                      String label,
                                      InboxChannel? channel,
                                    })
                                  >[
                                    (
                                      value: '',
                                      label: strings.inboxAnyTag,
                                      channel: null,
                                    ),
                                    for (final tag in tags)
                                      (value: tag, label: tag, channel: null),
                                  ],
                                  _fTag,
                                  (value) => _fTag = value,
                                ),
                              section(
                                strings.inboxCustomer,
                                <
                                  ({
                                    String value,
                                    String label,
                                    InboxChannel? channel,
                                  })
                                >[
                                  (
                                    value: '',
                                    label: strings.inboxAnyCustomer,
                                    channel: null,
                                  ),
                                  (
                                    value: 'matched',
                                    label: strings.inboxKnownCustomer,
                                    channel: null,
                                  ),
                                  (
                                    value: 'unmatched',
                                    label: strings.inboxUnknownCustomer,
                                    channel: null,
                                  ),
                                ],
                                _fCustomerState,
                                (value) => _fCustomerState = value,
                              ),
                              section(
                                strings.inboxOrders,
                                <
                                  ({
                                    String value,
                                    String label,
                                    InboxChannel? channel,
                                  })
                                >[
                                  (
                                    value: '',
                                    label: strings.inboxAnyOrders,
                                    channel: null,
                                  ),
                                  (
                                    value: 'has_orders',
                                    label: strings.inboxHasOrders,
                                    channel: null,
                                  ),
                                  (
                                    value: 'no_orders',
                                    label: strings.inboxNoOrders,
                                    channel: null,
                                  ),
                                ],
                                _fOrderState,
                                (value) => _fOrderState = value,
                              ),
                              sectionLabel(strings.inboxActivityFrom),
                              Padding(
                                padding: const EdgeInsets.fromLTRB(
                                  16,
                                  0,
                                  16,
                                  4,
                                ),
                                child: Row(
                                  children: <Widget>[
                                    Expanded(
                                      child: OutlinedButton.icon(
                                        style: OutlinedButton.styleFrom(
                                          shape: RoundedRectangleBorder(
                                            borderRadius: BorderRadius.circular(
                                              999,
                                            ),
                                          ),
                                        ),
                                        icon: const Icon(
                                          Icons.calendar_today_outlined,
                                          size: 16,
                                        ),
                                        label: Text(
                                          _fActivityFrom.isEmpty
                                              ? strings.inboxActivityFrom
                                              : _fActivityFrom,
                                        ),
                                        onPressed: () async {
                                          final picked = await showDatePicker(
                                            context: sheetContext,
                                            firstDate: DateTime(2020),
                                            lastDate: DateTime.now(),
                                          );
                                          if (picked != null) {
                                            apply(
                                              () => _fActivityFrom = picked
                                                  .toIso8601String()
                                                  .substring(0, 10),
                                            );
                                          }
                                        },
                                      ),
                                    ),
                                    const SizedBox(width: 10),
                                    Expanded(
                                      child: OutlinedButton.icon(
                                        style: OutlinedButton.styleFrom(
                                          shape: RoundedRectangleBorder(
                                            borderRadius: BorderRadius.circular(
                                              999,
                                            ),
                                          ),
                                        ),
                                        icon: const Icon(
                                          Icons.calendar_today_outlined,
                                          size: 16,
                                        ),
                                        label: Text(
                                          _fActivityTo.isEmpty
                                              ? strings.inboxActivityTo
                                              : _fActivityTo,
                                        ),
                                        onPressed: () async {
                                          final picked = await showDatePicker(
                                            context: sheetContext,
                                            firstDate: DateTime(2020),
                                            lastDate: DateTime.now(),
                                          );
                                          if (picked != null) {
                                            apply(
                                              () => _fActivityTo = picked
                                                  .toIso8601String()
                                                  .substring(0, 10),
                                            );
                                          }
                                        },
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                      Padding(
                        padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
                        child: Row(
                          children: <Widget>[
                            if (_activeFilterCount > 0)
                              Expanded(
                                child: OutlinedButton(
                                  style: OutlinedButton.styleFrom(
                                    minimumSize: const Size(0, 48),
                                    shape: RoundedRectangleBorder(
                                      borderRadius: BorderRadius.circular(999),
                                    ),
                                  ),
                                  onPressed: () => apply(_clearFilters),
                                  child: Text(strings.inboxClearAll),
                                ),
                              ),
                            if (_activeFilterCount > 0)
                              const SizedBox(width: 10),
                            Expanded(
                              flex: 2,
                              child: FilledButton(
                                style: FilledButton.styleFrom(
                                  minimumSize: const Size(0, 48),
                                  shape: RoundedRectangleBorder(
                                    borderRadius: BorderRadius.circular(999),
                                  ),
                                ),
                                onPressed: () =>
                                    Navigator.of(sheetContext).pop(),
                                child: Text(
                                  _listTotal == null
                                      ? strings.done
                                      : '${strings.done} · ${strings.numText(_listTotal!)}',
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
            },
          );
        },
      );
    } finally {
      _filterSheetOpen = false;
    }
  }

  Widget _bulkBar(AppStrings strings) {
    final theme = Theme.of(context);
    return Material(
      color: theme.colorScheme.primaryContainer,
      child: Row(
        children: <Widget>[
          IconButton(
            icon: const Icon(Icons.close),
            onPressed: () => setState(_selected.clear),
          ),
          Text('${strings.numText(_selected.length)} ${strings.inboxSelected}'),
          const Spacer(),
          TextButton.icon(
            icon: const Icon(Icons.person_add_alt_outlined),
            label: Text(strings.inboxBulkAssign),
            onPressed: () => unawaited(_bulkAssign()),
          ),
          TextButton.icon(
            icon: const Icon(Icons.check_circle_outline),
            label: Text(strings.inboxResolve),
            onPressed: () => unawaited(_bulkResolve()),
          ),
          TextButton.icon(
            icon: const Icon(Icons.label_outline),
            label: Text(strings.inboxBulkTag),
            onPressed: () => unawaited(_bulkTag()),
          ),
        ],
      ),
    );
  }

  Future<void> _bulkAssign() async {
    final ids = _selected.toList(growable: false);
    if (!_real) {
      setState(() {
        _conversations = <InboxConversation>[
          for (final c in _conversations)
            _selected.contains(c.id)
                ? c.copyWith(assigneeName: InboxMe.name)
                : c,
        ];
        _selected.clear();
      });
      _snack(context.strings.inboxAssigned);
      return;
    }
    final myId = await _assignableMyId();
    if (!mounted) return;
    if (myId == null || myId.isEmpty) {
      _snack(context.strings.inboxLoadFailed);
      return;
    }
    try {
      await _api.bulkConversations(
        ids: ids,
        action: 'assign',
        assignedToUserId: myId,
        includeAssignee: true,
      );
      if (!mounted) return;
      setState(() {
        _conversations = <InboxConversation>[
          for (final c in _conversations)
            ids.contains(c.id)
                ? c.copyWith(
                    assigneeId: myId,
                    assigneeName: _myName,
                    assigneeEmail: _myEmail,
                    assigneeImageUrl: _myImageUrl,
                  )
                : c,
        ];
        _selected.clear();
      });
      _snack(context.strings.inboxAssigned);
    } catch (_) {
      if (mounted) _snack(context.strings.inboxLoadFailed);
    }
  }

  Future<void> _bulkResolve() async {
    final ids = _selected.toList(growable: false);
    if (!_real) {
      setState(() {
        _conversations = <InboxConversation>[
          for (final c in _conversations)
            _selected.contains(c.id)
                ? c.copyWith(resolved: true, unread: 0)
                : c,
        ];
        _selected.clear();
      });
      return;
    }
    try {
      await _api.bulkConversations(
        ids: ids,
        action: 'status',
        status: 'RESOLVED',
      );
      if (!mounted) return;
      setState(() {
        _conversations = <InboxConversation>[
          for (final c in _conversations)
            if (!ids.contains(c.id)) c,
        ];
        _selected.clear();
      });
      _snack(context.strings.inboxResolved);
      unawaited(_loadOverview());
    } catch (_) {
      if (mounted) _snack(context.strings.inboxLoadFailed);
    }
  }

  Future<void> _bulkTag() async {
    final ids = _selected.toList(growable: false);
    if (!_real) {
      setState(() {
        _conversations = <InboxConversation>[
          for (final c in _conversations)
            _selected.contains(c.id) && !c.tags.contains('Follow-up')
                ? c.copyWith(tags: <String>[...c.tags, 'Follow-up'])
                : c,
        ];
        _selected.clear();
      });
      return;
    }
    // No bulk-tag route exists; tag each conversation via the real
    // per-conversation route.
    try {
      for (final id in ids) {
        await _api.addTag(id, 'Follow-up');
      }
      if (!mounted) return;
      setState(() {
        _conversations = <InboxConversation>[
          for (final c in _conversations)
            ids.contains(c.id) && !c.tags.contains('Follow-up')
                ? c.copyWith(tags: <String>[...c.tags, 'Follow-up'])
                : c,
        ];
        _selected.clear();
      });
    } catch (_) {
      if (mounted) _snack(context.strings.inboxLoadFailed);
    }
  }

  Widget _row(InboxConversation c, {required bool mobile}) {
    final strings = context.strings;
    final theme = Theme.of(context);
    final selected = _selected.contains(c.id);
    // Empty server name must never let the preview pose as the name
    // (Boss screenshot: greeting/"Price" sat on the name line with a
    // "?" disc). Name line always carries a name; preview is line 2.
    final name = c.customerName.trim().isEmpty
        ? strings.inboxUnknownCustomer
        : c.customerName.trim();
    // Preview is the last message only. Empty preview used to
    // fall back to account/channel ("Website chat") duplicating
    // the source line under it (Boss screenshot) — now an honest
    // no-message label.
    // Server previews for media are fixed English labels
    // ("Photo", "Voice message") — localize the known ones so a
    // Bangla page never mixes languages (Boss round-4).
    final rawPreview = c.preview.trim();
    final localizedPreview = switch (rawPreview.toLowerCase()) {
      'photo' || 'image' => strings.inboxPhoto,
      'voice message' || 'voice' || 'audio' => strings.inboxVoiceMessage,
      'video' => strings.inboxVideo,
      'file' || 'document' => strings.inboxFile,
      _ => rawPreview,
    };
    final preview = c.typing
        ? strings.inboxTyping
        : rawPreview.isNotEmpty
        ? localizedPreview
        : strings.inboxNoMessages;
    final time = _timeLabel(strings, c.lastMessageAt);
    return RepaintBoundary(
      // Swipe GUARD (Boss): a swipe only REVEALS the action button;
      // nothing executes on release/full-swipe. Execution needs a
      // tap on the revealed button (resolve still confirm-gated,
      // assign carries a 5s Undo).
      child: _SwipeReveal(
        key: ValueKey<String>('inbox-row-${c.id}'),
        leftAction: _SwipeAction(
          icon: Icons.person_add_alt_outlined,
          label: strings.inboxAssignToMe,
          color: theme.colorScheme.primary,
          onTap: () => _assignToMe(c),
        ),
        rightAction: _SwipeAction(
          icon: Icons.check_circle_outline,
          label: strings.inboxResolve,
          color: const Color(0xFF15803D),
          onTap: () => unawaited(_confirmResolve(c)),
        ),
        child: AnimatedContainer(
          duration: InboxMotion.of(context, InboxMotion.rowState),
          curve: InboxMotion.enter,
          color: selected
              ? theme.colorScheme.primaryContainer.withValues(alpha: 0.5)
              : _openId == c.id
              ? theme.colorScheme.surfaceContainerHighest.withValues(alpha: 0.6)
              : theme.scaffoldBackgroundColor,
          child: Material(
            color: Colors.transparent,
            child: InkWell(
              onTap: () {
                if (_selected.isNotEmpty) {
                  setState(() {
                    selected ? _selected.remove(c.id) : _selected.add(c.id);
                  });
                } else {
                  _openConversation(c, mobile: mobile);
                }
              },
              onLongPress: () => setState(() {
                selected ? _selected.remove(c.id) : _selected.add(c.id);
              }),
              child: Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: 16,
                  vertical: 10,
                ),
                child: Row(
                  children: <Widget>[
                    _avatar(c, radius: 28),
                    const SizedBox(width: 12),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: <Widget>[
                          Row(
                            children: <Widget>[
                              if (c.priority != InboxPriority.normal)
                                Padding(
                                  padding: const EdgeInsets.only(right: 6),
                                  child: Tooltip(
                                    message: c.priority == InboxPriority.urgent
                                        ? strings.inboxPriorityUrgent
                                        : strings.inboxPriorityHigh,
                                    child: Icon(
                                      Icons.circle,
                                      size: 8,
                                      color: c.priority == InboxPriority.urgent
                                          ? theme.colorScheme.error
                                          : const Color(0xFFB45309),
                                    ),
                                  ),
                                ),
                              Expanded(
                                child: Text(
                                  name,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(
                                    fontSize: 16,
                                    height: 1.15,
                                    fontWeight: c.unread > 0
                                        ? FontWeight.w700
                                        : FontWeight.w600,
                                    color: theme.colorScheme.onSurface,
                                  ),
                                ),
                              ),
                              if (time.isNotEmpty) ...<Widget>[
                                const SizedBox(width: 8),
                                Text(
                                  time,
                                  style: TextStyle(
                                    fontSize: 12,
                                    fontWeight: c.unread > 0
                                        ? FontWeight.w700
                                        : FontWeight.w500,
                                    color: c.unread > 0
                                        ? theme.colorScheme.primary
                                        : theme.colorScheme.onSurfaceVariant,
                                  ),
                                ),
                              ],
                            ],
                          ),
                          const SizedBox(height: 3),
                          Row(
                            children: <Widget>[
                              Expanded(
                                child: Text.rich(
                                  TextSpan(
                                    children: <InlineSpan>[
                                      TextSpan(text: preview),
                                      if (c.waitingMinutes > 0)
                                        TextSpan(
                                          text:
                                              '  ·  ${_waitingLabel(strings, c.waitingMinutes)}',
                                          style: TextStyle(
                                            color: c.waitingMinutes >= 30
                                                ? theme.colorScheme.error
                                                : theme
                                                      .colorScheme
                                                      .onSurfaceVariant,
                                            fontWeight: FontWeight.w600,
                                          ),
                                        ),
                                    ],
                                  ),
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(
                                    fontSize: 14.5,
                                    height: 1.15,
                                    color: c.typing
                                        ? theme.colorScheme.primary
                                        : theme.colorScheme.onSurfaceVariant,
                                    fontWeight: c.unread > 0
                                        ? FontWeight.w600
                                        : FontWeight.w400,
                                  ),
                                ),
                              ),
                              if (c.assigneeName != null ||
                                  c.assigneeId != null)
                                Padding(
                                  padding: const EdgeInsets.only(left: 8),
                                  child: Tooltip(
                                    message:
                                        c.assigneeName ??
                                        _assigneeStaff(c)?.name ??
                                        (_isMine(c)
                                            ? (_myName ??
                                                  strings.inboxFolderMine)
                                            : strings.inboxAssignee),
                                    child: StaffAvatar(
                                      name:
                                          c.assigneeName ??
                                          _assigneeStaff(c)?.name ??
                                          (_isMine(c) ? _myName : null),
                                      email:
                                          c.assigneeEmail ??
                                          _assigneeStaff(c)?.email ??
                                          (_isMine(c) ? _myEmail : null),
                                      imageUrl:
                                          c.assigneeImageUrl ??
                                          _assigneeStaff(c)?.imageUrl ??
                                          (_isMine(c) ? _myImageUrl : null),
                                      origin: _mediaOrigin,
                                      radius: 10,
                                      backgroundColor: _isMine(c)
                                          ? theme.colorScheme.primaryContainer
                                          : theme
                                                .colorScheme
                                                .surfaceContainerHighest,
                                      foregroundColor: _isMine(c)
                                          ? theme.colorScheme.onPrimaryContainer
                                          : theme.colorScheme.onSurfaceVariant,
                                    ),
                                  ),
                                ),
                              if (c.unread > 0) ...<Widget>[
                                const SizedBox(width: 6),
                                Container(
                                  constraints: const BoxConstraints(
                                    minWidth: 20,
                                  ),
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 6,
                                    vertical: 2,
                                  ),
                                  decoration: BoxDecoration(
                                    color: theme.colorScheme.primary,
                                    borderRadius: BorderRadius.circular(999),
                                  ),
                                  child: Text(
                                    strings.numText(c.unread),
                                    textAlign: TextAlign.center,
                                    style: TextStyle(
                                      color: theme.colorScheme.onPrimary,
                                      fontSize: 11,
                                      fontWeight: FontWeight.w700,
                                    ),
                                  ),
                                ),
                              ],
                            ],
                          ),
                          const SizedBox(height: 2),
                          Row(
                            children: <Widget>[
                              if (c.resolved) ...<Widget>[
                                Container(
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 6,
                                    vertical: 1,
                                  ),
                                  decoration: BoxDecoration(
                                    color: const Color(0xFF16A34A)
                                        .withValues(alpha: 0.14),
                                    borderRadius: BorderRadius.circular(999),
                                  ),
                                  child: Text(
                                    strings.inboxResolved,
                                    style: TextStyle(
                                      fontSize: 10,
                                      fontWeight: FontWeight.w700,
                                      color: const Color(0xFF166534),
                                    ),
                                  ),
                                ),
                                const SizedBox(width: 6),
                              ],
                              Expanded(
                                child: Text(
                                  _sourceLabel(c),
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(
                                    fontSize: 11.5,
                                    fontWeight: FontWeight.w500,
                                    color: theme.colorScheme.onSurfaceVariant,
                                  ),
                                ),
                              ),
                              // Minimal avg-response badge (Boss
                              // 2027-01-01): colour + number only.
                              if (c.responseStats?.hasReplies ?? false) ...<Widget>[
                                const SizedBox(width: 8),
                                ResponseAvgBadge(stats: c.responseStats!),
                              ],
                            ],
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  /// Where the chat came from: platform + Page/account/website
  /// name when the backend provides it (entity first, then
  /// account). Website = which website; never invented.
  String _sourceLabel(InboxConversation c) {
    final source = c.entityName.trim().isNotEmpty
        ? c.entityName.trim()
        : c.accountName.trim();
    final detail = c.entityUsername.trim().isNotEmpty
        ? c.entityUsername.trim()
        : c.entityPhone.trim();
    // Boss round-6: avatar badge already shows the platform, so
    // the source line is the account name only (ZAMMAM,
    // panjabiclub.bd) — no platform name/icon duplicate.
    if (source.isEmpty) return detail;
    if (detail.isEmpty || detail.toLowerCase() == source.toLowerCase()) {
      return source;
    }
    return '$source · $detail';
  }

  /// Row clock from real `lastMessageAt`: today HH:mm, older dd/MM.
  /// Empty when the server sent no time — never invented.
  String _timeLabel(AppStrings strings, DateTime? at) {
    if (at == null) return '';
    final local = at.toLocal();
    final now = DateTime.now();
    String two(int v) => strings.digits(v.toString().padLeft(2, '0'));
    if (local.year == now.year &&
        local.month == now.month &&
        local.day == now.day) {
      return '${two(local.hour)}:${two(local.minute)}';
    }
    return '${two(local.day)}/${two(local.month)}';
  }

  // ---- Thread ----------------------------------------------------------

  Widget _emptyThread() {
    final theme = Theme.of(context);
    return Scaffold(
      body: Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(
              Icons.forum_outlined,
              size: 44,
              color: theme.colorScheme.primary,
            ),
            const SizedBox(height: 10),
            Text(context.strings.inboxSelectConversation),
          ],
        ),
      ),
    );
  }

  Widget _thread(InboxConversation c, {required bool mobile}) {
    final strings = context.strings;
    final theme = Theme.of(context);
    final messages = _messages[c.id] ?? const <InboxMessage>[];
    // Album grouping (Lane C): one O(n) pass; consecutive visual
    // messages collapse into one collage entry. No reversed copy
    // per build (5,000-message thread): the reverse list indexes
    // into [entries] from the end instead.
    final entries = groupThreadEntries(messages);
    // Prime message-enter after first render of this thread so
    // history never animates; only a later-arriving newest
    // bubble does (220 ms, transform/opacity only).
    if (_primedThreadId != c.id && messages.isNotEmpty) {
      final anchorId = messages.last.id;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (_primedThreadId != c.id) {
          _primedThreadId = c.id;
          _primedAnchorId = anchorId;
        }
      });
    }
    return Scaffold(
      backgroundColor: Colors.transparent,
      appBar: AppBar(
        backgroundColor: Colors.transparent,
        surfaceTintColor: Colors.transparent,
        elevation: 0,
        leading: mobile
            ? IconButton(
                icon: const Icon(Icons.arrow_back),
                onPressed: () {
                  setState(() => _mobileThread = false);
                  _realtime?.leaveConversation();
                  _stopTyping();
                },
              )
            : null,
        title: InkWell(
          // Name/photo tap opens customer profile (Boss: no
          // separate account icon, save header space).
          borderRadius: BorderRadius.circular(24),
          onTap: () {
            if (MediaQuery.sizeOf(context).width >= 900) {
              setState(() => _customerOpen = !_customerOpen);
            } else {
              showModalBottomSheet<void>(
                context: context,
                isScrollControlled: true,
                showDragHandle: true,
                sheetAnimationStyle: InboxMotion.sheetStyle(context),
                builder: (_) => SizedBox(
                  height: MediaQuery.sizeOf(context).height * 0.75,
                  child: _customerPanel(c),
                ),
              );
            }
          },
          child: Row(
            children: <Widget>[
              _avatar(c, radius: 20),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      c.customerName.trim().isEmpty
                          ? strings.inboxUnknownCustomer
                          : c.customerName.trim(),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 16,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    Text(
                      c.typing ? strings.inboxTyping : _sourceLabel(c),
                      style: TextStyle(
                        fontSize: 12.5,
                        color: c.typing
                            ? theme.colorScheme.primary
                            : theme.colorScheme.onSurfaceVariant,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
        actions: <Widget>[
          // Reserved call space (Boss): call button lands here
          // later; no dead button until calling is real.
          const SizedBox(width: 48),
          IconButton(
            tooltip: strings.inboxResolve,
            icon: const Icon(Icons.check_circle_outline),
            onPressed: () => _confirmResolve(c),
          ),
        ],
      ),
      body: Container(
        decoration: BoxDecoration(
          gradient: LinearGradient(
            begin: Alignment.topLeft,
            end: Alignment.bottomRight,
            colors: <Color>[
              theme.colorScheme.primaryContainer.withValues(alpha: 0.35),
              theme.scaffoldBackgroundColor,
              theme.colorScheme.tertiaryContainer.withValues(alpha: 0.30),
            ],
          ),
        ),
        child: Stack(
          children: <Widget>[
            Column(
              children: <Widget>[
                if (_real && _threadError)
                  Material(
                    color: theme.colorScheme.errorContainer,
                    child: Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 12,
                        vertical: 6,
                      ),
                      child: Row(
                        children: <Widget>[
                          Expanded(child: Text(strings.inboxLoadFailed)),
                          TextButton(
                            onPressed: () => unawaited(_loadThread(c)),
                            child: Text(strings.inboxRetry),
                          ),
                        ],
                      ),
                    ),
                  ),
                Expanded(
                  child: _threadLoading
                      ? const Center(child: CircularProgressIndicator())
                      : messages.isEmpty
                      ? Center(
                          child: Column(
                            mainAxisSize: MainAxisSize.min,
                            children: <Widget>[
                              Container(
                                width: 72,
                                height: 72,
                                decoration: BoxDecoration(
                                  color: theme.colorScheme.primaryContainer
                                      .withValues(alpha: 0.55),
                                  shape: BoxShape.circle,
                                ),
                                child: Icon(
                                  Icons.forum_outlined,
                                  size: 32,
                                  color: theme.colorScheme.primary,
                                ),
                              ),
                              const SizedBox(height: 14),
                              Text(
                                strings.inboxNoMessages,
                                style: TextStyle(
                                  fontSize: 15,
                                  fontWeight: FontWeight.w600,
                                  color: theme.colorScheme.onSurfaceVariant,
                                ),
                              ),
                            ],
                          ),
                        )
                      : ListView.builder(
                          controller: _threadScroll,
                          reverse: true,
                          physics: InboxMotion.scrollPhysics,
                          scrollCacheExtent: const ScrollCacheExtent.pixels(
                            1000,
                          ),
                          padding: const EdgeInsets.fromLTRB(12, 12, 12, 8),
                          itemCount:
                              entries.length +
                              1 +
                              (_real &&
                                      _olderCursor != null &&
                                      _threadTotal > messages.length
                                  ? 1
                                  : 0),
                          itemBuilder: (context, index) {
                            final hasOlder =
                                _real &&
                                _olderCursor != null &&
                                _threadTotal > messages.length;
                            if (hasOlder && index == entries.length + 1) {
                              return Center(
                                child: Padding(
                                  padding: const EdgeInsets.only(bottom: 12),
                                  child: OutlinedButton(
                                    onPressed: _loadingOlder
                                        ? null
                                        : () => unawaited(_loadOlder(c)),
                                    child: Text(strings.inboxLoadOlder),
                                  ),
                                ),
                              );
                            }
                            if (index == entries.length) {
                              return Center(
                                child: Container(
                                  margin: const EdgeInsets.only(bottom: 12),
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 12,
                                    vertical: 4,
                                  ),
                                  decoration: BoxDecoration(
                                    color: theme.colorScheme.inverseSurface
                                        .withValues(alpha: 0.55),
                                    borderRadius: BorderRadius.circular(999),
                                  ),
                                  child: Text(
                                    strings.inboxToday,
                                    style: TextStyle(
                                      fontSize: 12,
                                      fontWeight: FontWeight.w600,
                                      color: theme.colorScheme.onInverseSurface,
                                    ),
                                  ),
                                ),
                              );
                            }
                            final originalIndex = entries.length - 1 - index;
                            final entry = entries[originalIndex];
                            final message = entry.anchor;
                            final grouped =
                                originalIndex > 0 &&
                                entries[originalIndex - 1]
                                        .anchor
                                        .fromCustomer ==
                                    message.fromCustomer;
                            return MessageEnter(
                              // Only the newest entry, only after
                              // priming, only when it is new.
                              animate:
                                  index == 0 &&
                                  _primedThreadId == c.id &&
                                  _primedAnchorId != message.id,
                              fromCustomer: message.fromCustomer,
                              child: _bubble(
                                message,
                                grouped: grouped,
                                entry: entry,
                              ),
                            );
                          },
                        ),
                ),
                if (c.typing)
                  Padding(
                    padding: const EdgeInsets.fromLTRB(16, 0, 16, 6),
                    child: Row(
                      children: <Widget>[
                        const _TypingDots(),
                        const SizedBox(width: 8),
                        Text(
                          strings.inboxTyping,
                          style: theme.textTheme.bodySmall,
                        ),
                      ],
                    ),
                  ),
                if (_real &&
                    (c.messagingWindow == 'human_agent' || c.windowBlocked))
                  Material(
                    color: theme.colorScheme.secondaryContainer,
                    child: Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 12,
                        vertical: 6,
                      ),
                      child: Row(
                        children: <Widget>[
                          Icon(
                            Icons.schedule_outlined,
                            size: 16,
                            color: theme.colorScheme.onSecondaryContainer,
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            child: Text(
                              c.messagingWindow == 'human_agent'
                                  ? strings.inboxWindowHumanAgent
                                  : c.messagingWindow == 'template_only'
                                  ? strings.inboxWindowTemplate
                                  : strings.inboxWindowClosed,
                              style: TextStyle(
                                fontSize: 12.5,
                                color: theme.colorScheme.onSecondaryContainer,
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                if (_canSend)
                  ValueListenableBuilder<int>(
                    valueListenable: _composerRevision,
                    builder: (context, _, _) => _composerBar(c, strings),
                  )
                else
                  _viewOnlyBar(strings),
              ],
            ),
            Positioned(
              right: 16,
              bottom: 92,
              child: AnimatedScale(
                scale: _showJump ? 1 : 0,
                duration: InboxMotion.of(context, InboxMotion.composerMorph),
                curve: InboxMotion.enter,
                child: AnimatedOpacity(
                  opacity: _showJump ? 1 : 0,
                  duration: InboxMotion.of(context, InboxMotion.composerMorph),
                  child: IgnorePointer(
                    ignoring: !_showJump,
                    child: FloatingActionButton.small(
                      tooltip: strings.inboxJumpToLatest,
                      onPressed: () => _threadScroll.animateTo(
                        0,
                        duration: const Duration(milliseconds: 250),
                        curve: Curves.easeOut,
                      ),
                      child: const Icon(Icons.keyboard_arrow_down),
                    ),
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  /// Image bubble: local bytes first (optimistic send shows the
  /// photo instantly), else the resolved tenant media URL with
  /// loading shimmer and tap-to-retry on error — never a grey
  /// placeholder forever (Boss round-4).
  Widget _imageBubble(InboxMessage m, Color textColor) {
    final local = _localImageBytes[m.clientMessageId];
    final url = resolveMediaUrl(m.attachmentUrl, _mediaOrigin);
    Widget placeholder({bool retry = false}) => Container(
      width: 220,
      height: 150,
      color: textColor.withValues(alpha: 0.12),
      child: Icon(
        retry ? Icons.refresh : Icons.image_outlined,
        color: textColor,
      ),
    );
    return GestureDetector(
      onTap: () => _openMediaViewer(m),
      child: ClipRRect(
        borderRadius: BorderRadius.circular(12),
        child: local != null
            ? Image.memory(
                Uint8List.fromList(local),
                width: 220,
                height: 150,
                fit: BoxFit.cover,
                cacheWidth: 440,
                gaplessPlayback: true,
              )
            : url == null
            ? placeholder(retry: true)
            : SizedBox(
                width: 220,
                height: 150,
                child: CachedMediaThumb(
                  key: ValueKey<String>('$url#$_imageRetryNonce'),
                  url: thumbnailUrl(url, width: 640),
                  cacheWidth: 440,
                  fallback: GestureDetector(
                    onTap: () => setState(() => _imageRetryNonce++),
                    child: placeholder(retry: true),
                  ),
                ),
              ),
      ),
    );
  }

  /// ALL attachments + caption (Lane C): visual collage, voice
  /// row(s), catalog cards, file/unknown rows, then the caption.
  /// Replaces the old else-if chain that rendered exactly one
  /// kind and dropped the rest (and the caption).
  bool _isStickerOnly(InboxMessage m) {
    final a = m.effectiveAttachments;
    return a.isNotEmpty &&
        a.every((x) => x.isSticker) &&
        m.quote == null &&
        !m.isNote &&
        (m.caption == null || m.caption!.trim().isEmpty);
  }

  Widget _messageContent(
    InboxMessage m,
    Color textColor, {
    InboxThreadEntry? entry,
  }) {
    final strings = context.strings;
    final media =
        entry?.media ??
        <InboxMediaItem>[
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
    final attachments = m.effectiveAttachments;
    final voices = <InboxAttachment>[
      for (final a in attachments)
        if (a.isVoice) a,
    ];
    final stickers = <InboxAttachment>[
      for (final a in attachments)
        if (a.isSticker) a,
    ];
    final files = <InboxAttachment>[
      for (final a in attachments)
        if (!a.isVisual && !a.isVoice && !a.isSticker) a,
    ];
    final caption = entry?.caption ?? m.caption;
    final singleImage =
        media.length == 1 && !media.single.isVideo && entry?.isAlbum != true;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        if (media.isNotEmpty)
          if (singleImage)
            _imageBubble(m, textColor)
          else
            InboxMediaCollage(
              items: media,
              origin: _mediaOrigin,
              localBytesFor: (item) {
                final bytes = _localImageBytes[m.clientMessageId];
                return bytes == null ? null : Uint8List.fromList(bytes);
              },
              onTap: (i) => _openChatMedia(m, media[i]),
            )
        else if (m.isImage)
          // Seed/placeholder photo with no URL yet.
          Container(
            width: 220,
            height: 150,
            decoration: BoxDecoration(
              gradient: LinearGradient(
                colors: <Color>[
                  Theme.of(context).colorScheme.primary.withValues(alpha: 0.55),
                  Theme.of(context).colorScheme.tertiary
                      .withValues(alpha: 0.55),
                ],
              ),
              borderRadius: BorderRadius.circular(12),
            ),
            child: Column(
              mainAxisAlignment: MainAxisAlignment.center,
              children: <Widget>[
                const Icon(Icons.image_outlined, color: Colors.white),
                Text(
                  strings.inboxPhoto,
                  style: const TextStyle(color: Colors.white),
                ),
              ],
            ),
          ),
        // Messenger like/sticker: small, natural shape, never a
        // huge photo collage tile (Boss 2027-01-01).
        for (final sticker in stickers)
          SizedBox(
            width: 76,
            height: 76,
            child: CachedMediaThumb(
              url: resolveMediaUrl(sticker.url, _mediaOrigin) ?? sticker.url,
              fit: BoxFit.contain,
              cacheWidth: 228,
              fallback: Icon(
                Icons.thumb_up_alt_outlined,
                color: textColor,
                size: 48,
              ),
            ),
          ),
        for (final voice in voices)
          Padding(
            padding: const EdgeInsets.only(top: 4),
            child: _voiceRow(m, voice, textColor),
          ),
        if (m.catalogProducts.isNotEmpty) _catalogBlock(m, textColor),
        for (final file in files)
          Padding(
            padding: const EdgeInsets.only(top: 4),
            child: _attachmentRow(m, file, textColor),
          ),
        if (caption != null)
          Padding(
            padding: EdgeInsets.only(
              top:
                  media.isNotEmpty ||
                      voices.isNotEmpty ||
                      files.isNotEmpty ||
                      stickers.isNotEmpty
                  ? 6
                  : 0,
            ),
            child: Text(
              caption,
              style: TextStyle(fontSize: 15.5, color: textColor),
            ),
          )
        else if (media.isEmpty &&
            voices.isEmpty &&
            files.isEmpty &&
            stickers.isEmpty &&
            m.catalogProducts.isEmpty)
          Text(m.body, style: TextStyle(fontSize: 15.5, color: textColor)),
      ],
    );
  }

  /// Open the swipe viewer over every photo/video in this chat,
  /// starting at [item] — swipe walks the whole chat media.
  void _openChatMedia(InboxMessage m, InboxMediaItem item) {
    final all = collectChatMedia(
      _messages[m.conversationId] ?? const <InboxMessage>[],
    );
    final index = all.indexWhere(
      (e) => e.messageId == item.messageId && e.url == item.url,
    );
    unawaited(
      openInboxMediaViewer(
        context,
        items: all.isEmpty ? <InboxMediaItem>[item] : all,
        initialIndex: index < 0 ? 0 : index,
        origin: _mediaOrigin,
      ),
    );
  }

  /// File / unknown-kind attachment row: icon, name, size.
  /// Tap opens the file in the platform viewer/browser
  /// (url_launcher, official flutter.dev plugin); copying the
  /// link is only the fallback when no app can open it.
  Future<void> _openAttachment(InboxAttachment a, AppStrings strings) async {
    if (a.url.startsWith('local:')) return; // still uploading
    final url = resolveMediaUrl(a.url, _mediaOrigin);
    final uri = url == null ? null : Uri.tryParse(url);
    if (uri == null || !(uri.isScheme('https') || uri.isScheme('http'))) {
      _snack(strings.inboxOpenFailed);
      return;
    }
    var opened = false;
    try {
      opened = await launchUrl(uri, mode: LaunchMode.externalApplication);
    } catch (_) {
      opened = false;
    }
    if (!opened && mounted) {
      await Clipboard.setData(ClipboardData(text: url!));
      if (mounted) _snack(strings.inboxLinkCopied);
    }
  }

  Widget _attachmentRow(InboxMessage m, InboxAttachment a, Color textColor) {
    final strings = context.strings;
    final size = formatAttachmentSize(a.sizeBytes);
    return PressScale(
      onTap: () => unawaited(_openAttachment(a, strings)),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Icon(switch (a.normalizedKind) {
            'file' => Icons.description_outlined,
            'location' => Icons.place_outlined,
            _ => Icons.attach_file_outlined,
          }, color: textColor),
          const SizedBox(width: 8),
          Flexible(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                Text(
                  a.name ?? (a.isFile ? strings.inboxFile : a.normalizedKind),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(color: textColor),
                ),
                if (size.isNotEmpty)
                  Text(
                    strings.digits(size),
                    style: TextStyle(
                      color: textColor.withValues(alpha: 0.75),
                      fontSize: 11,
                    ),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _voiceRow(InboxMessage m, InboxAttachment a, Color textColor) {
    final strings = context.strings;
    final seconds = a.durationSeconds ?? m.voiceSeconds;
    return GestureDetector(
      onTap: a.url.isEmpty || a.url.startsWith('local:')
          ? null
          : () => unawaited(_toggleVoice(m)),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Icon(
            _playingMessageId == m.id ? Icons.pause : Icons.play_arrow,
            color: textColor,
          ),
          const SizedBox(width: 6),
          _waveform(
            textColor,
            progress: _playingMessageId == m.id
                ? _playProgress
                : _listened.contains(m.id)
                ? 1
                : 0,
          ),
          const SizedBox(width: 8),
          Text(
            _playingMessageId == m.id || _pausedMessageId == m.id
                ? '${strings.numText(_playElapsedSeconds)}/${strings.numText(_playDurationSeconds > 0 ? _playDurationSeconds : seconds)}s'
                : '${strings.numText(seconds)}s',
            style: TextStyle(color: textColor),
          ),
          if (!m.fromCustomer || _listened.contains(m.id))
            Padding(
              padding: const EdgeInsets.only(left: 6),
              child: Icon(
                Icons.circle,
                size: 7,
                color: _listened.contains(m.id)
                    ? Colors.lightBlueAccent
                    : textColor.withValues(alpha: 0.5),
              ),
            ),
          if (_playingMessageId == m.id || _pausedMessageId == m.id)
            GestureDetector(
              onTap: () {
                setState(() {
                  _playRate = _playRate == 1
                      ? 1.5
                      : _playRate == 1.5
                      ? 2
                      : 1;
                });
                unawaited(_player.setPlaybackRate(_playRate));
              },
              child: Padding(
                padding: const EdgeInsets.only(left: 6),
                child: Text(
                  '${_playRate}x',
                  style: TextStyle(
                    color: textColor,
                    fontSize: 11,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }

  Widget _catalogBlock(InboxMessage m, Color textColor) {
    final strings = context.strings;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        for (final product in m.catalogProducts)
          Padding(
            padding: const EdgeInsets.only(bottom: 6),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                if (product.imageUrl != null)
                  ClipRRect(
                    borderRadius: BorderRadius.circular(8),
                    child: SizedBox(
                      width: 44,
                      height: 44,
                      child: CachedMediaThumb(
                        url: thumbnailUrl(
                          resolveMediaUrl(product.imageUrl, _mediaOrigin) ??
                              '',
                        ),
                        cacheWidth: 88,
                        fallback: const Icon(Icons.shopping_bag_outlined),
                      ),
                    ),
                  )
                else
                  const Icon(Icons.shopping_bag_outlined),
                const SizedBox(width: 8),
                Flexible(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      Text(
                        product.variantName == null
                            ? product.name
                            : '${product.name} (${product.variantName})',
                        style: TextStyle(color: textColor),
                      ),
                      Text(
                        '৳${strings.numText(product.price.toInt())}',
                        style: TextStyle(
                          color: textColor.withValues(alpha: 0.8),
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
      ],
    );
  }

  Widget _bubble(
    InboxMessage m, {
    required bool grouped,
    InboxThreadEntry? entry,
  }) {
    final strings = context.strings;
    final theme = Theme.of(context);
    final mine = !m.fromCustomer;
    final bubbleColor = mine
        ? theme.colorScheme.primary
        : theme.colorScheme.surfaceContainerHighest;
    final textColor = mine
        ? theme.colorScheme.onPrimary
        : theme.colorScheme.onSurface;
    // RepaintBoundary: a bubble repaint (reaction/status tick) must
    // not repaint neighbouring bubbles while scrolling.
    return RepaintBoundary(
      child: Dismissible(
        key: ValueKey<String>('inbox-msg-${m.id}'),
        direction: DismissDirection.startToEnd,
        confirmDismiss: (_) async {
          setState(() => _replyTo = m);
          return false;
        },
        background: const Align(
          alignment: Alignment.centerLeft,
          child: Padding(
            padding: EdgeInsets.only(left: 16),
            child: Icon(Icons.reply_outlined),
          ),
        ),
        child: GestureDetector(
          onTap:
              _real &&
                  !m.fromCustomer &&
                  (m.status == InboxMessageStatus.failed ||
                      m.status == InboxMessageStatus.sending)
              ? () => _retrySend(m)
              : null,
          onLongPressStart: _real && !m.deleted
              ? (details) =>
                    unawaited(_reactTo(m, anchor: details.globalPosition))
              : null,
          child: Align(
            alignment: mine ? Alignment.centerRight : Alignment.centerLeft,
            child: Container(
              constraints: BoxConstraints(
                maxWidth: MediaQuery.sizeOf(context).width * 0.78,
              ),
              margin: EdgeInsets.only(top: grouped ? 2 : 10, bottom: 2),
              // Messenger like/sticker-only: no boxed bubble,
              // the sticker itself is the message (Boss
              // 2027-01-01, premium exact).
              padding: _isStickerOnly(m)
                  ? EdgeInsets.zero
                  : const EdgeInsets.fromLTRB(12, 8, 12, 6),
              decoration: BoxDecoration(
                color: _isStickerOnly(m) ? Colors.transparent : bubbleColor,
                borderRadius: BorderRadius.only(
                  topLeft: const Radius.circular(18),
                  topRight: const Radius.circular(18),
                  bottomLeft: Radius.circular(mine ? 16 : 4),
                  bottomRight: Radius.circular(mine ? 4 : 16),
                ),
              ),
              // Shrink-wrap (Boss round-4: a "." bubble spanned
              // the full width because the timestamp Align
              // expanded the column). Content sizes the bubble;
              // time/status overlays bottom-right, Telegram-style.
              child: Stack(
                children: <Widget>[
                  Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      if (m.quote != null)
                        Container(
                          margin: const EdgeInsets.only(bottom: 6),
                          padding: const EdgeInsets.fromLTRB(8, 4, 8, 4),
                          decoration: BoxDecoration(
                            color: textColor.withValues(alpha: 0.12),
                            borderRadius: BorderRadius.circular(8),
                          ),
                          child: Text(
                            switch (m.quote!.trim().toLowerCase()) {
                              '[image]' || '[photo]' => strings.inboxPhoto,
                              '[voice]' ||
                              '[audio]' => strings.inboxVoiceMessage,
                              '[video]' => strings.inboxVideo,
                              '[file]' || '[document]' => strings.inboxFile,
                              _ => m.quote!,
                            },
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                            style: theme.textTheme.bodySmall?.copyWith(
                              color: textColor,
                            ),
                          ),
                        ),
                      if (m.isNote)
                        Padding(
                          padding: const EdgeInsets.only(bottom: 4),
                          child: Text(
                            strings.inboxInternalNote,
                            style: theme.textTheme.labelSmall?.copyWith(
                              color: textColor.withValues(alpha: 0.8),
                              fontWeight: FontWeight.w700,
                            ),
                          ),
                        ),
                      if (m.deleted)
                        Text(
                          strings.inboxDeletedMessage,
                          style: theme.textTheme.bodyMedium?.copyWith(
                            color: textColor.withValues(alpha: 0.7),
                            fontStyle: FontStyle.italic,
                          ),
                        )
                      else
                        _messageContent(m, textColor, entry: entry),
                      // Footer in flow (round-5: the overlay row
                      // overlapped text/reactions on short bubbles,
                      // e.g. an emoji bubble showed only "PM").
                      Padding(
                        padding: const EdgeInsets.only(top: 2, left: 24),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          mainAxisAlignment: MainAxisAlignment.end,
                          children: <Widget>[
                            for (final reaction in m.reactions)
                              Padding(
                                padding: const EdgeInsets.only(right: 4),
                                child: Text(reaction),
                              ),
                            Text(
                              strings.digits(m.timeLabel),
                              style: theme.textTheme.bodySmall?.copyWith(
                                color: textColor.withValues(alpha: 0.75),
                                fontSize: 11,
                              ),
                            ),
                            if (mine && !m.isNote) ...<Widget>[
                              const SizedBox(width: 4),
                              Icon(
                                // Truthful ticks: clock = queued,
                                // single = provider accepted,
                                // double = delivered/seen.
                                switch (m.status) {
                                  InboxMessageStatus.sending => Icons.schedule,
                                  InboxMessageStatus.failed =>
                                    Icons.error_outline,
                                  InboxMessageStatus.sent => Icons.done,
                                  InboxMessageStatus.delivered ||
                                  InboxMessageStatus.seen => Icons.done_all,
                                },
                                size: 15,
                                // Seen must read at a glance on the
                                // blue bubble: light-blue on blue
                                // was invisible (Boss). Seen = mint
                                // double tick, delivered = dim white
                                // double, sent = dim white single.
                                color: m.status == InboxMessageStatus.seen
                                    ? const Color(0xFF69F0AE)
                                    : m.status == InboxMessageStatus.failed
                                    ? theme.colorScheme.error
                                    : textColor.withValues(alpha: 0.65),
                              ),
                            ],
                          ],
                        ),
                      ),
                      if (m.status == InboxMessageStatus.failed &&
                          (m.lastError?.isNotEmpty ?? false))
                        Padding(
                          padding: const EdgeInsets.only(top: 2),
                          child: Text(
                            _friendlySendError(m.lastError),
                            style: theme.textTheme.bodySmall?.copyWith(
                              color: theme.colorScheme.error,
                              fontSize: 11,
                            ),
                          ),
                        ),
                      // Explicit retry footer: tapping the bubble
                      // never reaches _retrySend on media bubbles
                      // (image/voice/file inner tap targets win the
                      // gesture arena), so failed/sending media had
                      // no reachable retry at all.
                      if (_real &&
                          mine &&
                          (m.status == InboxMessageStatus.failed ||
                              m.status == InboxMessageStatus.sending))
                        Align(
                          alignment: Alignment.centerRight,
                          child: TextButton.icon(
                            onPressed: () => _retrySend(m),
                            icon: const Icon(Icons.refresh, size: 14),
                            label: Text(strings.inboxRetry),
                            style: TextButton.styleFrom(
                              foregroundColor: textColor,
                              minimumSize: const Size(0, 28),
                              padding: const EdgeInsets.symmetric(
                                horizontal: 6,
                              ),
                              tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                              textStyle: const TextStyle(
                                fontSize: 11.5,
                                fontWeight: FontWeight.w700,
                              ),
                            ),
                          ),
                        ),
                    ],
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }

  /// Long-press: Telegram/Messenger-style reaction pill anchored
  /// at the message (spring scale+fade, haptic), with Reply/Copy
  /// actions under it. Tap outside dismisses (Boss 2026-12-28:
  /// bottom-sheet reactions were neither smooth nor beautiful).
  Future<void> _reactTo(InboxMessage m, {Offset? anchor}) async {
    const emojis = <String>['❤️', '👍', '😂', '😮', '😢', '🙏'];
    HapticFeedback.mediumImpact();
    final strings = context.strings;
    final size = MediaQuery.sizeOf(context);
    final picked = await showGeneralDialog<String>(
      context: context,
      barrierDismissible: true,
      barrierLabel: strings.cancel,
      barrierColor: Colors.black.withValues(alpha: 0.25),
      transitionDuration: const Duration(milliseconds: 220),
      transitionBuilder: (context, animation, secondary, child) {
        final curved = CurvedAnimation(
          parent: animation,
          curve: Curves.easeOutBack,
          reverseCurve: Curves.easeIn,
        );
        return FadeTransition(
          opacity: animation,
          child: ScaleTransition(scale: curved, child: child),
        );
      },
      pageBuilder: (dialogContext, animation, secondary) {
        final theme = Theme.of(dialogContext);
        const pillWidth = 288.0;
        final left = ((anchor?.dx ?? size.width / 2) - pillWidth / 2).clamp(
          12.0,
          size.width - pillWidth - 12,
        );
        final top = ((anchor?.dy ?? size.height / 2) - 128).clamp(
          48.0,
          size.height - 190,
        );
        return Stack(
          children: <Widget>[
            Positioned(
              left: left,
              top: top,
              width: pillWidth,
              child: Material(
                color: Colors.transparent,
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 8,
                        vertical: 6,
                      ),
                      decoration: BoxDecoration(
                        color: theme.colorScheme.surface,
                        borderRadius: BorderRadius.circular(999),
                        boxShadow: <BoxShadow>[
                          BoxShadow(
                            color: theme.colorScheme.shadow.withValues(
                              alpha: 0.22,
                            ),
                            blurRadius: 18,
                            offset: const Offset(0, 6),
                          ),
                        ],
                      ),
                      child: Row(
                        mainAxisAlignment: MainAxisAlignment.spaceBetween,
                        children: <Widget>[
                          for (final emoji in emojis)
                            InkWell(
                              customBorder: const CircleBorder(),
                              onTap: () =>
                                  Navigator.of(dialogContext).pop(emoji),
                              child: Container(
                                width: 42,
                                height: 42,
                                alignment: Alignment.center,
                                decoration: m.reactions.contains(emoji)
                                    ? BoxDecoration(
                                        color:
                                            theme.colorScheme.primaryContainer,
                                        shape: BoxShape.circle,
                                      )
                                    : null,
                                child: Text(
                                  emoji,
                                  style: const TextStyle(fontSize: 24),
                                ),
                              ),
                            ),
                        ],
                      ),
                    ),
                    const SizedBox(height: 8),
                    Container(
                      decoration: BoxDecoration(
                        color: theme.colorScheme.surface,
                        borderRadius: BorderRadius.circular(18),
                        boxShadow: <BoxShadow>[
                          BoxShadow(
                            color: theme.colorScheme.shadow.withValues(
                              alpha: 0.18,
                            ),
                            blurRadius: 14,
                            offset: const Offset(0, 4),
                          ),
                        ],
                      ),
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: <Widget>[
                          ListTile(
                            dense: true,
                            leading: const Icon(Icons.reply_outlined),
                            title: Text(strings.inboxReply),
                            onTap: () {
                              Navigator.of(dialogContext).pop();
                              setState(() => _replyTo = m);
                            },
                          ),
                          ListTile(
                            dense: true,
                            leading: const Icon(Icons.copy_outlined),
                            title: Text(strings.inboxCopy),
                            onTap: () {
                              Navigator.of(dialogContext).pop();
                              unawaited(
                                Clipboard.setData(ClipboardData(text: m.body)),
                              );
                            },
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ],
        );
      },
    );
    if (picked == null || !mounted) return;
    final open = _open;
    if (open == null) return;
    // Toggle: same emoji again removes (empty emoji route truth).
    final emoji = m.reactions.contains(picked) ? '' : picked;
    try {
      final json = await _api.react(
        conversationId: open.id,
        messageId: m.id,
        emoji: emoji,
      );
      if (!mounted) return;
      final reactionsRaw = json['reactions'];
      setState(() {
        final thread = _messages[open.id];
        if (thread != null) {
          _messages[open.id] = applyMessagePatch(
            thread,
            messageId: m.id,
            reactions: reactionsRaw is List
                ? <String>[
                    for (final entry in reactionsRaw)
                      if (entry is Map && entry['emoji'] is String)
                        entry['emoji'] as String,
                  ]
                : (emoji.isEmpty ? const <String>[] : <String>[emoji]),
          );
        }
      });
    } catch (_) {
      if (mounted) _snack(context.strings.inboxLoadFailed);
    }
  }

  Widget _waveform(Color color, {double progress = 0}) {
    const heights = <double>[8, 14, 20, 12, 18, 10, 16, 9, 15, 11, 17, 13];
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        for (var i = 0; i < heights.length; i++)
          Container(
            width: 3,
            height: heights[i],
            margin: const EdgeInsets.only(right: 2),
            decoration: BoxDecoration(
              color: color.withValues(
                alpha: (i + 1) / heights.length <= progress ? 1 : 0.45,
              ),
              borderRadius: BorderRadius.circular(2),
            ),
          ),
      ],
    );
  }

  /// View-only permission: honest bar instead of a composer
  /// that would fail on send.
  Widget _viewOnlyBar(AppStrings strings) {
    final theme = Theme.of(context);
    return SafeArea(
      top: false,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(12, 6, 12, 10),
        child: Container(
          decoration: BoxDecoration(
            color: theme.colorScheme.surfaceContainerLow,
            borderRadius: BorderRadius.circular(999),
          ),
          padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
          child: Row(
            children: <Widget>[
              Icon(
                Icons.lock_outline,
                size: 18,
                color: theme.colorScheme.onSurfaceVariant,
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  strings.inboxViewOnly,
                  style: TextStyle(
                    fontSize: 13.5,
                    color: theme.colorScheme.onSurfaceVariant,
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _composerBar(InboxConversation c, AppStrings strings) {
    final theme = Theme.of(context);
    final text = _composer.text;
    final savedSource = _real
        ? _savedReplies.map((r) => r.body).toList(growable: false)
        : InboxSeedData.savedReplies;
    final saved = text.startsWith('/')
        ? savedSource
              .where(
                (r) => r.toLowerCase().contains(
                  text.substring(1).trim().toLowerCase(),
                ),
              )
              .toList(growable: false)
        : const <String>[];
    return SafeArea(
      top: false,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          if (saved.isNotEmpty)
            ConstrainedBox(
              constraints: const BoxConstraints(maxHeight: 180),
              child: ListView.builder(
                shrinkWrap: true,
                itemCount: saved.length + 1,
                itemBuilder: (context, index) {
                  if (index == 0) {
                    return ListTile(
                      dense: true,
                      title: Text(
                        strings.inboxSavedReplies,
                        style: theme.textTheme.labelLarge,
                      ),
                    );
                  }
                  final reply = saved[index - 1];
                  return ListTile(
                    dense: true,
                    leading: const Icon(Icons.bolt_outlined),
                    title: Text(reply, maxLines: 2),
                    onTap: () {
                      _composer.text = reply;
                      _composer.selection = TextSelection.collapsed(
                        offset: reply.length,
                      );
                      _composerRevision.value++;
                    },
                  );
                },
              ),
            ),
          if (_replyTo != null)
            // Quote bar: X cancels the quote only (draft kept),
            // swipe-down also cancels — accidental swipe-to-reply
            // must be undoable (Boss 2026-12-28).
            GestureDetector(
              onVerticalDragEnd: (details) {
                if ((details.primaryVelocity ?? 0) > 120) {
                  setState(() => _replyTo = null);
                }
              },
              child: Container(
                margin: const EdgeInsets.fromLTRB(12, 6, 12, 0),
                padding: const EdgeInsets.fromLTRB(10, 6, 4, 6),
                decoration: BoxDecoration(
                  color: theme.colorScheme.surfaceContainerHigh,
                  borderRadius: BorderRadius.circular(14),
                ),
                child: Row(
                  children: <Widget>[
                    Container(
                      width: 3,
                      height: 28,
                      decoration: BoxDecoration(
                        color: theme.colorScheme.primary,
                        borderRadius: BorderRadius.circular(2),
                      ),
                    ),
                    const SizedBox(width: 8),
                    const Icon(Icons.reply_outlined, size: 18),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        _replyTo!.body,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    IconButton(
                      tooltip: strings.inboxCancelReply,
                      style: IconButton.styleFrom(
                        backgroundColor:
                            theme.colorScheme.surfaceContainerHighest,
                        fixedSize: const Size(32, 32),
                        minimumSize: const Size(32, 32),
                        padding: EdgeInsets.zero,
                      ),
                      icon: const Icon(Icons.close, size: 18),
                      onPressed: () => setState(() => _replyTo = null),
                    ),
                  ],
                ),
              ),
            ),
          if (_recording || _voicePreviewPath != null) _voiceBar(c, strings),
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 6, 12, 10),
            child: Container(
              decoration: BoxDecoration(
                color: theme.colorScheme.surface,
                borderRadius: BorderRadius.circular(999),
                boxShadow: <BoxShadow>[
                  BoxShadow(
                    color: theme.colorScheme.shadow.withValues(alpha: 0.14),
                    blurRadius: 14,
                    offset: const Offset(0, 4),
                  ),
                ],
              ),
              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 4),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.end,
                children: <Widget>[
                  // Composer options (Boss round-7): the 3
                  // options (saved replies, emoji on desktop,
                  // attach) small + minimal, grouped in one
                  // pill on ONE side; the other side stays
                  // clean — text + mic/send only.
                  Container(
                    key: const ValueKey<String>('composer-options'),
                    decoration: BoxDecoration(
                      color: theme.colorScheme.surfaceContainerLow,
                      borderRadius: BorderRadius.circular(999),
                    ),
                    padding: const EdgeInsets.symmetric(horizontal: 2),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        IconButton(
                          tooltip: strings.inboxSavedReplies,
                          iconSize: 19,
                          visualDensity: VisualDensity.compact,
                          style: IconButton.styleFrom(
                            fixedSize: const Size(34, 34),
                            minimumSize: const Size(34, 34),
                            padding: EdgeInsets.zero,
                            foregroundColor: theme.colorScheme.onSurfaceVariant,
                          ),
                          icon: const Icon(Icons.bolt_outlined),
                          onPressed: () =>
                              unawaited(_savedReplySheet(c, strings)),
                        ),
                        // No emoji button on mobile (keyboard has
                        // emoji, space is precious — Boss
                        // 2026-12-28). Desktop keeps one.
                        if (MediaQuery.sizeOf(context).width >= 700)
                          IconButton(
                            iconSize: 19,
                            visualDensity: VisualDensity.compact,
                            style: IconButton.styleFrom(
                              fixedSize: const Size(34, 34),
                              minimumSize: const Size(34, 34),
                              padding: EdgeInsets.zero,
                              foregroundColor:
                                  theme.colorScheme.onSurfaceVariant,
                            ),
                            icon: const Icon(Icons.emoji_emotions_outlined),
                            onPressed: () => _emojiPicker(),
                          ),
                        // Attach: image/file upload + create order
                        // are real. Catalog send stays hidden in
                        // real mode (backend drops the snapshot).
                        IconButton(
                          tooltip: strings.inboxAttach,
                          iconSize: 20,
                          visualDensity: VisualDensity.compact,
                          style: IconButton.styleFrom(
                            fixedSize: const Size(34, 34),
                            minimumSize: const Size(34, 34),
                            padding: EdgeInsets.zero,
                            foregroundColor: theme.colorScheme.onSurfaceVariant,
                          ),
                          icon: _uploading
                              ? const SizedBox(
                                  width: 17,
                                  height: 17,
                                  child: CircularProgressIndicator(
                                    strokeWidth: 2,
                                  ),
                                )
                              : const Icon(Icons.add_circle_outline),
                          onPressed: _uploading
                              ? null
                              : () => _attachSheet(c, strings),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(width: 4),
                  Expanded(
                    child: Focus(
                      onKeyEvent: (node, event) {
                        if (event is KeyDownEvent &&
                            event.logicalKey == LogicalKeyboardKey.escape &&
                            _replyTo != null) {
                          setState(() => _replyTo = null);
                          return KeyEventResult.handled;
                        }
                        return KeyEventResult.ignored;
                      },
                      child: TextField(
                        controller: _composer,
                        minLines: 1,
                        maxLines: 5,
                        onChanged: _onComposerChanged,
                        style: const TextStyle(fontSize: 15.5),
                        decoration: InputDecoration(
                          hintText: strings.inboxComposerHint,
                          hintStyle: TextStyle(
                            fontSize: 15.5,
                            color: theme.colorScheme.onSurfaceVariant,
                          ),
                          isDense: true,
                          filled: false,
                          contentPadding: const EdgeInsets.symmetric(
                            horizontal: 6,
                            vertical: 10,
                          ),
                          border: InputBorder.none,
                          enabledBorder: InputBorder.none,
                          focusedBorder: InputBorder.none,
                        ),
                      ),
                    ),
                  ),
                  const SizedBox(width: 6),
                  AnimatedSwitcher(
                    duration: const Duration(milliseconds: 160),
                    child: text.trim().isEmpty
                        ? GestureDetector(
                            key: const ValueKey<String>('mic'),
                            onTap: () =>
                                unawaited(_startRecording(c, locked: true)),
                            onLongPressStart: (_) =>
                                unawaited(_startRecording(c)),
                            onLongPressMoveUpdate: (details) {
                              final dx = details.offsetFromOrigin.dx;
                              final dy = details.offsetFromOrigin.dy;
                              if (dy < -56 && !_voiceLocked) {
                                setState(() => _voiceLocked = true);
                                HapticFeedback.mediumImpact();
                              }
                              final armed = dx < -64 && !_voiceLocked;
                              if (armed != _voiceCancelArmed) {
                                setState(() => _voiceCancelArmed = armed);
                                if (armed) HapticFeedback.heavyImpact();
                              }
                            },
                            onLongPressEnd: (_) => _onVoiceHoldEnd(c),
                            onLongPressCancel: () => _onVoiceHoldEnd(c),
                            child: AnimatedScale(
                              scale: _recording && !_voiceLocked ? 1.35 : 1,
                              duration: const Duration(milliseconds: 220),
                              curve: Curves.easeOut,
                              child: Container(
                                width: 40,
                                height: 40,
                                decoration: BoxDecoration(
                                  color: _voiceCancelArmed
                                      ? theme.colorScheme.error
                                      : theme.colorScheme.primary,
                                  shape: BoxShape.circle,
                                ),
                                child: Icon(
                                  _voiceCancelArmed
                                      ? Icons.delete_outline
                                      : Icons.mic_none_outlined,
                                  size: 21,
                                  color: theme.colorScheme.onPrimary,
                                ),
                              ),
                            ),
                          )
                        : IconButton.filled(
                            key: const ValueKey<String>('send'),
                            iconSize: 20,
                            style: IconButton.styleFrom(
                              fixedSize: const Size(40, 40),
                              minimumSize: const Size(40, 40),
                              padding: EdgeInsets.zero,
                            ),
                            icon: const Icon(Icons.send),
                            onPressed: _send,
                          ),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }

  /// Telegram-style attach sheet: recent gallery grid (camera
  /// tile first, multi-select circles), selected preview +
  /// caption + send, bottom option row with only real options
  /// (Gallery/File/Create order/Saved reply; catalog only when
  /// supported). No fake Location/Contact/Music.
  void _attachSheet(InboxConversation c, AppStrings strings) {
    if (!_canSend) return;
    final mobile = MediaQuery.sizeOf(context).width < 700;
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(24)),
      ),
      builder: (sheetContext) => _AttachSheet(
        strings: strings,
        mobile: mobile,
        showCatalog: !_real,
        onCamera: () async {
          Navigator.of(sheetContext).pop();
          if (!_real) {
            _snack(strings.inboxCamera);
            return;
          }
          // Shrink like web prepareChatImage: server image cap is
          // 5 MB, raw phone photos routinely exceed it (round-5
          // "Upload failed" on most gallery picks).
          final picked = await ImagePicker().pickImage(
            source: ImageSource.camera,
            maxWidth: 1600,
            maxHeight: 1600,
            imageQuality: 85,
          );
          if (picked == null || !mounted) return;
          final bytes = await picked.readAsBytes();
          if (!mounted) return;
          await _uploadAndSend(
            c,
            bytes: bytes,
            filename: picked.name,
            mimeType: picked.mimeType ?? mimeForFilename(picked.name),
          );
        },
        onGalleryFile: () {
          Navigator.of(sheetContext).pop();
          if (_real) {
            unawaited(_pickAndSend(c, imagesOnly: true));
          } else {
            _snack(strings.inboxGallery);
          }
        },
        onFile: () {
          Navigator.of(sheetContext).pop();
          if (_real) {
            unawaited(_pickAndSend(c, imagesOnly: false));
          } else {
            _snack(strings.inboxAttachFile);
          }
        },
        onCreateOrder: () {
          Navigator.of(sheetContext).pop();
          if (_real) {
            unawaited(_createOrderFlow(c));
          } else {
            _snack(strings.inboxCreateOrder);
          }
        },
        onSavedReply: () {
          Navigator.of(sheetContext).pop();
          unawaited(_savedReplySheet(c, strings));
        },
        onCatalog: () {
          Navigator.of(sheetContext).pop();
          _snack(strings.inboxAttachCatalog);
        },
        onSendPhotos: (assets, caption) async {
          Navigator.of(sheetContext).pop();
          if (!_real) {
            _snack(strings.inboxGallery);
            return;
          }
          var first = true;
          for (final asset in assets) {
            // 1600px JPEG (web parity) instead of the multi-MB
            // original that the 5 MB server cap rejects.
            final bytes = await asset.thumbnailDataWithSize(
              const ThumbnailSize(1600, 1600),
              quality: 85,
            );
            if (bytes == null || !mounted) continue;
            await _uploadAndSend(
              c,
              bytes: bytes,
              filename: 'photo-${asset.id}.jpg',
              mimeType: 'image/jpeg',
              caption: first ? caption : '',
            );
            first = false;
          }
        },
      ),
    );
  }

  // ---- Phase 3 work tools ------------------------------------------------

  Future<void> _pickAndSend(
    InboxConversation c, {
    required bool imagesOnly,
  }) async {
    if (imagesOnly) {
      final picked = await ImagePicker().pickImage(
        source: ImageSource.gallery,
        maxWidth: 1600,
        maxHeight: 1600,
        imageQuality: 85,
      );
      if (picked == null || !mounted) return;
      final bytes = await picked.readAsBytes();
      if (!mounted) return;
      await _uploadAndSend(
        c,
        bytes: bytes,
        filename: picked.name,
        mimeType: picked.mimeType ?? mimeForFilename(picked.name),
      );
      return;
    }
    final picked = await openFile(
      acceptedTypeGroups: <XTypeGroup>[
        XTypeGroup(
          label: imagesOnly ? 'images' : 'files',
          extensions: imagesOnly
              ? const <String>['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif']
              : const <String>[
                  'jpg',
                  'jpeg',
                  'png',
                  'webp',
                  'gif',
                  'avif',
                  'mp4',
                  'webm',
                  'mov',
                  'pdf',
                  'doc',
                  'docx',
                  'xls',
                  'xlsx',
                  'ppt',
                  'pptx',
                  'txt',
                  'csv',
                ],
        ),
      ],
    );
    if (picked == null || !mounted) return;
    final bytes = await picked.readAsBytes();
    if (!mounted) return;
    await _uploadAndSend(
      c,
      bytes: bytes,
      filename: picked.name,
      mimeType: picked.mimeType ?? mimeForFilename(picked.name),
    );
  }

  /// Upload through the staff endpoint, then send the returned
  /// attachment as an optimistic bubble (same idempotency path as
  /// text). Upload failure = snack, nothing faked.
  Future<void> _uploadAndSend(
    InboxConversation c, {
    required List<int> bytes,
    required String filename,
    required String mimeType,
    int? durationSeconds,
    String caption = '',
  }) async {
    final strings = context.strings;
    if (_windowBlockedSnack(c)) return;
    // Server caps (chat_upload.rs): image/voice 5 MB, video
    // 10 MB, file 16 MB. Fail fast with the real reason instead
    // of a generic upload error after a long transfer.
    final capMb = mimeType.startsWith('video/')
        ? 10
        : mimeType.startsWith('image/') || mimeType.startsWith('audio/')
        ? 5
        : 16;
    if (bytes.length > capMb * 1024 * 1024) {
      _snack('${strings.inboxUploadFailed} (${capMb}MB)');
      return;
    }
    // Same rule as text: service starts in the tap, before the
    // persist/upload awaits, so leaving mid-upload keeps it going.
    InboxBackgroundSend.start(title: strings.inboxSendingMessage);
    // Optimistic bubble + persisted upload BEFORE the transfer:
    // leaving the app mid-upload keeps it going under the dataSync
    // foreground service, and process death retries from the
    // stored copy on relaunch — the voice/photo is never lost
    // with only a snack to show for it (Boss 2026-12-30).
    final clientMessageId =
        'app-${DateTime.now().microsecondsSinceEpoch}-${_sendSeq++}';
    final kind = mimeType.startsWith('audio/')
        ? 'voice'
        : mimeType.startsWith('image/')
        ? 'image'
        : mimeType.startsWith('video/')
        ? 'video'
        : 'file';
    if (kind == 'image') _localImageBytes[clientMessageId] = bytes;
    _pendingUploadBytes[clientMessageId] = bytes;
    final orgKey = await _resolveOrgKey();
    final storedPath = await _outbox.saveUploadBytes(
      clientMessageId,
      filename,
      bytes,
    );
    final pending = PendingInboxSend(
      orgKey: orgKey,
      conversationId: c.id,
      clientMessageId: clientMessageId,
      body: caption,
      uploadFilePath: storedPath,
      uploadFilename: filename,
      uploadMimeType: mimeType,
      uploadDurationSeconds: durationSeconds,
      createdAtMs: DateTime.now().millisecondsSinceEpoch,
    );
    _pendingSends[clientMessageId] = pending;
    // Persist BEFORE the mounted check: leaving the page during
    // the byte-copy used to orphan the stored file with no outbox
    // row, so the tapped upload silently never sent.
    await _outbox.upsert(pending);
    final optimistic = InboxMessage(
      id: 'optimistic:$clientMessageId',
      conversationId: c.id,
      body: caption,
      fromCustomer: false,
      timeLabel: formatMessageTime(DateTime.now()),
      createdAt: DateTime.now().toUtc(),
      status: InboxMessageStatus.sending,
      clientMessageId: clientMessageId,
      isImage: kind == 'image',
      isVoice: kind == 'voice',
      voiceSeconds: durationSeconds ?? 0,
      attachmentUrl: storedPath == null ? null : 'local:$storedPath',
      attachmentKind: kind,
      attachmentName: filename,
      attachmentMimeType: mimeType,
      attachmentSizeBytes: bytes.length,
    );
    if (!mounted) {
      // Page gone but the send was tapped: deliver from the
      // persisted entry (settle/snack are mounted-guarded).
      unawaited(_deliver(optimistic, pending: pending));
      return;
    }
    setState(() {
      _uploading = true;
      _messages[c.id] = <InboxMessage>[...?_messages[c.id], optimistic];
    });
    try {
      await _deliver(optimistic, pending: pending);
    } finally {
      if (mounted) setState(() => _uploading = false);
    }
  }

  /// Telegram voice bar. Fixed height — composer never jumps.
  ///
  /// Boss 2026-12-30: the waveform painted OVER the pause/save
  /// icons (fixed-width bars overflowed their Expanded slot on a
  /// narrow phone), and the stop/save icon plus a play triangle
  /// for both "resume recording" and "play preview" confused.
  /// Now: no save/stop icon at all; the waveform is clipped to
  /// exactly the width it is given; and the three actions are
  /// distinct in icon, colour and place —
  /// - recording: soft-circle pause (right) = pause recording;
  /// - paused: filled play (left) = play preview, red mic
  ///   (right) = resume recording the same take;
  /// - preview: filled play/pause (left) = preview playback.
  /// Every button is a fixed 40dp target with a BN/EN tooltip.
  Widget _voiceBar(InboxConversation c, AppStrings strings) {
    final theme = Theme.of(context);
    final preview = _voicePreviewPath != null;
    final paused = !preview && _voiceLocked && _voicePaused;
    final seconds = preview ? _voicePreviewSeconds : _recordSeconds;
    final mm = strings.digits((seconds ~/ 60).toString().padLeft(2, '0'));
    final ss = strings.digits((seconds % 60).toString().padLeft(2, '0'));

    Widget roundButton({
      required String tooltip,
      required IconData icon,
      required VoidCallback onPressed,
      Color? background,
      Color? foreground,
      bool filled = false,
    }) {
      final style = IconButton.styleFrom(
        fixedSize: const Size(40, 40),
        minimumSize: const Size(40, 40),
        padding: EdgeInsets.zero,
        backgroundColor: background,
        foregroundColor: foreground,
      );
      return filled
          ? IconButton.filled(
              tooltip: tooltip,
              iconSize: 21,
              style: style,
              icon: Icon(icon),
              onPressed: onPressed,
            )
          : IconButton(
              tooltip: tooltip,
              iconSize: 21,
              style: style,
              icon: Icon(icon),
              onPressed: onPressed,
            );
    }

    return Container(
      height: 56,
      margin: const EdgeInsets.fromLTRB(12, 6, 12, 2),
      padding: const EdgeInsets.symmetric(horizontal: 6),
      decoration: BoxDecoration(
        color: theme.colorScheme.surface,
        borderRadius: BorderRadius.circular(999),
        boxShadow: <BoxShadow>[
          BoxShadow(
            color: theme.colorScheme.shadow.withValues(alpha: 0.14),
            blurRadius: 14,
            offset: const Offset(0, 4),
          ),
        ],
      ),
      child: Row(
        children: <Widget>[
          roundButton(
            tooltip: strings.inboxDeleteRecording,
            icon: Icons.delete_outline,
            foreground: _voiceCancelArmed
                ? theme.colorScheme.error
                : theme.colorScheme.onSurfaceVariant,
            onPressed: () => unawaited(_cancelRecording()),
          ),
          if (preview)
            roundButton(
              tooltip: _voicePreviewPlaying
                  ? strings.inboxPausePreview
                  : strings.inboxPlayPreview,
              icon: _voicePreviewPlaying ? Icons.pause : Icons.play_arrow,
              filled: true,
              onPressed: () => unawaited(_togglePreview()),
            )
          else if (paused)
            roundButton(
              tooltip: strings.inboxPlayPreview,
              icon: Icons.play_arrow,
              filled: true,
              onPressed: () => unawaited(_previewFromPaused(c)),
            )
          else
            SizedBox(
              width: 40,
              height: 40,
              child: Center(child: _PulseDot(active: !_voicePaused)),
            ),
          SizedBox(
            width: 42,
            child: Text(
              '$mm:$ss',
              textAlign: TextAlign.center,
              style: const TextStyle(
                fontSize: 14,
                fontWeight: FontWeight.w700,
                fontFeatures: <FontFeature>[FontFeature.tabularFigures()],
              ),
            ),
          ),
          const SizedBox(width: 4),
          Expanded(child: _amplitudeBars(theme)),
          const SizedBox(width: 4),
          if (!preview && !_voiceLocked)
            Text(
              _voiceCancelArmed ? '‹‹‹' : '‹  🔒 ↑',
              style: TextStyle(
                fontSize: 12,
                color: _voiceCancelArmed
                    ? theme.colorScheme.error
                    : theme.colorScheme.onSurfaceVariant,
              ),
            ),
          if (!preview && _voiceLocked && !_voicePaused)
            roundButton(
              tooltip: strings.inboxPauseRecording,
              icon: Icons.pause,
              background: theme.colorScheme.surfaceContainerHighest,
              foreground: theme.colorScheme.onSurface,
              onPressed: () => unawaited(_togglePauseRecording()),
            ),
          if (paused)
            roundButton(
              tooltip: strings.inboxResumeRecording,
              icon: Icons.mic,
              background: theme.colorScheme.errorContainer,
              foreground: theme.colorScheme.error,
              onPressed: () => unawaited(_togglePauseRecording()),
            ),
          if (preview || _voiceLocked) ...<Widget>[
            const SizedBox(width: 4),
            roundButton(
              tooltip: strings.inboxSendVoice,
              icon: Icons.send,
              filled: true,
              onPressed: () =>
                  unawaited(preview ? _sendPreview(c) : _stopAndSendVoice(c)),
            ),
          ],
        ],
      ),
    );
  }

  /// Live waveform, clipped to its slot: only as many bars as fit
  /// are built (latest levels), so it can never paint over the
  /// pause/resume/send buttons on a narrow phone again.
  Widget _amplitudeBars(ThemeData theme) {
    return LayoutBuilder(
      builder: (context, constraints) {
        const barPitch = 5.0; // 3dp bar + 2dp gap
        final maxBars = (constraints.maxWidth / barPitch).floor();
        if (maxBars <= 0) return const SizedBox(height: 28);
        final bars = _amplitudes.length > maxBars
            ? _amplitudes.sublist(_amplitudes.length - maxBars)
            : _amplitudes;
        return ClipRect(
          child: SizedBox(
            height: 28,
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.center,
              children: <Widget>[
                for (var i = 0; i < bars.length; i++)
                  Container(
                    width: 3,
                    height: 4 + bars[i] * 24,
                    margin: EdgeInsets.only(
                      right: i == bars.length - 1 ? 0 : 2,
                    ),
                    decoration: BoxDecoration(
                      color: theme.colorScheme.primary.withValues(alpha: 0.85),
                      borderRadius: BorderRadius.circular(2),
                    ),
                  ),
              ],
            ),
          ),
        );
      },
    );
  }

  /// Paused -> preview: finalise the take and play it. (Resume
  /// recording stays available until preview is tapped; the AAC
  /// container only becomes playable once finalised, and the
  /// server cannot merge segments — no fake continue-after-
  /// preview.) Delete and send remain on the bar throughout.
  Future<void> _previewFromPaused(InboxConversation c) async {
    await _stopToPreview(c);
    if (!mounted || _voicePreviewPath == null) return;
    await _togglePreview();
  }

  Future<void> _togglePauseRecording() async {
    if (!_real) {
      setState(() => _voicePaused = !_voicePaused);
      return;
    }
    try {
      if (_voicePaused) {
        await _recorder.resume();
      } else {
        await _recorder.pause();
      }
      if (mounted) setState(() => _voicePaused = !_voicePaused);
    } catch (error) {
      // Truthful, take kept: state stays exactly as it was (the
      // recorder did not pause/resume), never a silent no-op.
      Logger.error('InboxVoice', 'pause/resume failed', error);
      if (mounted) _snack(context.strings.inboxVoiceActionFailed);
    }
  }

  void _restartRecordTicker(InboxConversation c) {
    _recordTicker?.cancel();
    _recordTicker = Timer.periodic(const Duration(seconds: 1), (_) {
      if (!mounted || _voicePaused) return;
      setState(() => _recordSeconds++);
      if (_recordSeconds >= 120) unawaited(_stopAndSendVoice(c));
    });
  }

  Future<void> _stopToPreview(InboxConversation c) async {
    _recordTicker?.cancel();
    await _amplitudeSub?.cancel();
    String? path;
    Object? failure;
    if (_real) {
      try {
        path = await _recorder.stop();
      } catch (error) {
        failure = error;
      }
    } else {
      path = 'seed-preview';
    }
    if (!mounted) return;
    if (_real && (failure != null || path == null)) {
      // Stop failed: keep the take on the bar (paused/locked) so
      // the user can retry preview/send/delete — the old code
      // cleared recording with a null preview and the take
      // vanished with no message.
      Logger.error(
        'InboxVoice',
        'stop-to-preview failed',
        failure ?? StateError('recorder stop returned no path'),
      );
      setState(() {
        _recording = true;
        _voiceLocked = true;
        _voicePaused = true;
      });
      _restartRecordTicker(c);
      _snack(context.strings.inboxVoiceActionFailed);
      return;
    }
    setState(() {
      _recording = false;
      _voicePaused = false;
      _voicePreviewPath = path;
      _voicePreviewSeconds = _recordSeconds;
      _voicePreviewStarted = false;
      _voicePreviewPlaying = false;
    });
  }

  Future<void> _togglePreview() async {
    final path = _voicePreviewPath;
    if (path == null) return;
    if (_voicePreviewPlaying) {
      try {
        await _player.pause();
        if (mounted) setState(() => _voicePreviewPlaying = false);
      } catch (_) {
        if (mounted) _snack(context.strings.inboxVoiceActionFailed);
      }
      return;
    }
    if (!_real) {
      setState(() => _voicePreviewPlaying = true);
      return;
    }
    setState(() => _voicePreviewPlaying = true);
    try {
      if (_voicePreviewStarted) {
        // Resume where pause left it — play() restarted the take
        // from zero every time.
        await _player.resume();
      } else {
        _voicePreviewStarted = true;
        _player.onPlayerComplete.first.then((_) {
          _voicePreviewStarted = false;
          if (mounted) setState(() => _voicePreviewPlaying = false);
        }).ignore();
        await _player.play(DeviceFileSource(path));
      }
    } catch (_) {
      if (mounted) {
        setState(() => _voicePreviewPlaying = false);
        _snack(context.strings.inboxSendFailed);
      }
    }
  }

  Future<void> _sendPreview(InboxConversation c) async {
    final path = _voicePreviewPath;
    final seconds = _voicePreviewSeconds;
    HapticFeedback.lightImpact();
    if (path == null || seconds < 1) return;
    if (!_real) {
      setState(() {
        _voicePreviewPath = null;
        _voicePreviewPlaying = false;
        _voicePreviewStarted = false;
        _voiceLocked = false;
        _amplitudes.clear();
      });
      _snack(context.strings.inboxVoiceMessage);
      return;
    }
    await _player.stop().catchError((_) {});
    final List<int> bytes;
    try {
      bytes = await File(path).readAsBytes();
    } catch (error) {
      // Take kept on the bar; only clear it once bytes are safe.
      Logger.error('InboxVoice', 'preview read failed', error);
      if (mounted) _snack(context.strings.inboxVoiceActionFailed);
      return;
    }
    if (mounted) {
      setState(() {
        _voicePreviewPath = null;
        _voicePreviewPlaying = false;
        _voicePreviewStarted = false;
        _voiceLocked = false;
        _amplitudes.clear();
      });
    }
    unawaited(File(path).delete().catchError((_) => File(path)));
    if (!mounted) return;
    await _uploadAndSend(
      c,
      bytes: bytes,
      filename: 'voice.m4a',
      mimeType: 'audio/mp4',
      durationSeconds: seconds,
    );
  }

  /// Saved-reply picker: compact sheet, search, recent first, tap
  /// inserts for edit, row send icon sends immediately (guard:
  /// default tap never sends).
  Future<void> _savedReplySheet(InboxConversation c, AppStrings strings) async {
    final all = _real
        ? _savedReplies
              .map((r) => (title: r.title, body: r.body))
              .toList(growable: false)
        : InboxSeedData.savedReplies
              .map((body) => (title: '', body: body))
              .toList(growable: false);
    final sorted = <({String title, String body})>[
      ...all.where((r) => _recentSaved.contains(r.body)),
      ...all.where((r) => !_recentSaved.contains(r.body)),
    ];
    var query = '';
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(24)),
      ),
      builder: (sheetContext) {
        return StatefulBuilder(
          builder: (context, setSheet) {
            final rows = sorted
                .where(
                  (r) =>
                      query.isEmpty ||
                      r.title.toLowerCase().contains(query) ||
                      r.body.toLowerCase().contains(query),
                )
                .toList(growable: false);
            return SizedBox(
              height: MediaQuery.sizeOf(context).height * 0.55,
              child: Column(
                children: <Widget>[
                  Padding(
                    padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
                    child: TextField(
                      autofocus: true,
                      onChanged: (value) =>
                          setSheet(() => query = value.trim().toLowerCase()),
                      decoration: InputDecoration(
                        hintText: strings.inboxSavedReplies,
                        prefixIcon: const Icon(Icons.search, size: 20),
                        isDense: true,
                        filled: true,
                        border: OutlineInputBorder(
                          borderRadius: BorderRadius.circular(12),
                          borderSide: BorderSide.none,
                        ),
                        enabledBorder: OutlineInputBorder(
                          borderRadius: BorderRadius.circular(12),
                          borderSide: BorderSide.none,
                        ),
                      ),
                    ),
                  ),
                  Expanded(
                    child: rows.isEmpty
                        ? Center(child: Text(strings.inboxEmptyFolder))
                        : ListView.builder(
                            itemCount: rows.length,
                            itemBuilder: (context, index) {
                              final reply = rows[index];
                              return ListTile(
                                dense: true,
                                leading: const Icon(Icons.bolt_outlined),
                                title: Text(
                                  reply.title.isEmpty
                                      ? reply.body
                                      : reply.title,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: const TextStyle(
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                                subtitle: reply.title.isEmpty
                                    ? null
                                    : Text(
                                        reply.body,
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                      ),
                                trailing: IconButton(
                                  icon: const Icon(Icons.send, size: 19),
                                  onPressed: () {
                                    Navigator.of(sheetContext).pop();
                                    _useSavedReply(reply.body, send: true);
                                  },
                                ),
                                onTap: () {
                                  Navigator.of(sheetContext).pop();
                                  _useSavedReply(reply.body, send: false);
                                },
                              );
                            },
                          ),
                  ),
                ],
              ),
            );
          },
        );
      },
    );
  }

  void _useSavedReply(String body, {required bool send}) {
    _recentSaved
      ..remove(body)
      ..insert(0, body);
    if (send) {
      _composer.text = body;
      _send();
    } else {
      _composer.text = body;
      _composer.selection = TextSelection.collapsed(offset: body.length);
      _composerRevision.value++;
    }
  }

  /// Mic permission flow (Boss round-7 root fix).
  ///
  /// Proven root of "manually granted in Settings, still denied
  /// toast": native check said granted, then a SECOND gate —
  /// `AudioRecorder.hasPermission(request: true)` — ran anyway
  /// and its false/exception (coerced to false) showed the
  /// denied toast. A second masking path: after Open settings,
  /// recheck ran immediately (startActivity returns at once,
  /// before the user grants anything) and `ensure()` could fire
  /// a request while backgrounded.
  ///
  /// Now the native Android state is the only authority
  /// (micDecision): granted -> record straight; denied / fresh
  /// install -> Android system dialog directly on tap, allow ->
  /// record; permanently denied -> settings sheet + recheck
  /// only after the app resumes; channel unknown -> recorder
  /// prompt fallback. No path shows a denied toast.
  static const InboxPermissions _permissions = InboxPermissions();

  Future<bool> _recorderFallbackGrant() async {
    try {
      return await _recorder.hasPermission(request: true);
    } catch (error) {
      Logger.error('InboxVoice', 'recorder hasPermission failed', error);
      return false;
    }
  }

  /// Wait until the app is resumed again (returning from Android
  /// Settings). Completes false if settings never took us away
  /// (open failed) so the caller never hangs.
  Future<bool> _waitForResume() async {
    final completer = Completer<bool>();
    var sawPause = false;
    final listener = AppLifecycleListener(
      onStateChange: (state) {
        if (state == AppLifecycleState.paused ||
            state == AppLifecycleState.inactive ||
            state == AppLifecycleState.hidden) {
          sawPause = true;
        }
        if (state == AppLifecycleState.resumed &&
            sawPause &&
            !completer.isCompleted) {
          completer.complete(true);
        }
      },
    );
    // If nothing paused us within a beat, settings did not open.
    unawaited(
      Future<void>.delayed(const Duration(milliseconds: 900), () {
        if (!sawPause && !completer.isCompleted) completer.complete(false);
      }),
    );
    try {
      return await completer.future.timeout(
        const Duration(minutes: 5),
        onTimeout: () => false,
      );
    } finally {
      listener.dispose();
    }
  }

  Future<({bool granted, bool prompted})> _ensureMicPermission(
    AppStrings strings,
  ) async {
    var state = await _permissions.check(InboxPermission.microphone);
    switch (micDecision(state)) {
      case MicDecision.record:
        return (granted: true, prompted: false);
      case MicDecision.recorderFallback:
        return (granted: await _recorderFallbackGrant(), prompted: true);
      case MicDecision.requestSystemDialog:
        // Fresh install / denied-once: direct system dialog.
        state = await _permissions.request(InboxPermission.microphone);
        if (micDecision(state) == MicDecision.record) {
          return (granted: true, prompted: true);
        }
        if (micDecision(state) == MicDecision.recorderFallback) {
          return (granted: await _recorderFallbackGrant(), prompted: true);
        }
      case MicDecision.openSettings:
        break;
    }
    if (!mounted) return (granted: false, prompted: true);
    final permanent = micDecision(state) == MicDecision.openSettings;
    final action = await showModalBottomSheet<String>(
      context: context,
      showDragHandle: true,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(24)),
      ),
      builder: (sheetContext) => SafeArea(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(20, 4, 20, 20),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: <Widget>[
              const Icon(Icons.mic_none_outlined, size: 36),
              const SizedBox(height: 12),
              Text(
                strings.inboxMicRationale,
                textAlign: TextAlign.center,
                style: const TextStyle(fontSize: 15),
              ),
              const SizedBox(height: 16),
              FilledButton(
                onPressed: () =>
                    Navigator.of(sheetContext)
                        .pop(permanent ? 'settings' : 'allow'),
                child: Text(
                  permanent
                      ? strings.inboxMicOpenSettings
                      : strings.inboxMicAllow,
                ),
              ),
              TextButton(
                onPressed: () => Navigator.of(sheetContext).pop('cancel'),
                child: Text(strings.cancel),
              ),
            ],
          ),
        ),
      ),
    );
    if (action == 'allow') {
      state = await _permissions.request(InboxPermission.microphone);
      return (
        granted: micDecision(state) == MicDecision.record,
        prompted: true,
      );
    }
    if (action == 'settings') {
      await _permissions.openSettings();
      // Recheck ONLY after returning — never immediately, and
      // check-only (no request fired from the background).
      if (!await _waitForResume()) return (granted: false, prompted: true);
      state = await _permissions.check(InboxPermission.microphone);
      return (
        granted: micDecision(state) == MicDecision.record,
        prompted: true,
      );
    }
    return (granted: false, prompted: true);
  }

  /// Hold released (or the gesture was cancelled by the system
  /// permission dialog taking focus). While a start is still in
  /// flight — dialog on screen, finger already up to tap Allow
  /// — never stop/send a recorder that has not started; the
  /// start completes into locked mode instead (Boss: Allow ->
  /// recording, with send/cancel on the voice bar).
  void _onVoiceHoldEnd(InboxConversation c) {
    if (_voiceStartInFlight) {
      _voiceHoldReleased = true;
      return;
    }
    if (_voiceLocked || !_recording) return;
    if (_voiceCancelArmed) {
      unawaited(_cancelRecording());
    } else {
      unawaited(_stopAndSendVoice(c));
    }
  }

  /// After the permission dialog / Settings, the grant callback
  /// can run before the activity is resumed again; starting the
  /// mic in that window fails on some OEMs. Wait for resumed
  /// (bounded), then let the caller settle briefly.
  Future<void> _waitForResumed() async {
    if (WidgetsBinding.instance.lifecycleState == AppLifecycleState.resumed) {
      return;
    }
    final completer = Completer<void>();
    final listener = AppLifecycleListener(
      onStateChange: (state) {
        if (state == AppLifecycleState.resumed && !completer.isCompleted) {
          completer.complete();
        }
      },
    );
    try {
      await completer.future.timeout(
        const Duration(seconds: 2),
        onTimeout: () {},
      );
    } finally {
      listener.dispose();
    }
  }

  Future<void> _startRecording(
    InboxConversation c, {
    bool locked = false,
  }) async {
    final strings = context.strings;
    if (_recording || _voiceStartInFlight) return;
    HapticFeedback.mediumImpact();
    if (!_real) {
      // Seed/preview: same state machine, no device recorder.
      setState(() {
        _recording = true;
        _voiceLocked = locked;
        _voicePaused = false;
        _voiceCancelArmed = false;
        _recordSeconds = 0;
        _amplitudes.clear();
      });
      _recordTicker?.cancel();
      var seedTicks = 0;
      _recordTicker = Timer.periodic(const Duration(milliseconds: 250), (_) {
        if (!mounted || _voicePaused) return;
        seedTicks++;
        setState(() {
          _pushAmplitude(0.3 + (seedTicks % 5) * 0.14);
          if (seedTicks % 4 == 0) _recordSeconds++;
        });
      });
      return;
    }
    _voiceStartInFlight = true;
    _voiceHoldReleased = false;
    _voiceStartCancelled = false;
    try {
      // Native grant is final (round-7): no recorder
      // hasPermission veto after this — that veto was the
      // false "denied" toast on manually-granted devices.
      final permission = await _ensureMicPermission(strings);
      if (!permission.granted) return;
      if (permission.prompted) {
        // Allow was just tapped (or Settings just left): the
        // finger is necessarily off the mic, so this take is
        // locked with send/cancel on the bar — never a hold
        // recording running with nobody holding it. Wait for
        // the activity to be resumed + a short settle before
        // touching the mic (grant callback can beat onResume).
        locked = true;
        await _waitForResumed();
        await Future<void>.delayed(const Duration(milliseconds: 200));
      }
      if (_voiceHoldReleased) locked = true;
      if (!mounted) return;
      // A playing voice note holds audio focus; recording over
      // it can be interruption-paused the moment it starts.
      await _player.stop().catchError((_) {});
      final dir = await getTemporaryDirectory();
      // Start ladder (inbox_voice_record.dart): legacy
      // MediaRecorder first, advanced engine fallback,
      // low-rate last resort. The previous fix retried the
      // identical config, so a device that could not start
      // that engine failed twice and toasted (Boss
      // 2026-12-29/30, after Allow). Each rung gets a fresh
      // path and must still be recording after a recheck —
      // an async capture failure right after start() is a
      // failed rung, not a fake recording UI.
      Object? lastError;
      var started = false;
      for (final config in voiceRecordConfigs()) {
        final path =
            '${dir.path}/inbox-voice-'
            '${DateTime.now().millisecondsSinceEpoch}.m4a';
        try {
          await _recorder.start(config, path: path);
          for (var i = 0; i < 20; i++) {
            if (await _recorder.isRecording()) break;
            await Future<void>.delayed(const Duration(milliseconds: 50));
          }
          await Future<void>.delayed(const Duration(milliseconds: 200));
          if (!await _recorder.isRecording()) {
            throw StateError('recorder did not start');
          }
          started = true;
          break;
        } catch (error) {
          lastError = error;
          Logger.error('InboxVoice', 'recorder start rung failed', error);
          if (error is MissingPluginException) {
            // Cached create failure: this instance can never
            // recover, drop it so the next rung creates fresh.
            _recorderInstance = null;
          }
          await _recorder.stop().catchError((_) => null);
          unawaited(File(path).delete().catchError((_) => File(path)));
          await Future<void>.delayed(const Duration(milliseconds: 150));
        }
      }
      if (!started) throw lastError ?? StateError('recorder did not start');
      if (_voiceStartCancelled) {
        await _recorder.stop().catchError((_) => null);
        return;
      }
      if (!mounted) {
        await _recorder.stop().catchError((_) => null);
        return;
      }
      setState(() {
        _recording = true;
        _voiceLocked = locked;
        _voicePaused = false;
        _voiceCancelArmed = false;
        _recordSeconds = 0;
        _amplitudes.clear();
      });
      await _amplitudeSub?.cancel();
      _amplitudeSub = _recorder
          .onAmplitudeChanged(const Duration(milliseconds: 100))
          .listen((amp) {
            if (!mounted || _voicePaused) return;
            final level = ((amp.current + 60) / 60).clamp(0.05, 1.0);
            setState(() => _pushAmplitude(level));
          });
      _recordTicker?.cancel();
      _recordTicker = Timer.periodic(const Duration(seconds: 1), (_) {
        if (!mounted || _voicePaused) return;
        setState(() => _recordSeconds++);
        // Server voice cap is 120s (chat_upload.rs); stop at cap.
        if (_recordSeconds >= 120) unawaited(_stopAndSendVoice(c));
      });
    } catch (error) {
      // Recorder/path/encoder failure is NEVER labelled
      // permission denied (Boss round-7: no false toast), and
      // the real reason is shown — a generic toast hid whether
      // this was encoder, busy mic or path (Boss truthful
      // errors).
      Logger.error('InboxVoice', 'recorder start failed', error);
      unawaited(_recorder.stop().catchError((_) => null));
      if (mounted) {
        final reason = voiceFailureReason(error);
        _snack(
          reason.isEmpty
              ? strings.inboxVoiceFailed
              : '${strings.inboxVoiceFailed} ($reason)',
        );
      }
    } finally {
      _voiceStartInFlight = false;
      _voiceHoldReleased = false;
      _voiceStartCancelled = false;
    }
  }

  Future<void> _cancelRecording() async {
    if (_voiceStartInFlight) {
      // Start still pending (permission dialog): cancel lands
      // the moment capture starts, no stop() on an idle
      // recorder and no failure toast.
      _voiceStartCancelled = true;
      return;
    }
    HapticFeedback.heavyImpact();
    _recordTicker?.cancel();
    await _amplitudeSub?.cancel();
    if (!_real) {
      if (mounted) {
        setState(() {
          _recording = false;
          _voiceLocked = false;
          _voicePaused = false;
          _voiceCancelArmed = false;
          _voicePreviewPath = null;
          _voicePreviewPlaying = false;
          _voicePreviewStarted = false;
          _amplitudes.clear();
        });
      }
      return;
    }
    final previewPath = _voicePreviewPath;
    await _player.stop().catchError((_) {});
    try {
      final path = await _recorder.stop();
      if (path != null) {
        unawaited(File(path).delete().catchError((_) => File(path)));
      }
    } catch (_) {}
    if (previewPath != null) {
      unawaited(
        File(previewPath).delete().catchError((_) => File(previewPath)),
      );
    }
    if (mounted) {
      setState(() {
        _recording = false;
        _voiceLocked = false;
        _voicePaused = false;
        _voiceCancelArmed = false;
        _voicePreviewPath = null;
        _voicePreviewPlaying = false;
        _voicePreviewStarted = false;
        _amplitudes.clear();
      });
    }
  }

  Future<void> _stopAndSendVoice(InboxConversation c) async {
    if (_voiceStartInFlight) {
      // Hold released while the permission dialog / start was
      // still pending: the take completes into locked mode
      // (see _onVoiceHoldEnd), never stop-before-start.
      _voiceHoldReleased = true;
      return;
    }
    if (!_recording && _real) return;
    HapticFeedback.lightImpact();
    _recordTicker?.cancel();
    await _amplitudeSub?.cancel();
    if (!_real) {
      final seconds = _recordSeconds;
      if (mounted) {
        setState(() {
          _recording = false;
          _voiceLocked = false;
          _amplitudes.clear();
        });
      }
      if (seconds >= 1 && mounted) {
        _snack(context.strings.inboxVoiceMessage);
      }
      return;
    }
    // Recorded seconds only: wall-clock from start included any
    // paused time, so a 5s take paused for a minute was sent
    // labelled 65s. The ticker already stops while paused.
    final seconds = _recordSeconds;
    String? path;
    Object? failure;
    try {
      path = await _recorder.stop();
    } catch (error) {
      failure = error;
    }
    if (failure != null || path == null) {
      // Keep the take (paused/locked) with a truthful snack —
      // never silently drop it. A sub-second take with a clean
      // stop is still just discarded below.
      if (failure != null) {
        Logger.error('InboxVoice', 'stop-and-send failed', failure);
        if (mounted) {
          setState(() {
            _recording = true;
            _voiceLocked = true;
            _voicePaused = true;
          });
          _restartRecordTicker(c);
          _snack(context.strings.inboxVoiceActionFailed);
        }
        return;
      }
    }
    if (mounted) {
      setState(() {
        _recording = false;
        _voiceLocked = false;
        _voicePaused = false;
        _amplitudes.clear();
      });
    }
    if (path == null || seconds < 1) return;
    final bytes = await File(path).readAsBytes();
    unawaited(File(path).delete().catchError((_) => File(path!)));
    if (!mounted) return;
    await _uploadAndSend(
      c,
      bytes: bytes,
      filename: 'voice.m4a',
      mimeType: 'audio/mp4',
      durationSeconds: seconds,
    );
  }

  /// Voice playback (Boss round-4: icon toggled, no sound, no
  /// progress). Root causes fixed: relative `/api/files?...` URL
  /// now resolved against the tenant origin; one position/
  /// duration/complete subscription (the old code stacked a new
  /// listener per tap); pause keeps position and resume continues
  /// it; any player error resets the icon and says so instead of
  /// pretending to play.
  Future<void> _toggleVoice(InboxMessage m) async {
    final strings = context.strings;
    try {
      if (_playingMessageId == m.id) {
        await _player.pause();
        if (mounted) {
          setState(() {
            _pausedMessageId = m.id;
            _playingMessageId = null;
          });
        }
        return;
      }
      if (_pausedMessageId == m.id) {
        setState(() {
          _playingMessageId = m.id;
          _pausedMessageId = null;
          _listened.add(m.id);
        });
        await _player.resume();
        return;
      }
      final url = resolveMediaUrl(m.attachmentUrl, _mediaOrigin);
      if (url == null) {
        _snack(strings.inboxSendFailed);
        return;
      }
      await _player.stop();
      if (!mounted) return;
      setState(() {
        _playingMessageId = m.id;
        _pausedMessageId = null;
        _playProgress = 0;
        _playElapsedSeconds = 0;
        _playDurationSeconds = m.voiceSeconds;
        _listened.add(m.id);
      });
      await _positionSub?.cancel();
      await _durationSub?.cancel();
      await _completeSub?.cancel();
      _durationSub = _player.onDurationChanged.listen((duration) {
        if (!mounted || _playingMessageId != m.id) return;
        if (duration.inSeconds > 0) {
          setState(() => _playDurationSeconds = duration.inSeconds);
        }
      });
      _positionSub = _player.onPositionChanged.listen((position) {
        if (!mounted || _playingMessageId != m.id) return;
        final total = _playDurationSeconds > 0
            ? _playDurationSeconds
            : m.voiceSeconds;
        setState(() {
          _playElapsedSeconds = position.inSeconds;
          _playProgress = total <= 0
              ? 0
              : (position.inMilliseconds / (total * 1000)).clamp(0, 1);
        });
      });
      _completeSub = _player.onPlayerComplete.listen((_) {
        if (!mounted || _playingMessageId != m.id) return;
        setState(() {
          _playingMessageId = null;
          _pausedMessageId = null;
          _playProgress = 1;
        });
      });
      await _player.setPlaybackRate(_playRate);
      await _player.play(UrlSource(url));
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _playingMessageId = null;
        _pausedMessageId = null;
      });
      _snack(strings.inboxSendFailed);
    }
  }

  /// Full-screen swipe media viewer (Lane C): pinch zoom per
  /// page, swipe walks every photo/video in the chat.
  void _openMediaViewer(InboxMessage m) {
    final items = m.visualAttachments;
    if (items.isEmpty) return;
    _openChatMedia(
      m,
      InboxMediaItem(
        messageId: m.id,
        attachment: items.first,
        fromCustomer: m.fromCustomer,
        createdAt: m.createdAt,
        caption: m.caption,
        timeLabel: m.timeLabel,
      ),
    );
  }

  Future<void> _createOrderFlow(InboxConversation c) async {
    final strings = context.strings;
    final created = await showModalBottomSheet<String>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      sheetAnimationStyle: InboxMotion.sheetStyle(context),
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(24)),
      ),
      builder: (dialogContext) => _CreateOrderDialog(
        conversation: c,
        repository: _repo!,
        api: _api,
        draftStore: widget.orderDraftStore,
      ),
    );
    if (!mounted || created == null) return;
    _snack(
      created.isEmpty
          ? strings.inboxOrderCreated
          : strings.inboxOrderCreatedId(created),
    );
  }

  // ---- Customer panel ----------------------------------------------------

  Widget _customerPanel(InboxConversation c) {
    final strings = context.strings;
    final theme = Theme.of(context);
    // Read the freshest copy so assign/tag/note edits show at once.
    final fresh = _conversations.firstWhere(
      (item) => item.id == c.id,
      orElse: () => c,
    );
    // Collect media ONCE per build (was 4x: check/gallery/grid/tap).
    final chatMedia = collectChatMedia(
      _messages[fresh.id] ?? const <InboxMessage>[],
    );
    return Scaffold(
      appBar: AppBar(title: Text(strings.inboxCustomer)),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 24),
        children: <Widget>[
          // Premium profile header (Telegram/web parity): soft
          // brand gradient card, large avatar, source as a pill —
          // never the plain centred text stack (Boss 2026-12-31:
          // old-type UI). Channel/account live ONLY here and in
          // the accounts list; no duplicate channel card below.
          Container(
            padding: const EdgeInsets.fromLTRB(16, 20, 16, 16),
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(24),
              gradient: LinearGradient(
                begin: Alignment.topLeft,
                end: Alignment.bottomRight,
                colors: <Color>[
                  theme.colorScheme.primaryContainer,
                  theme.colorScheme.surfaceContainerHighest.withValues(
                    alpha: 0.55,
                  ),
                ],
              ),
            ),
            child: Column(
              children: <Widget>[
                _avatar(fresh, radius: 38),
                const SizedBox(height: 12),
                Text(
                  fresh.customerName.trim().isEmpty
                      ? strings.inboxUnknownCustomer
                      : fresh.customerName.trim(),
                  textAlign: TextAlign.center,
                  style: const TextStyle(
                    fontSize: 19,
                    fontWeight: FontWeight.w800,
                    letterSpacing: -0.3,
                  ),
                ),
                const SizedBox(height: 8),
                Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 12,
                    vertical: 5,
                  ),
                  decoration: BoxDecoration(
                    color: theme.colorScheme.surface.withValues(alpha: 0.75),
                    borderRadius: BorderRadius.circular(999),
                  ),
                  child: Text(
                    fresh.phone.isEmpty
                        ? _sourceLabel(fresh)
                        : '${_sourceLabel(fresh)} · ${fresh.phone}',
                    style: theme.textTheme.bodySmall?.copyWith(
                      fontWeight: FontWeight.w600,
                      color: theme.colorScheme.onSurfaceVariant,
                    ),
                  ),
                ),
              ],
            ),
          ),
          // One customer, many accounts: organized profile +
          // report + every linked account, link/unlink.
          if (_real)
            CustomerIdentitySection(
              api: _api,
              conversationId: fresh.id,
              orgKey: _orgKey,
              onOpenConversation: (conversationId) {
                final target = _conversations.where(
                  (item) => item.id == conversationId,
                );
                if (target.isNotEmpty) {
                  _openConversation(target.first, mobile: true);
                }
              },
            ),
          // Order-history summary (backend customerSummary): count,
          // success ratio, per-status counts, limited recent orders
          // with See all, tap for detail, one-click tracking send.
          // Absent summary = hidden, never faked.
          if (fresh.summary != null) ...<Widget>[
            const SizedBox(height: 18),
            _orderHistorySection(fresh),
          ] else if (!_real) ...<Widget>[
            const SizedBox(height: 18),
            Row(
              children: <Widget>[
                Expanded(
                  child: _stat(
                    strings.inboxOrders,
                    strings.numText(fresh.orderCount),
                  ),
                ),
                Expanded(
                  child: _stat(strings.inboxTotalSpent, fresh.totalSpent),
                ),
              ],
            ),
            const SizedBox(height: 12),
            _stat(strings.inboxLastOrder, fresh.lastOrderLabel),
          ],
          if (_real && fresh.phone.isNotEmpty) ...<Widget>[
            const SizedBox(height: 18),
            _courierHistorySection(fresh),
          ],
          // Media inside profile: latest 2 rows (3x2 small
          // tiles, disk-cached thumbnails + skeleton) + All
          // media opens full gallery. Collected ONCE per build
          // (the old panel re-collected per tile/tap and loaded
          // full-size photos with no decode cap).
          if (chatMedia.isNotEmpty) ...<Widget>[
            const SizedBox(height: 18),
            Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    strings.inboxChatMedia,
                    style: theme.textTheme.labelLarge,
                  ),
                ),
                TextButton(
                  onPressed: () => showModalBottomSheet<void>(
                    context: context,
                    isScrollControlled: true,
                    showDragHandle: true,
                    sheetAnimationStyle: InboxMotion.sheetStyle(context),
                    shape: const RoundedRectangleBorder(
                      borderRadius: BorderRadius.vertical(
                        top: Radius.circular(24),
                      ),
                    ),
                    builder: (_) => SizedBox(
                      height: MediaQuery.sizeOf(context).height * 0.82,
                      child: InboxMediaGallery(
                        items: chatMedia,
                        origin: _mediaOrigin,
                      ),
                    ),
                  ),
                  child: Text(strings.inboxAllMedia),
                ),
              ],
            ),
            const SizedBox(height: 6),
            ProfileMediaGrid(
              items: chatMedia,
              origin: _mediaOrigin,
              onTap: (viewerIndex) => unawaited(
                openInboxMediaViewer(
                  context,
                  items: chatMedia,
                  initialIndex: viewerIndex,
                  origin: _mediaOrigin,
                ),
              ),
            ),
          ],
          const SizedBox(height: 18),
          Text(strings.inboxAssignee, style: theme.textTheme.labelLarge),
          const SizedBox(height: 6),
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  fresh.assigneeName ??
                      _assigneeStaff(fresh)?.name ??
                      (fresh.assigneeId == null
                          ? strings.inboxUnassignedLabel
                          : _isMine(fresh)
                          ? (_myName ?? strings.inboxFolderMine)
                          : strings.inboxAssignee),
                ),
              ),
              if (!_isMine(fresh))
                OutlinedButton(
                  onPressed: () => _assignToMe(fresh),
                  child: Text(strings.inboxAssignToMe),
                ),
            ],
          ),
          const SizedBox(height: 18),
          Text(strings.inboxTags, style: theme.textTheme.labelLarge),
          const SizedBox(height: 6),
          Wrap(
            spacing: 8,
            children: <Widget>[
              for (final tag in fresh.tags) Chip(label: Text(tag)),
              ActionChip(
                avatar: const Icon(Icons.add, size: 16),
                label: Text(strings.inboxAddTag),
                onPressed: () => unawaited(_addTagFlow(fresh)),
              ),
            ],
          ),
          const SizedBox(height: 18),
          Text(
            _real ? strings.inboxInternalNote : strings.inboxNote,
            style: theme.textTheme.labelLarge,
          ),
          const SizedBox(height: 6),
          TextFormField(
            key: ValueKey<String>('note-${fresh.id}'),
            initialValue: _real ? '' : fresh.note,
            minLines: 2,
            maxLines: 4,
            decoration: InputDecoration(
              hintText: strings.inboxAddNoteHint,
              border: OutlineInputBorder(
                borderRadius: BorderRadius.circular(12),
              ),
            ),
            onFieldSubmitted: (value) {
              if (value.trim().isEmpty) return;
              if (!_real) {
                _update(fresh.copyWith(note: value));
                return;
              }
              // Real note = INTERNAL_NOTE message (the only note
              // route that exists); it never reaches the customer.
              final clientMessageId =
                  'app-note-${DateTime.now().microsecondsSinceEpoch}';
              final note = InboxMessage(
                id: 'optimistic:$clientMessageId',
                conversationId: fresh.id,
                body: value.trim(),
                fromCustomer: false,
                isNote: true,
                timeLabel: formatMessageTime(DateTime.now()),
                createdAt: DateTime.now().toUtc(),
                status: InboxMessageStatus.sending,
                clientMessageId: clientMessageId,
              );
              setState(() {
                _messages[fresh.id] = <InboxMessage>[
                  ...?_messages[fresh.id],
                  note,
                ];
              });
              unawaited(_deliver(note));
            },
          ),
          const SizedBox(height: 20),
          FilledButton.icon(
            icon: const Icon(Icons.receipt_long_outlined),
            label: Text(strings.inboxCreateOrder),
            onPressed: _real
                ? () => unawaited(_createOrderFlow(fresh))
                : () => _snack(strings.inboxCreateOrder),
          ),
          // Response experience — deliberately last / low
          // priority (Boss 2027-01-01): how long this customer
          // waits for us, below every important section.
          if (fresh.responseStats?.hasReplies ?? false) ...<Widget>[
            const SizedBox(height: 18),
            ResponseExperienceSection(stats: fresh.responseStats!),
          ],
        ],
      ),
    );
  }

  // ---- Customer order history -------------------------------------------

  /// Conversation whose recent orders are expanded (See all).
  String? _expandedOrdersFor;

  /// Courier history cache by phone (one fetch per profile open).
  final Map<String, Future<List<InboxCourierHistory>>> _courierHistoryCache =
      <String, Future<List<InboxCourierHistory>>>{};

  static String _courierLabel(String courier) =>
      switch (courier.toLowerCase()) {
        'steadfast' => 'Steadfast',
        'pathao' => 'Pathao',
        'redx' => 'RedX',
        'carrybee' => 'Carrybee',
        _ => courier,
      };

  Widget _orderHistorySection(InboxConversation fresh) {
    final strings = context.strings;
    final theme = Theme.of(context);
    final summary = fresh.summary!;
    final expanded = _expandedOrdersFor == fresh.id;
    final visible = expanded
        ? summary.recentOrders
        : summary.recentOrders.take(3).toList();
    final byStatus = summary.byStatus.entries.toList()
      ..sort((a, b) => b.value.compareTo(a.value));
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        // Orders/Total spent live ONCE, in the identity stat
        // band above; repeating them here as grey boxes was the
        // duplicate Boss flagged. Success ratio is unique here.
        if (summary.successRatio != null)
          Row(
            children: <Widget>[
              Expanded(
                child: _stat(
                  strings.inboxSuccessRatio,
                  '${strings.numText((summary.successRatio! * 100).round())}%',
                ),
              ),
            ],
          ),
        if (byStatus.isNotEmpty) ...<Widget>[
          const SizedBox(height: 10),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: <Widget>[
              for (final entry in byStatus)
                Chip(
                  visualDensity: VisualDensity.compact,
                  label: Text(
                    '${entry.key} ${strings.numText(entry.value)}',
                    style: theme.textTheme.labelSmall,
                  ),
                ),
            ],
          ),
        ],
        if (summary.recentOrders.isNotEmpty) ...<Widget>[
          const SizedBox(height: 14),
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  strings.inboxRecentOrders,
                  style: theme.textTheme.labelLarge,
                ),
              ),
              if (summary.recentOrders.length > 3)
                TextButton(
                  onPressed: () => setState(
                    () => _expandedOrdersFor = expanded ? null : fresh.id,
                  ),
                  child: Text(
                    expanded ? strings.inboxShowLess : strings.inboxSeeAll,
                  ),
                ),
            ],
          ),
          for (final order in visible)
            ListTile(
              dense: true,
              contentPadding: EdgeInsets.zero,
              title: Text(order.label),
              subtitle: Text(
                <String>[
                  if (order.status != null) order.status!,
                  if (order.createdAt != null)
                    formatMessageTime(order.createdAt!.toLocal()),
                ].join(' · '),
              ),
              trailing: Row(
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  if (order.total != null)
                    Text('৳${strings.numText(order.total!.round())}'),
                  if (_real &&
                      order.dispatches.any((d) => d.trackingUrl != null))
                    IconButton(
                      icon: const Icon(Icons.send_outlined, size: 18),
                      tooltip: strings.inboxSendTracking,
                      onPressed: () =>
                          unawaited(_sendTrackingFlow(fresh, order)),
                    ),
                ],
              ),
              onTap: () => _showOrderDetail(fresh, order),
            ),
        ],
      ],
    );
  }

  Widget _courierHistorySection(InboxConversation fresh) {
    final strings = context.strings;
    final theme = Theme.of(context);
    final future = _courierHistoryCache.putIfAbsent(
      fresh.phone,
      () => _repo!.courierHistory(fresh.phone),
    );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Text(strings.inboxCourierHistory, style: theme.textTheme.labelLarge),
        const SizedBox(height: 6),
        FutureBuilder<List<InboxCourierHistory>>(
          future: future,
          builder: (context, snapshot) {
            if (snapshot.connectionState != ConnectionState.done) {
              return const Padding(
                padding: EdgeInsets.symmetric(vertical: 8),
                child: LinearProgressIndicator(),
              );
            }
            final rows = snapshot.data ?? const <InboxCourierHistory>[];
            if (snapshot.hasError || rows.isEmpty) {
              return Text(
                strings.inboxNoCourierHistory,
                style: theme.textTheme.bodySmall?.copyWith(
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              );
            }
            return Column(
              children: <Widget>[
                for (final row in rows)
                  ListTile(
                    dense: true,
                    contentPadding: EdgeInsets.zero,
                    title: Text(_courierLabel(row.courier)),
                    subtitle: Text(
                      '${strings.inboxDelivered} ${strings.numText(row.success)}'
                      ' · ${strings.inboxCancelled} ${strings.numText(row.cancel)}'
                      ' · ${strings.inboxOrders} ${strings.numText(row.total)}',
                    ),
                    trailing: row.successRatio == null
                        ? null
                        : Text(
                            '${strings.numText(row.successRatio!.round())}%',
                            style: theme.textTheme.titleSmall,
                          ),
                  ),
              ],
            );
          },
        ),
      ],
    );
  }

  /// Tap a recent order: detail sheet with its dispatches.
  void _showOrderDetail(InboxConversation fresh, InboxRecentOrder order) {
    final strings = context.strings;
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      sheetAnimationStyle: InboxMotion.sheetStyle(context),
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(24)),
      ),
      builder: (sheetContext) => SafeArea(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(20, 4, 20, 20),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text(
                order.label,
                style: Theme.of(sheetContext).textTheme.titleLarge,
              ),
              const SizedBox(height: 6),
              Text(
                <String>[
                  if (order.status != null) order.status!,
                  if (order.total != null)
                    '৳${strings.numText(order.total!.round())}',
                  if (order.createdAt != null)
                    formatMessageTime(order.createdAt!.toLocal()),
                ].join(' · '),
              ),
              for (final dispatch in order.dispatches)
                ListTile(
                  dense: true,
                  contentPadding: EdgeInsets.zero,
                  leading: const Icon(Icons.local_shipping_outlined),
                  title: Text(
                    '${_courierLabel(dispatch.courier)}'
                    '${dispatch.trackingCode != null ? ' · ${dispatch.trackingCode}' : ''}',
                  ),
                  subtitle: Text(
                    dispatch.courierStatus ?? dispatch.status ?? '',
                  ),
                  trailing: dispatch.trackingUrl == null
                      ? null
                      : IconButton(
                          icon: const Icon(Icons.send_outlined, size: 18),
                          tooltip: strings.inboxSendTracking,
                          onPressed: () {
                            Navigator.of(sheetContext).pop();
                            unawaited(_sendTracking(fresh, order, dispatch));
                          },
                        ),
                ),
            ],
          ),
        ),
      ),
    );
  }

  /// One dispatch with a link = one tap sends it. Several = staff
  /// chooses which dispatch's link goes to the customer.
  Future<void> _sendTrackingFlow(
    InboxConversation fresh,
    InboxRecentOrder order,
  ) async {
    final strings = context.strings;
    final trackable = order.dispatches
        .where((d) => d.trackingUrl != null)
        .toList();
    if (trackable.isEmpty) return;
    if (trackable.length == 1) {
      await _sendTracking(fresh, order, trackable.first);
      return;
    }
    final picked = await showModalBottomSheet<InboxOrderDispatch>(
      context: context,
      showDragHandle: true,
      sheetAnimationStyle: InboxMotion.sheetStyle(context),
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(24)),
      ),
      builder: (sheetContext) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 4, 20, 8),
              child: Text(
                '${strings.inboxChooseDispatch} — ${order.label}',
                style: Theme.of(sheetContext).textTheme.titleMedium,
              ),
            ),
            for (final dispatch in trackable)
              ListTile(
                leading: const Icon(Icons.local_shipping_outlined),
                title: Text(
                  '${_courierLabel(dispatch.courier)}'
                  '${dispatch.trackingCode != null ? ' · ${dispatch.trackingCode}' : ''}',
                ),
                subtitle: Text(dispatch.courierStatus ?? dispatch.status ?? ''),
                trailing: const Icon(Icons.send_outlined, size: 18),
                onTap: () => Navigator.of(sheetContext).pop(dispatch),
              ),
            const SizedBox(height: 12),
          ],
        ),
      ),
    );
    if (picked != null && mounted) {
      await _sendTracking(fresh, order, picked);
    }
  }

  Future<void> _sendTracking(
    InboxConversation fresh,
    InboxRecentOrder order,
    InboxOrderDispatch dispatch,
  ) async {
    final strings = context.strings;
    // Same tracking link the admin order/dispatch screens show.
    final body = <String>[
      'আপনার অর্ডার ${order.label} (${_courierLabel(dispatch.courier)}) ট্র্যাক করুন:',
      dispatch.trackingUrl!,
      if (dispatch.trackingCode != null)
        'Tracking code: ${dispatch.trackingCode}',
    ].join('\n');
    try {
      await _api.sendMessageHttp(
        conversationId: fresh.id,
        body: body,
        internalNote: false,
        clientMessageId: 'tracking-${DateTime.now().microsecondsSinceEpoch}',
      );
      if (mounted) _snack(strings.inboxTrackingSent);
    } catch (_) {
      if (mounted) _snack(strings.inboxOrderFailed);
    }
  }

  Future<void> _addTagFlow(InboxConversation c) async {
    final strings = context.strings;
    final controller = TextEditingController();
    final name = await showDialog<String>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: Text(strings.inboxAddTag),
        content: TextField(
          controller: controller,
          autofocus: true,
          decoration: InputDecoration(hintText: strings.inboxTags),
          onSubmitted: (value) => Navigator.of(dialogContext).pop(value),
        ),
        actions: <Widget>[
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(),
            child: Text(strings.cancel),
          ),
          FilledButton(
            onPressed: () => Navigator.of(dialogContext).pop(controller.text),
            child: Text(strings.inboxAddTag),
          ),
        ],
      ),
    );
    controller.dispose();
    final tag = name?.trim() ?? '';
    if (tag.isEmpty || c.tags.contains(tag) || !mounted) return;
    if (_real) {
      try {
        await _api.addTag(c.id, tag);
      } catch (_) {
        if (mounted) _snack(strings.inboxLoadFailed);
        return;
      }
    }
    if (!mounted) return;
    final fresh = _conversations.firstWhere(
      (item) => item.id == c.id,
      orElse: () => c,
    );
    _update(fresh.copyWith(tags: <String>[...fresh.tags, tag]));
  }

  Widget _stat(String label, String value) {
    final theme = Theme.of(context);
    return Container(
      margin: const EdgeInsets.only(right: 8),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(20),
        gradient: LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: <Color>[
            theme.colorScheme.primaryContainer.withValues(alpha: 0.65),
            theme.colorScheme.surfaceContainerHighest.withValues(alpha: 0.6),
          ],
        ),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            label,
            style: theme.textTheme.bodySmall?.copyWith(
              color: theme.colorScheme.onSurfaceVariant,
            ),
          ),
          const SizedBox(height: 4),
          Text(value, style: theme.textTheme.titleMedium),
        ],
      ),
    );
  }

  // ---- Shared bits -------------------------------------------------------

  Widget _avatar(InboxConversation c, {required double radius}) =>
      CustomerAvatar(conversation: c, radius: radius, origin: _mediaOrigin);

  String _waitingLabel(AppStrings strings, int minutes) {
    if (minutes <= 0) return '';
    if (minutes < 60) return strings.inboxWaitingMinutes(minutes);
    return strings.inboxWaitingHours((minutes / 60).ceil());
  }

  static String _channelLabel(InboxChannel channel) => switch (channel) {
    InboxChannel.messenger => 'Messenger',
    InboxChannel.instagram => 'Instagram',
    InboxChannel.whatsapp => 'WhatsApp',
    InboxChannel.tiktok => 'TikTok',
    InboxChannel.website => 'Website',
  };
}

/// Create order from chat, multi-step (web CreateOrderDialog
/// parity): (1) products — search or scan, variant pick when
/// several (never silently the first), serial-numbered cart with
/// quantities; (2) checkout — linked customer prefilled and
/// editable, saved names/phones/addresses one tap away, delivery
/// to someone else, submit. The form is a persistent draft per
/// conversation: leave and return resumes it, discard is one tap.
class _CreateOrderDialog extends StatefulWidget {
  const _CreateOrderDialog({
    required this.conversation,
    required this.repository,
    required this.api,
    this.draftStore,
  });

  final InboxConversation conversation;
  final InboxRepository repository;
  final InboxApi api;

  /// Test seam; production uses secure storage.
  final OrderDraftStore? draftStore;

  @override
  State<_CreateOrderDialog> createState() => _CreateOrderDialogState();
}

class _CreateOrderDialogState extends State<_CreateOrderDialog> {
  late final OrderDraftStore _store =
      widget.draftStore ?? SecureOrderDraftStore();

  late final InboxOrderDraft _prefill = _buildPrefill();
  late InboxOrderDraft _draft = _prefill;
  bool _restored = false;

  final TextEditingController _name = TextEditingController();
  final TextEditingController _phone = TextEditingController();
  final TextEditingController _address = TextEditingController();
  final TextEditingController _recipientName = TextEditingController();
  final TextEditingController _recipientPhone = TextEditingController();
  final TextEditingController _recipientAddress = TextEditingController();
  final TextEditingController _shipping = TextEditingController(text: '0');
  final TextEditingController _search = TextEditingController();
  List<InboxProduct> _results = const <InboxProduct>[];
  bool _loading = true;
  bool _failed = false;
  bool _submitting = false;
  Timer? _debounce;
  int _requestSeq = 0;
  String? _idempotencyKey;

  InboxOrderDraft _buildPrefill() {
    final c = widget.conversation;
    final summary = c.summary;
    final saved = summary?.addresses ?? const <InboxSavedAddress>[];
    final defaultAddress = saved.isEmpty
        ? null
        : saved.firstWhere((a) => a.isDefault, orElse: () => saved.first);
    return InboxOrderDraft(
      name: c.customerName,
      phone: c.phone,
      address: defaultAddress?.addressLine ?? summary?.address ?? '',
      addressId: defaultAddress?.id,
    );
  }

  @override
  void initState() {
    super.initState();
    _applyToControllers(_draft);
    unawaited(_restore());
    unawaited(_load(''));
  }

  Future<void> _restore() async {
    final saved = await _store.load(widget.conversation.id);
    if (!mounted || saved == null) return;
    if (!saved.isMeaningfulAgainst(_prefill)) return;
    setState(() {
      _draft = saved;
      _restored = true;
      _applyToControllers(saved);
    });
  }

  void _applyToControllers(InboxOrderDraft d) {
    _name.text = d.name;
    _phone.text = d.phone;
    _address.text = d.address;
    _recipientName.text = d.recipientName;
    _recipientPhone.text = d.recipientPhone;
    _recipientAddress.text = d.recipientAddress;
    _shipping.text = d.shippingCharge;
  }

  /// Single write path: update state + persist the draft.
  void _update(InboxOrderDraft next) {
    setState(() => _draft = next);
    unawaited(_store.save(widget.conversation.id, next, _prefill));
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _name.dispose();
    _phone.dispose();
    _address.dispose();
    _recipientName.dispose();
    _recipientPhone.dispose();
    _recipientAddress.dispose();
    _shipping.dispose();
    _search.dispose();
    super.dispose();
  }

  Future<void> _load(String term) async {
    final seq = ++_requestSeq;
    setState(() {
      _loading = true;
      _failed = false;
    });
    try {
      final results = await widget.repository.products(
        search: term,
        perPage: 20,
      );
      if (!mounted || seq != _requestSeq) return;
      setState(() {
        _results = results;
        _loading = false;
      });
    } catch (_) {
      if (!mounted || seq != _requestSeq) return;
      setState(() {
        _results = const <InboxProduct>[];
        _loading = false;
        _failed = true;
      });
    }
  }

  num get _subtotal =>
      _draft.lines.fold<num>(0, (sum, l) => sum + l.price * l.quantity);

  num get _total => _subtotal + (num.tryParse(_shipping.text.trim()) ?? 0);

  bool get _checkoutValid =>
      _name.text.trim().isNotEmpty &&
      _phone.text.trim().isNotEmpty &&
      (!_draft.deliverToOther ||
          (_recipientName.text.trim().isNotEmpty &&
              _recipientPhone.text.trim().isNotEmpty &&
              _recipientAddress.text.trim().isNotEmpty));

  bool get _canSubmit =>
      !_submitting && _draft.lines.isNotEmpty && _checkoutValid;

  void _addLine(InboxProduct product, [InboxProductVariant? variant]) {
    final chosen =
        variant ??
        (product.variants.length == 1 ? product.variants.first : null);
    final price = chosen?.price ?? product.price;
    final lines = _draft.lines;
    final index = lines.indexWhere(
      (l) => l.productId == product.id && l.variantId == chosen?.id,
    );
    _update(
      _draft.copyWith(
        lines: index >= 0
            ? <InboxOrderLine>[
                for (var i = 0; i < lines.length; i++)
                  i == index
                      ? lines[i].copyWith(quantity: lines[i].quantity + 1)
                      : lines[i],
              ]
            : <InboxOrderLine>[
                ...lines,
                InboxOrderLine(
                  productId: product.id,
                  variantId: chosen?.id,
                  name: chosen != null && chosen.name.isNotEmpty
                      ? '${product.name} (${chosen.name})'
                      : product.name,
                  quantity: 1,
                  price: price,
                ),
              ],
      ),
    );
    _search.clear();
    unawaited(_load(''));
  }

  Future<void> _pickProduct(InboxProduct product) async {
    if (product.variants.length <= 1) {
      _addLine(product);
      return;
    }
    final picked = await showModalBottomSheet<InboxProductVariant>(
      context: context,
      showDragHandle: true,
      builder: (sheetContext) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            for (final variant in product.variants)
              ListTile(
                title: Text(variant.name),
                trailing: Text('৳${variant.price.toInt()}'),
                onTap: () => Navigator.of(sheetContext).pop(variant),
              ),
          ],
        ),
      ),
    );
    if (picked != null && mounted) _addLine(product, picked);
  }

  /// Scan / exact SKU: the scanned or typed code adds the exact
  /// product or variant, same rule as the manual order form.
  Future<void> _handleCode(String code) async {
    final q = code.trim().toLowerCase();
    if (q.isEmpty) return;
    await _load(code.trim());
    if (!mounted) return;
    for (final product in _results) {
      for (final variant in product.variants) {
        if (variant.sku?.toLowerCase() == q) {
          _addLine(product, variant);
          return;
        }
      }
      if (product.sku?.toLowerCase() == q ||
          product.barcode?.toLowerCase() == q) {
        await _pickProduct(product);
        return;
      }
    }
    if (_results.length == 1) {
      await _pickProduct(_results.first);
      return;
    }
    if (mounted) {
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(context.strings.inboxNoProducts)));
    }
  }

  Future<void> _scan() async {
    final code = await showModalBottomSheet<String>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (sheetContext) => SizedBox(
        height: MediaQuery.sizeOf(sheetContext).height * 0.55,
        child: MobileScanner(
          onDetect: (capture) {
            final value = capture.barcodes.firstOrNull?.rawValue;
            if (value != null && value.isNotEmpty) {
              Navigator.of(sheetContext).pop(value);
            }
          },
          errorBuilder: (context, error) => Center(
            child: Padding(
              padding: const EdgeInsets.all(24),
              child: Text(
                context.strings.inboxSearchProducts,
                textAlign: TextAlign.center,
              ),
            ),
          ),
        ),
      ),
    );
    if (code != null && mounted) await _handleCode(code);
  }

  Future<void> _submit() async {
    final strings = context.strings;
    setState(() => _submitting = true);
    _idempotencyKey ??=
        'inbox-${DateTime.now().microsecondsSinceEpoch}-'
        '${widget.conversation.id.hashCode.abs()}';
    try {
      final order = await widget.api.createOrder(
        createOrderBody(
          conversation: widget.conversation,
          lines: _draft.lines,
          name: _name.text,
          phone: _phone.text,
          address: _address.text,
          addressId: _draft.addressId,
          deliverToOther: _draft.deliverToOther,
          recipientName: _recipientName.text,
          recipientPhone: _recipientPhone.text,
          recipientAddress: _recipientAddress.text,
          recipientAddressId: _draft.recipientAddressId,
          idempotencyKey: _idempotencyKey,
          shippingCharge: num.tryParse(_shipping.text.trim()) ?? 0,
        ),
      );
      await _store.clear(widget.conversation.id);
      if (!mounted) return;
      final displayId = order['displayId'];
      Navigator.of(context).pop(displayId is String ? displayId : '');
    } catch (_) {
      if (!mounted) return;
      setState(() => _submitting = false);
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(strings.inboxOrderFailed)));
    }
  }

  void _discard() {
    unawaited(_store.clear(widget.conversation.id));
    setState(() {
      _draft = _prefill;
      _restored = false;
      _applyToControllers(_prefill);
    });
  }

  Widget _chipRow(
    String label,
    List<String> values,
    String current,
    ValueChanged<String> onPick,
  ) {
    if (values.length <= 1) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Wrap(
        spacing: 6,
        runSpacing: 6,
        crossAxisAlignment: WrapCrossAlignment.center,
        children: <Widget>[
          Text(label, style: Theme.of(context).textTheme.labelSmall),
          for (final value in values)
            ChoiceChip(
              label: Text(value),
              selected: value == current,
              visualDensity: VisualDensity.compact,
              onSelected: (_) => onPick(value),
            ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final strings = context.strings;
    final summary = widget.conversation.summary;
    final meaningful = _draft.isMeaningfulAgainst(_prefill);
    // Bottom-sheet order flow (Telegram/web parity): drag
    // handle + radius 24 from the sheet, step pills, filled
    // search, product cards, sticky footer action. The plain
    // AlertDialog read as old-type UI (Boss 2026-12-31).
    final theme = Theme.of(context);
    return SafeArea(
      child: Padding(
        padding: EdgeInsets.fromLTRB(
          20,
          0,
          20,
          16 + MediaQuery.viewInsetsOf(context).bottom,
        ),
        child: ConstrainedBox(
          constraints: BoxConstraints(
            maxWidth: 560,
            maxHeight: MediaQuery.sizeOf(context).height * 0.86,
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: <Widget>[
              Row(
                children: <Widget>[
                  Expanded(
                    child: Text(
                      strings.inboxCreateOrder,
                      style: const TextStyle(
                        fontSize: 20,
                        fontWeight: FontWeight.w800,
                        letterSpacing: -0.3,
                      ),
                    ),
                  ),
                  IconButton(
                    icon: const Icon(Icons.close),
                    onPressed: _submitting
                        ? null
                        : () => Navigator.of(context).pop(),
                  ),
                ],
              ),
              const SizedBox(height: 10),
              Flexible(
                child: SingleChildScrollView(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Wrap(
                        spacing: 8,
                        runSpacing: 8,
                        crossAxisAlignment: WrapCrossAlignment.center,
                        children: <Widget>[
                          _stepPill(
                            theme,
                            '1 · ${strings.inboxStepProducts}'
                            '${_draft.lines.isNotEmpty ? ' (${strings.numText(_draft.lines.length)})' : ''}',
                            _draft.step == 1,
                          ),
                          _stepPill(
                            theme,
                            '2 · ${strings.inboxStepCheckout}',
                            _draft.step == 2,
                          ),
                          if (meaningful)
                            TextButton(
                              onPressed: _discard,
                              child: Text(strings.inboxDiscardDraft),
                            ),
                        ],
                      ),
                      const SizedBox(height: 14),
                      if (_restored && meaningful)
                        Padding(
                          padding: const EdgeInsets.only(bottom: 8),
                          child: Text(
                            strings.inboxDraftRestored,
                            style: Theme.of(context).textTheme.bodySmall,
                          ),
                        ),
                      if (_draft.step == 1) ...<Widget>[
                        Row(
                          children: <Widget>[
                            Expanded(
                              child: TextField(
                                controller: _search,
                                decoration: InputDecoration(
                                  hintText: strings.inboxSearchProducts,
                                  prefixIcon: const Icon(Icons.search),
                                  filled: true,
                                  fillColor: theme
                                      .colorScheme
                                      .surfaceContainerHighest
                                      .withValues(alpha: 0.65),
                                  contentPadding: const EdgeInsets.symmetric(
                                    vertical: 14,
                                  ),
                                  border: OutlineInputBorder(
                                    borderRadius: BorderRadius.circular(999),
                                    borderSide: BorderSide.none,
                                  ),
                                ),
                                onChanged: (value) {
                                  _debounce?.cancel();
                                  _debounce = Timer(
                                    const Duration(milliseconds: 300),
                                    () => unawaited(_load(value)),
                                  );
                                },
                                onSubmitted: (value) =>
                                    unawaited(_handleCode(value)),
                              ),
                            ),
                            const SizedBox(width: 8),
                            IconButton.filledTonal(
                              icon: const Icon(Icons.qr_code_scanner),
                              tooltip: strings.inboxScanBarcode,
                              onPressed: () => unawaited(_scan()),
                            ),
                          ],
                        ),
                        const SizedBox(height: 8),
                        if (_loading)
                          // Skeleton rows: page never blocks, no spinner
                          // void (perceived-speed rule).
                          Column(
                            children: <Widget>[
                              for (var i = 0; i < 4; i++)
                                Container(
                                  height: 56,
                                  margin: const EdgeInsets.only(bottom: 8),
                                  decoration: BoxDecoration(
                                    color: theme
                                        .colorScheme
                                        .surfaceContainerHighest
                                        .withValues(alpha: 0.55),
                                    borderRadius: BorderRadius.circular(16),
                                  ),
                                ),
                            ],
                          )
                        else if (_failed)
                          _orderEmptyState(
                            theme,
                            Icons.cloud_off_outlined,
                            strings.inboxProductsFailed,
                            onRetry: () => unawaited(_load(_search.text)),
                          )
                        else if (_results.isEmpty)
                          _orderEmptyState(
                            theme,
                            Icons.inventory_2_outlined,
                            strings.inboxNoProducts,
                            onRetry: () => unawaited(_load(_search.text)),
                          )
                        else
                          ConstrainedBox(
                            constraints: const BoxConstraints(maxHeight: 300),
                            child: ListView.builder(
                              shrinkWrap: true,
                              itemCount: _results.length,
                              itemBuilder: (context, index) {
                                final product = _results[index];
                                return Padding(
                                  padding: const EdgeInsets.only(bottom: 8),
                                  child: Material(
                                    color: theme
                                        .colorScheme
                                        .surfaceContainerHighest
                                        .withValues(alpha: 0.45),
                                    borderRadius: BorderRadius.circular(16),
                                    child: ListTile(
                                      leading: CircleAvatar(
                                        backgroundColor:
                                            theme.colorScheme.primaryContainer,
                                        child: Icon(
                                          Icons.inventory_2_outlined,
                                          size: 18,
                                          color: theme
                                              .colorScheme
                                              .onPrimaryContainer,
                                        ),
                                      ),
                                      title: Text(
                                        product.name,
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                        style: const TextStyle(
                                          fontWeight: FontWeight.w600,
                                        ),
                                      ),
                                      subtitle: (product.sku ?? '').isNotEmpty
                                          ? Text(product.sku!)
                                          : null,
                                      trailing: Text(
                                        '৳${strings.numText(product.price.toInt())}',
                                        style: const TextStyle(
                                          fontWeight: FontWeight.w800,
                                        ),
                                      ),
                                      onTap: () =>
                                          unawaited(_pickProduct(product)),
                                    ),
                                  ),
                                );
                              },
                            ),
                          ),
                        if (_draft.lines.isNotEmpty) ...<Widget>[
                          const Divider(),
                          for (var i = 0; i < _draft.lines.length; i++)
                            Row(
                              children: <Widget>[
                                SizedBox(
                                  width: 24,
                                  child: Text(
                                    strings.numText(i + 1),
                                    textAlign: TextAlign.center,
                                    style: const TextStyle(
                                      fontWeight: FontWeight.w600,
                                    ),
                                  ),
                                ),
                                Expanded(
                                  child: Text(
                                    _draft.lines[i].name,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                  ),
                                ),
                                IconButton(
                                  icon: const Icon(Icons.remove_circle_outline),
                                  onPressed: () {
                                    final line = _draft.lines[i];
                                    _update(
                                      _draft.copyWith(
                                        lines: line.quantity <= 1
                                            ? <InboxOrderLine>[
                                                for (
                                                  var j = 0;
                                                  j < _draft.lines.length;
                                                  j++
                                                )
                                                  if (j != i) _draft.lines[j],
                                              ]
                                            : <InboxOrderLine>[
                                                for (
                                                  var j = 0;
                                                  j < _draft.lines.length;
                                                  j++
                                                )
                                                  j == i
                                                      ? line.copyWith(
                                                          quantity:
                                                              line.quantity - 1,
                                                        )
                                                      : _draft.lines[j],
                                              ],
                                      ),
                                    );
                                  },
                                ),
                                Text(strings.numText(_draft.lines[i].quantity)),
                                IconButton(
                                  icon: const Icon(Icons.add_circle_outline),
                                  onPressed: () {
                                    final line = _draft.lines[i];
                                    _update(
                                      _draft.copyWith(
                                        lines: <InboxOrderLine>[
                                          for (
                                            var j = 0;
                                            j < _draft.lines.length;
                                            j++
                                          )
                                            j == i
                                                ? line.copyWith(
                                                    quantity: line.quantity + 1,
                                                  )
                                                : _draft.lines[j],
                                        ],
                                      ),
                                    );
                                  },
                                ),
                                Text(
                                  '৳${(_draft.lines[i].price * _draft.lines[i].quantity).toInt()}',
                                ),
                              ],
                            ),
                          Align(
                            alignment: Alignment.centerRight,
                            child: Text(
                              '${strings.inboxSubtotal}: ৳${_subtotal.toInt()}',
                              style: Theme.of(context).textTheme.titleMedium,
                            ),
                          ),
                        ],
                      ] else ...<Widget>[
                        TextField(
                          controller: _name,
                          decoration: _fieldDecoration(
                            theme,
                            strings.inboxCustomerName,
                          ),
                          onChanged: (v) => _update(_draft.copyWith(name: v)),
                        ),
                        _chipRow(
                          strings.inboxSavedNames,
                          summary?.names ?? const <String>[],
                          _name.text,
                          (v) {
                            _name.text = v;
                            _update(_draft.copyWith(name: v));
                          },
                        ),
                        TextField(
                          controller: _phone,
                          keyboardType: TextInputType.phone,
                          decoration: _fieldDecoration(
                            theme,
                            strings.inboxPhone,
                          ),
                          onChanged: (v) => _update(_draft.copyWith(phone: v)),
                        ),
                        _chipRow(
                          strings.inboxSavedPhones,
                          summary?.phones ?? const <String>[],
                          _phone.text,
                          (v) {
                            _phone.text = v;
                            _update(_draft.copyWith(phone: v));
                          },
                        ),
                        TextField(
                          controller: _address,
                          decoration: _fieldDecoration(
                            theme,
                            strings.inboxAddress,
                          ),
                          onChanged: (v) => _update(
                            _draft.copyWith(address: v, clearAddressId: true),
                          ),
                        ),
                        if ((summary?.addresses.length ?? 0) > 1)
                          Padding(
                            padding: const EdgeInsets.only(top: 8),
                            child: Wrap(
                              spacing: 6,
                              runSpacing: 6,
                              crossAxisAlignment: WrapCrossAlignment.center,
                              children: <Widget>[
                                Text(
                                  strings.inboxSavedAddresses,
                                  style: Theme.of(context).textTheme.labelSmall,
                                ),
                                for (final a in summary!.addresses)
                                  ChoiceChip(
                                    label: Text(
                                      a.fullName != null
                                          ? '${a.fullName} · ${a.addressLine}'
                                          : a.addressLine,
                                      overflow: TextOverflow.ellipsis,
                                    ),
                                    selected: a.id == _draft.addressId,
                                    visualDensity: VisualDensity.compact,
                                    onSelected: (_) {
                                      _address.text = a.addressLine;
                                      if (a.fullName != null) {
                                        _name.text = a.fullName!;
                                      }
                                      if (a.phone != null) {
                                        _phone.text = a.phone!;
                                      }
                                      _update(
                                        _draft.copyWith(
                                          address: a.addressLine,
                                          addressId: a.id,
                                          name: a.fullName ?? _draft.name,
                                          phone: a.phone ?? _draft.phone,
                                        ),
                                      );
                                    },
                                  ),
                              ],
                            ),
                          ),
                        SwitchListTile(
                          contentPadding: EdgeInsets.zero,
                          title: Text(strings.inboxDeliverToOther),
                          value: _draft.deliverToOther,
                          onChanged: (v) =>
                              _update(_draft.copyWith(deliverToOther: v)),
                        ),
                        if (_draft.deliverToOther) ...<Widget>[
                          TextField(
                            controller: _recipientName,
                            decoration: _fieldDecoration(
                              theme,
                              strings.inboxRecipientName,
                            ),
                            onChanged: (v) =>
                                _update(_draft.copyWith(recipientName: v)),
                          ),
                          TextField(
                            controller: _recipientPhone,
                            keyboardType: TextInputType.phone,
                            decoration: _fieldDecoration(
                              theme,
                              strings.inboxRecipientPhone,
                            ),
                            onChanged: (v) =>
                                _update(_draft.copyWith(recipientPhone: v)),
                          ),
                          TextField(
                            controller: _recipientAddress,
                            decoration: _fieldDecoration(
                              theme,
                              strings.inboxRecipientAddress,
                            ),
                            onChanged: (v) => _update(
                              _draft.copyWith(
                                recipientAddress: v,
                                clearRecipientAddressId: true,
                              ),
                            ),
                          ),
                          if ((summary?.addresses.length ?? 0) > 0)
                            Padding(
                              padding: const EdgeInsets.only(top: 8),
                              child: Wrap(
                                spacing: 6,
                                runSpacing: 6,
                                children: <Widget>[
                                  for (final a in summary!.addresses)
                                    ChoiceChip(
                                      label: Text(
                                        a.fullName != null
                                            ? '${a.fullName} · ${a.addressLine}'
                                            : a.addressLine,
                                        overflow: TextOverflow.ellipsis,
                                      ),
                                      selected:
                                          a.id == _draft.recipientAddressId,
                                      visualDensity: VisualDensity.compact,
                                      onSelected: (_) {
                                        _recipientAddress.text = a.addressLine;
                                        if (a.fullName != null) {
                                          _recipientName.text = a.fullName!;
                                        }
                                        if (a.phone != null) {
                                          _recipientPhone.text = a.phone!;
                                        }
                                        _update(
                                          _draft.copyWith(
                                            recipientAddress: a.addressLine,
                                            recipientAddressId: a.id,
                                            recipientName:
                                                a.fullName ??
                                                _draft.recipientName,
                                            recipientPhone:
                                                a.phone ??
                                                _draft.recipientPhone,
                                          ),
                                        );
                                      },
                                    ),
                                ],
                              ),
                            ),
                        ],
                        const SizedBox(height: 8),
                        TextField(
                          controller: _shipping,
                          keyboardType: TextInputType.number,
                          decoration: _fieldDecoration(
                            theme,
                            strings.inboxShippingCharge,
                          ),
                          onChanged: (v) =>
                              _update(_draft.copyWith(shippingCharge: v)),
                        ),
                        const SizedBox(height: 8),
                        Align(
                          alignment: Alignment.centerRight,
                          child: Text(
                            '${strings.inboxTotal}: ৳${_total.toInt()}',
                            style: Theme.of(context).textTheme.titleMedium,
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
              ),
              const SizedBox(height: 14),
              // Footer must fit a 360px sheet (Flutter #112: Cancel +
              // Back + Create order overflowed 78px). Step 2 drops
              // Cancel (the header close remains) and the primary
              // action expands instead of sizing to its label.
              Row(
                children: <Widget>[
                  if (_draft.step == 1) ...<Widget>[
                    TextButton(
                      onPressed: _submitting
                          ? null
                          : () => Navigator.of(context).pop(),
                      child: Text(strings.cancel),
                    ),
                    const SizedBox(width: 8),
                  ],
                  if (_draft.step == 1)
                    Expanded(
                      child: FilledButton(
                        style: FilledButton.styleFrom(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 22,
                            vertical: 14,
                          ),
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(999),
                          ),
                        ),
                        onPressed: _draft.lines.isEmpty
                            ? null
                            : () => _update(_draft.copyWith(step: 2)),
                        child: Text(
                          '${strings.inboxStepCheckout} →',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                    )
                  else ...<Widget>[
                    TextButton(
                      onPressed: _submitting
                          ? null
                          : () => _update(_draft.copyWith(step: 1)),
                      child: Text('← ${strings.inboxBack}'),
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: FilledButton(
                        style: FilledButton.styleFrom(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 22,
                            vertical: 14,
                          ),
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(999),
                          ),
                        ),
                        onPressed: _canSubmit
                            ? () => unawaited(_submit())
                            : null,
                        child: _submitting
                            ? const SizedBox(
                                width: 18,
                                height: 18,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                ),
                              )
                            : Text(
                                strings.inboxCreateOrder,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                              ),
                      ),
                    ),
                  ],
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }

  InputDecoration _fieldDecoration(ThemeData theme, String label) {
    return InputDecoration(
      labelText: label,
      filled: true,
      fillColor: theme.colorScheme.surfaceContainerHighest.withValues(
        alpha: 0.45,
      ),
      border: OutlineInputBorder(
        borderRadius: BorderRadius.circular(16),
        borderSide: BorderSide.none,
      ),
      focusedBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(16),
        borderSide: BorderSide(color: theme.colorScheme.primary, width: 1.5),
      ),
    );
  }

  Widget _stepPill(ThemeData theme, String label, bool active) {
    return AnimatedContainer(
      duration: InboxMotion.of(context, InboxMotion.rowState),
      curve: InboxMotion.enter,
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 7),
      decoration: BoxDecoration(
        color: active
            ? theme.colorScheme.primary
            : theme.colorScheme.surfaceContainerHighest.withValues(alpha: 0.65),
        borderRadius: BorderRadius.circular(999),
      ),
      child: Text(
        label,
        style: TextStyle(
          fontWeight: FontWeight.w700,
          color: active
              ? theme.colorScheme.onPrimary
              : theme.colorScheme.onSurfaceVariant,
        ),
      ),
    );
  }

  Widget _orderEmptyState(
    ThemeData theme,
    IconData icon,
    String label, {
    required VoidCallback onRetry,
  }) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 28),
      child: Center(
        child: Column(
          children: <Widget>[
            CircleAvatar(
              radius: 26,
              backgroundColor: theme.colorScheme.surfaceContainerHighest
                  .withValues(alpha: 0.7),
              child: Icon(icon, color: theme.colorScheme.onSurfaceVariant),
            ),
            const SizedBox(height: 12),
            Text(
              label,
              textAlign: TextAlign.center,
              style: theme.textTheme.bodyMedium?.copyWith(
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
            const SizedBox(height: 8),
            IconButton.filledTonal(
              icon: const Icon(Icons.refresh),
              onPressed: onRetry,
            ),
          ],
        ),
      ),
    );
  }
}

/// Skeleton rows while the first page loads — page never blocks.
class _InboxSkeleton extends StatelessWidget {
  const _InboxSkeleton();

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final base = theme.colorScheme.surfaceContainerHighest;
    return ListView.builder(
      itemExtent: 84,
      itemCount: 8,
      itemBuilder: (context, index) => Padding(
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
        child: Row(
          children: <Widget>[
            CircleAvatar(radius: 28, backgroundColor: base),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisAlignment: MainAxisAlignment.center,
                children: <Widget>[
                  Container(height: 14, width: 140, color: base),
                  const SizedBox(height: 8),
                  Container(height: 12, width: 220, color: base),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _TypingDots extends StatefulWidget {
  const _TypingDots();

  @override
  State<_TypingDots> createState() => _TypingDotsState();
}

class _TypingDotsState extends State<_TypingDots>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 900),
  )..repeat();

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final color = Theme.of(context).colorScheme.primary;
    return AnimatedBuilder(
      animation: _controller,
      builder: (context, child) => Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          for (var i = 0; i < 3; i++)
            Container(
              width: 7,
              height: 7,
              margin: const EdgeInsets.only(right: 4),
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: color.withValues(
                  alpha: ((_controller.value * 3).floor() == i) ? 1 : 0.35,
                ),
              ),
            ),
        ],
      ),
    );
  }
}

/// One revealed swipe action (Boss swipe guard).
class _SwipeAction {
  const _SwipeAction({
    required this.icon,
    required this.label,
    required this.color,
    required this.onTap,
  });

  final IconData icon;
  final String label;
  final Color color;
  final VoidCallback onTap;
}

/// Reveal-only swipe: dragging a chat row slides it to expose an
/// action button and STOPS there — release, however far, executes
/// nothing. Only tapping the revealed button runs the action, so an
/// accidental swipe can never assign/resolve/delete a chat. A haptic
/// tick fires when the reveal threshold is crossed; tapping the row
/// or swiping back closes it.
class _SwipeReveal extends StatefulWidget {
  const _SwipeReveal({
    super.key,
    required this.leftAction,
    required this.rightAction,
    required this.child,
  });

  /// Revealed by swiping right (button sits on the left).
  final _SwipeAction leftAction;

  /// Revealed by swiping left (button sits on the right).
  final _SwipeAction rightAction;
  final Widget child;

  @override
  State<_SwipeReveal> createState() => _SwipeRevealState();
}

class _SwipeRevealState extends State<_SwipeReveal>
    with SingleTickerProviderStateMixin {
  static const double _revealWidth = 92;
  static const double _threshold = 56;

  late final AnimationController _controller = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 180),
  );
  double _offset = 0;
  bool _hapticFired = false;

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  void _snapTo(double target) {
    final begin = _offset;
    _controller
      ..reset()
      ..addListener(() {
        if (!mounted) return;
        setState(
          () => _offset =
              begin +
              (target - begin) * Curves.easeOut.transform(_controller.value),
        );
      })
      ..forward();
  }

  void _close() {
    if (_offset != 0) _snapTo(0);
  }

  Widget _button(_SwipeAction action, Alignment alignment) {
    return Align(
      alignment: alignment,
      child: SizedBox(
        width: _revealWidth,
        child: Material(
          color: action.color,
          child: InkWell(
            onTap: () {
              _close();
              action.onTap();
            },
            child: Column(
              mainAxisAlignment: MainAxisAlignment.center,
              children: <Widget>[
                Icon(action.icon, color: Colors.white, size: 22),
                const SizedBox(height: 4),
                Text(
                  action.label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                    color: Colors.white,
                    fontSize: 11,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Stack(
      children: <Widget>[
        // Only the revealed side renders (perf + semantics: hidden
        // buttons must not exist in the tree for every row).
        if (_offset > 0)
          Positioned.fill(
            child: _button(widget.leftAction, Alignment.centerLeft),
          ),
        if (_offset < 0)
          Positioned.fill(
            child: _button(widget.rightAction, Alignment.centerRight),
          ),
        Transform.translate(
          offset: Offset(_offset, 0),
          child: GestureDetector(
            behavior: HitTestBehavior.opaque,
            onHorizontalDragUpdate: (details) {
              setState(() {
                _offset = (_offset + details.delta.dx).clamp(
                  -_revealWidth,
                  _revealWidth,
                );
              });
              if (!_hapticFired && _offset.abs() >= _threshold) {
                _hapticFired = true;
                HapticFeedback.selectionClick();
              }
              if (_offset.abs() < _threshold / 2) _hapticFired = false;
            },
            onHorizontalDragEnd: (_) {
              // Snap open only past the high threshold; NEVER execute
              // here — execution is the revealed button's tap alone.
              if (_offset >= _threshold) {
                _snapTo(_revealWidth);
              } else if (_offset <= -_threshold) {
                _snapTo(-_revealWidth);
              } else {
                _snapTo(0);
              }
            },
            onTap: _offset != 0 ? _close : null,
            child: widget.child,
          ),
        ),
      ],
    );
  }
}

/// Recording red dot with a soft pulse (static when paused).
class _PulseDot extends StatefulWidget {
  const _PulseDot({required this.active});

  final bool active;

  @override
  State<_PulseDot> createState() => _PulseDotState();
}

class _PulseDotState extends State<_PulseDot>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 900),
  )..repeat(reverse: true);

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: _controller,
      builder: (context, _) => Container(
        width: 11,
        height: 11,
        decoration: BoxDecoration(
          color: Colors.red.withValues(
            alpha: widget.active ? 0.55 + _controller.value * 0.45 : 0.4,
          ),
          shape: BoxShape.circle,
        ),
      ),
    );
  }
}

/// Attach sheet body: loads recent photos (permission flow like
/// mic: rationale -> in-app request -> settings one-tap),
/// multi-select with circles, caption + send when selected.
class _AttachSheet extends StatefulWidget {
  const _AttachSheet({
    required this.strings,
    required this.mobile,
    required this.showCatalog,
    required this.onCamera,
    required this.onGalleryFile,
    required this.onFile,
    required this.onCreateOrder,
    required this.onSavedReply,
    required this.onCatalog,
    required this.onSendPhotos,
  });

  final AppStrings strings;
  final bool mobile;
  final bool showCatalog;
  final VoidCallback onCamera;
  final VoidCallback onGalleryFile;
  final VoidCallback onFile;
  final VoidCallback onCreateOrder;
  final VoidCallback onSavedReply;
  final VoidCallback onCatalog;
  final Future<void> Function(List<AssetEntity> assets, String caption)
  onSendPhotos;

  @override
  State<_AttachSheet> createState() => _AttachSheetState();
}

class _AttachSheetState extends State<_AttachSheet>
    with WidgetsBindingObserver {
  List<AssetEntity>? _assets;
  final Set<String> _selected = <String>{};
  final TextEditingController _caption = TextEditingController();
  bool _denied = false;
  bool _permanent = false;

  /// Recent-photo grid is a phone-OS feature (photo_manager).
  /// `widget.mobile` is only layout width — a narrow desktop/web
  /// window must never call PhotoManager (it throws a type error
  /// there); the Gallery/File options below still work everywhere.
  bool get _photoGridSupported =>
      widget.mobile && !kIsWeb && (Platform.isAndroid || Platform.isIOS);

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    if (_photoGridSupported) unawaited(_load());
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _caption.dispose();
    super.dispose();
  }

  static const InboxPermissions _permissions = InboxPermissions();

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // Returning from Android settings: recheck at once instead of
    // leaving a stale denied sheet (round-5 loop).
    if (state == AppLifecycleState.resumed && _denied) {
      unawaited(_load(requestIfDenied: false));
    }
  }

  Future<void> _load({bool requestIfDenied = true}) async {
    // Native Android permission state only (round-5): granted or
    // limited loads the grid, denied asks once via the system
    // dialog, permanently denied shows Open settings. photo_manager
    // is used only to list assets after access is confirmed.
    var state = await _permissions.check(InboxPermission.photos);
    if (requestIfDenied &&
        permissionAction(state) == InboxPermissionAction.request) {
      state = await _permissions.request(InboxPermission.photos);
    }
    if (!mounted) return;
    if (permissionAction(state) != InboxPermissionAction.proceed) {
      setState(() {
        _denied = true;
        _permanent = state == InboxPermissionState.permanentlyDenied;
        _assets = const <AssetEntity>[];
      });
      return;
    }
    try {
      final paths = await PhotoManager.getAssetPathList(
        type: RequestType.image,
        onlyAll: true,
      );
      if (paths.isEmpty) {
        if (mounted) {
          setState(() {
            _denied = false;
            _assets = const <AssetEntity>[];
          });
        }
        return;
      }
      final assets = await paths.first.getAssetListPaged(page: 0, size: 60);
      if (mounted) {
        setState(() {
          _denied = false;
          _assets = assets;
        });
      }
    } catch (error) {
      // Grid listing failed but access is granted: keep the sheet
      // usable (Gallery picker below still works), never claim
      // permission is missing.
      Logger.error('InboxAttach', 'gallery list failed', error);
      if (mounted) {
        setState(() {
          _denied = false;
          _assets = const <AssetEntity>[];
        });
      }
    }
  }

  /// Allow / Open settings button: one clear action per state.
  Future<void> _allowPhotos() async {
    if (_permanent) {
      await _permissions.openSettings();
      await _load(requestIfDenied: false);
      return;
    }
    await _load();
  }

  Widget _option(IconData icon, String label, VoidCallback onTap) {
    final theme = Theme.of(context);
    return InkWell(
      borderRadius: BorderRadius.circular(16),
      onTap: onTap,
      child: SizedBox(
        width: 72,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Container(
              width: 48,
              height: 48,
              decoration: BoxDecoration(
                color: theme.colorScheme.primaryContainer,
                shape: BoxShape.circle,
              ),
              child: Icon(
                icon,
                color: theme.colorScheme.onPrimaryContainer,
                size: 22,
              ),
            ),
            const SizedBox(height: 6),
            Text(
              label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(fontSize: 12),
            ),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final strings = widget.strings;
    final assets = _assets;
    return SafeArea(
      child: ConstrainedBox(
        constraints: BoxConstraints(
          maxHeight: MediaQuery.sizeOf(context).height * 0.82,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            if (_photoGridSupported)
              Flexible(
                child: _denied
                    ? Padding(
                        padding: const EdgeInsets.fromLTRB(20, 12, 20, 4),
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: <Widget>[
                            const Icon(Icons.photo_library_outlined, size: 36),
                            const SizedBox(height: 10),
                            Text(
                              strings.inboxPhotosRationale,
                              textAlign: TextAlign.center,
                            ),
                            const SizedBox(height: 12),
                            FilledButton(
                              onPressed: () => unawaited(_allowPhotos()),
                              child: Text(
                                _permanent
                                    ? strings.inboxMicOpenSettings
                                    : strings.inboxMicAllow,
                              ),
                            ),
                          ],
                        ),
                      )
                    : assets == null
                    ? const Padding(
                        padding: EdgeInsets.all(28),
                        child: CircularProgressIndicator(),
                      )
                    : GridView.builder(
                        shrinkWrap: true,
                        padding: const EdgeInsets.fromLTRB(12, 4, 12, 8),
                        gridDelegate:
                            const SliverGridDelegateWithFixedCrossAxisCount(
                              crossAxisCount: 4,
                              mainAxisSpacing: 4,
                              crossAxisSpacing: 4,
                            ),
                        itemCount: assets.length + 1,
                        itemBuilder: (context, index) {
                          if (index == 0) {
                            return InkWell(
                              borderRadius: BorderRadius.circular(12),
                              onTap: widget.onCamera,
                              child: Container(
                                decoration: BoxDecoration(
                                  color: theme.colorScheme.surfaceContainerHigh,
                                  borderRadius: BorderRadius.circular(12),
                                ),
                                child: Column(
                                  mainAxisAlignment: MainAxisAlignment.center,
                                  children: <Widget>[
                                    Icon(
                                      Icons.photo_camera_outlined,
                                      color: theme.colorScheme.primary,
                                    ),
                                    const SizedBox(height: 4),
                                    Text(
                                      strings.inboxCamera,
                                      style: const TextStyle(fontSize: 11),
                                    ),
                                  ],
                                ),
                              ),
                            );
                          }
                          final asset = assets[index - 1];
                          final selected = _selected.contains(asset.id);
                          return InkWell(
                            borderRadius: BorderRadius.circular(12),
                            onTap: () => setState(() {
                              if (selected) {
                                _selected.remove(asset.id);
                              } else {
                                _selected.add(asset.id);
                              }
                            }),
                            child: Stack(
                              fit: StackFit.expand,
                              children: <Widget>[
                                ClipRRect(
                                  borderRadius: BorderRadius.circular(12),
                                  child: FutureBuilder<Uint8List?>(
                                    future: asset.thumbnailDataWithSize(
                                      const ThumbnailSize.square(240),
                                    ),
                                    builder: (context, snap) {
                                      final data = snap.data;
                                      if (data == null) {
                                        return Container(
                                          color: theme
                                              .colorScheme
                                              .surfaceContainerHigh,
                                        );
                                      }
                                      return Image.memory(
                                        data,
                                        fit: BoxFit.cover,
                                        gaplessPlayback: true,
                                      );
                                    },
                                  ),
                                ),
                                Positioned(
                                  top: 6,
                                  right: 6,
                                  child: Container(
                                    width: 22,
                                    height: 22,
                                    decoration: BoxDecoration(
                                      shape: BoxShape.circle,
                                      color: selected
                                          ? theme.colorScheme.primary
                                          : Colors.black.withValues(
                                              alpha: 0.35,
                                            ),
                                      border: Border.all(
                                        color: Colors.white,
                                        width: 1.6,
                                      ),
                                    ),
                                    child: selected
                                        ? Icon(
                                            Icons.check,
                                            size: 14,
                                            color: theme.colorScheme.onPrimary,
                                          )
                                        : null,
                                  ),
                                ),
                              ],
                            ),
                          );
                        },
                      ),
              ),
            if (_selected.isNotEmpty)
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 4),
                child: Row(
                  children: <Widget>[
                    Expanded(
                      child: TextField(
                        controller: _caption,
                        decoration: InputDecoration(
                          hintText: strings.inboxCaptionHint,
                          isDense: true,
                          filled: true,
                          fillColor: theme.colorScheme.surfaceContainerLow,
                          border: OutlineInputBorder(
                            borderRadius: BorderRadius.circular(999),
                            borderSide: BorderSide.none,
                          ),
                        ),
                      ),
                    ),
                    const SizedBox(width: 10),
                    FilledButton.icon(
                      onPressed: () {
                        final chosen = (assets ?? const <AssetEntity>[])
                            .where((a) => _selected.contains(a.id))
                            .toList(growable: false);
                        unawaited(
                          widget.onSendPhotos(chosen, _caption.text.trim()),
                        );
                      },
                      icon: const Icon(Icons.send, size: 18),
                      label: Text(strings.numText(_selected.length)),
                    ),
                  ],
                ),
              ),
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 12, 12, 16),
              child: SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: Row(
                  children: <Widget>[
                    _option(
                      Icons.photo_library_outlined,
                      strings.inboxGallery,
                      widget.onGalleryFile,
                    ),
                    _option(
                      Icons.attach_file_outlined,
                      strings.inboxAttachFile,
                      widget.onFile,
                    ),
                    _option(
                      Icons.receipt_long_outlined,
                      strings.inboxCreateOrder,
                      widget.onCreateOrder,
                    ),
                    _option(
                      Icons.bolt_outlined,
                      strings.inboxSavedReplies,
                      widget.onSavedReply,
                    ),
                    if (widget.showCatalog)
                      _option(
                        Icons.shopping_bag_outlined,
                        strings.inboxAttachCatalog,
                        widget.onCatalog,
                      ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
