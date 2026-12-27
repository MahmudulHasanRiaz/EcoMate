import 'dart:async';
import 'dart:io';

import 'package:audioplayers/audioplayers.dart';
import 'package:file_selector/file_selector.dart';
import 'package:get_it/get_it.dart';
import 'package:material_ui/material_ui.dart';
import 'package:path_provider/path_provider.dart';
import 'package:record/record.dart';

import '../../core/api/api_exceptions.dart';
import '../../core/api/inbox_api.dart';
import '../../core/auth/auth_repository.dart';
import '../../core/l10n/app_strings.dart';
import 'inbox_models.dart';
import 'inbox_realtime.dart';
import 'inbox_repository.dart';
import 'inbox_seed.dart';

/// EcoMate Inbox — Phase 1 UI shell (Boss approved 2026-12-27).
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

  @override
  State<InboxPage> createState() => _InboxPageState();
}

class _InboxPageState extends State<InboxPage> {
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
  String? _myName;
  bool get _real => _repo != null;
  InboxApi get _api => _repo!.api;

  String? _nextCursor;
  bool _loadingMore = false;
  bool _listError = false;
  bool _stale = false;
  bool _live = false;
  bool _wasLive = false;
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
  bool _typingSent = false;
  final Map<String, Timer> _typingExpiry = <String, Timer>{};
  int _loadSeq = 0;

  InboxFolder _folder = InboxFolder.all;
  InboxChannel? _channel;
  String _query = '';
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
  final AudioRecorder _recorder = AudioRecorder();
  final AudioPlayer _player = AudioPlayer();
  bool _recording = false;
  DateTime? _recordStartedAt;
  Timer? _recordTicker;
  int _recordSeconds = 0;
  String? _playingMessageId;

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
      unawaited(_loadList());
      unawaited(_loadOverview());
      final realtime = _realtime;
      if (realtime != null) {
        _live = realtime.connected;
        realtime.acquire();
        _eventSub = realtime.events.listen(_onRealtimeEvent);
        _connectionSub = realtime.connectionChanges.listen((connected) {
          if (!mounted) return;
          setState(() => _live = connected);
          // Reconnect heal: one list + open-thread reload covers
          // events missed while disconnected (never per message).
          if (connected && _wasLive) {
            unawaited(_loadList());
            final open = _open;
            if (open != null) unawaited(_loadThread(open));
          }
          if (connected) _wasLive = true;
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

  @override
  void dispose() {
    _eventSub?.cancel();
    _connectionSub?.cancel();
    _realtime?.leaveConversation();
    _realtime?.release();
    _searchDebounce?.cancel();
    _typingStop?.cancel();
    for (final timer in _typingExpiry.values) {
      timer.cancel();
    }
    _recordTicker?.cancel();
    unawaited(_recorder.dispose());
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
      if (mounted) setState(() => _overview = overview);
    } catch (_) {
      // Counts fall back to loaded rows; the list itself reports
      // its own error state.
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
      final page = await _repo!.listPage(
        folder: _folder,
        channel: _channel,
        search: _query,
        cursor: more ? _nextCursor : null,
      );
      if (!mounted || seq != _loadSeq) return;
      setState(() {
        _conversations = more
            ? <InboxConversation>[..._conversations, ...page.rows]
            : page.rows;
        _nextCursor = page.nextCursor;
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
    try {
      final page = await _repo!.thread(c.id);
      if (!mounted || _openId != c.id) return;
      setState(() {
        // Keep optimistic rows the server has not echoed yet.
        final pending = (_messages[c.id] ?? const <InboxMessage>[])
            .where(
              (m) =>
                  m.status == InboxMessageStatus.sending &&
                  !page.messages.any(
                    (server) => server.clientMessageId == m.clientMessageId,
                  ),
            )
            .toList(growable: false);
        _messages[c.id] = <InboxMessage>[...page.messages, ...pending];
        _threadTotal = page.messageCount;
        _olderCursor = page.messages.isEmpty ? null : page.messages.first.id;
        _threadLoading = false;
        _stale = false;
      });
      _update(page.conversation.copyWith(unread: 0));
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

  Future<void> _loadOlder(InboxConversation c) async {
    if (!_real || _loadingOlder || _olderCursor == null) return;
    setState(() => _loadingOlder = true);
    try {
      final page = await _repo!.olderMessages(c.id, cursor: _olderCursor!);
      if (!mounted || _openId != c.id) return;
      setState(() {
        final existing = _messages[c.id] ?? const <InboxMessage>[];
        final known = existing.map((m) => m.id).toSet();
        _messages[c.id] = <InboxMessage>[
          ...page.messages.where((m) => !known.contains(m.id)),
          ...existing,
        ];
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
            _messages[conversationId] = applyMessageDelta(thread, message);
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
        if (conversationId == null || event.messageId == null) return;
        setState(() {
          final thread = _messages[conversationId];
          if (thread != null) {
            _messages[conversationId] = applyMessagePatch(
              thread,
              messageId: event.messageId!,
              reactions: event.reactions,
              body: event.body,
              deleted: event.deleted,
            );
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
      final row = conversationFromJson(json);
      setState(() {
        final index = _conversations.indexWhere((c) => c.id == id);
        if (index == -1) {
          if (_channel == null || _channel == row.channel) {
            _conversations = <InboxConversation>[row, ..._conversations];
          }
        } else {
          _conversations = <InboxConversation>[
            for (final c in _conversations) c.id == id ? row : c,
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
        for (final c in _conversations) c.id == next.id ? next : c,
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

  bool _isMine(InboxConversation c) => _real ? c.isMineId(_myUserId) : c.isMine;

  void _assignToMe(InboxConversation c) {
    if (!_real) {
      _update(c.copyWith(assigneeName: InboxMe.name));
      _snack(context.strings.inboxAssigned);
      return;
    }
    final myId = _myUserId;
    if (myId == null || myId.isEmpty) {
      _snack(context.strings.inboxLoadFailed);
      return;
    }
    final previous = c;
    _update(c.copyWith(assigneeId: myId, assigneeName: _myName));
    unawaited(() async {
      try {
        await _api.updateConversation(c.id, {'assignedToUserId': myId});
        if (mounted) _snack(context.strings.inboxAssigned);
      } catch (_) {
        if (!mounted) return;
        _update(previous);
        _snack(context.strings.inboxLoadFailed);
      }
    }());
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
      if (mounted) _snack(strings.inboxResolved);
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

  void _send() {
    final open = _open;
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

  Future<void> _deliver(InboxMessage optimistic) async {
    final conversationId = optimistic.conversationId;
    void settle(InboxMessage next) {
      if (!mounted) return;
      setState(() {
        final thread = _messages[conversationId];
        if (thread != null) {
          _messages[conversationId] = applyMessageDelta(thread, next);
        }
      });
    }

    try {
      final attachment = _pendingAttachments[optimistic.clientMessageId];
      final viaSocket = await _realtime?.sendMessage(
        conversationId: conversationId,
        body: optimistic.body,
        internalNote: optimistic.isNote,
        clientMessageId: optimistic.clientMessageId!,
        replyToMessageId: optimistic.replyToMessageId,
        attachment: attachment?.toJson(),
      );
      if (viaSocket != null) {
        settle(viaSocket);
        return;
      }
      final json = await _api.sendMessageHttp(
        conversationId: conversationId,
        body: optimistic.body,
        internalNote: optimistic.isNote,
        clientMessageId: optimistic.clientMessageId!,
        replyToMessageId: optimistic.replyToMessageId,
        attachment: attachment?.toJson(),
      );
      settle(messageFromJson(json));
    } catch (_) {
      // Failed bubble stays with its idempotency key; tap retries
      // the same key, so a retry can never double-send.
      settle(optimistic.copyWith(status: InboxMessageStatus.failed));
      if (mounted) _snack(context.strings.inboxSendFailed);
    }
  }

  void _retrySend(InboxMessage failed) {
    setState(() {
      final thread = _messages[failed.conversationId];
      if (thread != null) {
        _messages[failed.conversationId] = applyMessageDelta(
          thread,
          failed.copyWith(status: InboxMessageStatus.sending),
        );
      }
    });
    unawaited(_deliver(failed));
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
    return LayoutBuilder(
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
              .where((c) => !c.resolved || _folder == InboxFolder.all)
              .toList(growable: false)
        : InboxFilter.apply(
            _conversations,
            folder: _folder,
            channel: _channel,
            query: _query,
          );
    return Scaffold(
      appBar: AppBar(
        title: Text(strings.inboxTitle),
        actions: <Widget>[
          if (_real)
            Padding(
              padding: const EdgeInsets.only(right: 12),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Icon(
                    Icons.circle,
                    size: 9,
                    color: _live
                        ? Colors.green.shade600
                        : theme.colorScheme.error,
                  ),
                  const SizedBox(width: 5),
                  Text(
                    _live ? strings.inboxLive : strings.inboxOffline,
                    style: theme.textTheme.bodySmall,
                  ),
                ],
              ),
            )
          else
            IconButton(
              tooltip: strings.inboxSeedNotice,
              icon: const Icon(Icons.info_outline),
              onPressed: () => _snack(strings.inboxSeedNotice),
            ),
        ],
      ),
      body: Column(
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 8, 12, 4),
            child: TextField(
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
              decoration: InputDecoration(
                hintText: strings.inboxSearchHint,
                prefixIcon: const Icon(Icons.search),
                isDense: true,
                border: OutlineInputBorder(
                  borderRadius: BorderRadius.circular(12),
                ),
              ),
            ),
          ),
          _folderChips(strings),
          _channelChips(strings),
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
                      // Pre-build ~10 rows ahead: fling stays ahead of
                      // the frame budget without holding the list.
                      scrollCacheExtent: const ScrollCacheExtent.pixels(720),
                      // Fixed row height = virtualisation without
                      // measuring; the Telegram-smooth shape.
                      itemExtent: 72,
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

  Widget _folderChips(AppStrings strings) {
    final labels = <InboxFolder, String>{
      InboxFolder.all: strings.inboxFolderAll,
      InboxFolder.unread: strings.inboxFolderUnread,
      InboxFolder.mine: strings.inboxFolderMine,
      InboxFolder.unassigned: strings.inboxFolderUnassigned,
      InboxFolder.waiting: strings.inboxFolderWaiting,
    };
    return SizedBox(
      height: 44,
      child: ListView(
        scrollDirection: Axis.horizontal,
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
        children: <Widget>[
          for (final folder in InboxFolder.values)
            Padding(
              padding: const EdgeInsets.only(right: 8),
              child: ChoiceChip(
                label: Text(
                  '${labels[folder]} '
                  '${strings.numText(_real ? (_overview?.countFor(folder) ?? (_folder == folder ? _conversations.length : 0)) : InboxFilter.count(_conversations, folder: folder, channel: _channel))}',
                ),
                selected: _folder == folder,
                onSelected: (_) {
                  setState(() => _folder = folder);
                  _reloadForFilter();
                },
              ),
            ),
        ],
      ),
    );
  }

  Widget _channelChips(AppStrings strings) {
    return SizedBox(
      height: 40,
      child: ListView(
        scrollDirection: Axis.horizontal,
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.only(right: 8),
            child: ChoiceChip(
              label: Text(strings.inboxFolderAll),
              selected: _channel == null,
              onSelected: (_) {
                setState(() => _channel = null);
                _reloadForFilter();
              },
            ),
          ),
          for (final channel in InboxChannel.values)
            Padding(
              padding: const EdgeInsets.only(right: 8),
              child: ChoiceChip(
                avatar: Icon(_channelIcon(channel), size: 16),
                label: Text(_channelLabel(channel)),
                selected: _channel == channel,
                onSelected: (selected) {
                  setState(() => _channel = selected ? channel : null);
                  _reloadForFilter();
                },
              ),
            ),
        ],
      ),
    );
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
    final myId = _myUserId;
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
                ? c.copyWith(assigneeId: myId, assigneeName: _myName)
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
    return RepaintBoundary(
      child: Dismissible(
        key: ValueKey<String>('inbox-row-${c.id}'),
        background: _swipeBackground(
          alignment: Alignment.centerLeft,
          color: theme.colorScheme.primary,
          icon: Icons.person_add_alt_outlined,
          label: strings.inboxAssignToMe,
        ),
        secondaryBackground: _swipeBackground(
          alignment: Alignment.centerRight,
          color: Colors.green.shade700,
          icon: Icons.check_circle_outline,
          label: strings.inboxResolve,
        ),
        confirmDismiss: (direction) async {
          if (direction == DismissDirection.startToEnd) {
            _assignToMe(c);
            return false;
          }
          return _confirmResolve(c);
        },
        child: Material(
          color: selected
              ? theme.colorScheme.primaryContainer.withValues(alpha: 0.5)
              : _openId == c.id
              ? theme.colorScheme.surfaceContainerHighest
              : theme.scaffoldBackgroundColor,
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
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              child: Row(
                children: <Widget>[
                  _avatar(c, radius: 24),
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
                                    size: 9,
                                    color: c.priority == InboxPriority.urgent
                                        ? theme.colorScheme.error
                                        : Colors.amber.shade700,
                                  ),
                                ),
                              ),
                            Expanded(
                              child: Text(
                                c.customerName,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: theme.textTheme.titleSmall?.copyWith(
                                  fontWeight: c.unread > 0
                                      ? FontWeight.w700
                                      : FontWeight.w600,
                                ),
                              ),
                            ),
                            Text(
                              _waitingLabel(strings, c.waitingMinutes),
                              style: theme.textTheme.bodySmall?.copyWith(
                                color: c.waitingMinutes >= 30
                                    ? theme.colorScheme.error
                                    : theme.colorScheme.onSurfaceVariant,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 2),
                        Row(
                          children: <Widget>[
                            Expanded(
                              child: Text(
                                c.typing ? strings.inboxTyping : c.preview,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: theme.textTheme.bodyMedium?.copyWith(
                                  color: c.typing
                                      ? theme.colorScheme.primary
                                      : theme.colorScheme.onSurfaceVariant,
                                  fontWeight: c.unread > 0
                                      ? FontWeight.w600
                                      : FontWeight.w400,
                                ),
                              ),
                            ),
                            if (c.assigneeName != null || c.assigneeId != null)
                              Tooltip(
                                message:
                                    c.assigneeName ??
                                    (_isMine(c)
                                        ? (_myName ?? strings.inboxFolderMine)
                                        : strings.inboxAssignee),
                                child: CircleAvatar(
                                  radius: 10,
                                  child:
                                      (c.assigneeName ?? _myName) != null &&
                                          (_isMine(c) || c.assigneeName != null)
                                      ? Text(
                                          (c.assigneeName ?? _myName)![0],
                                          style: const TextStyle(fontSize: 10),
                                        )
                                      : const Icon(Icons.person, size: 12),
                                ),
                              ),
                            if (c.unread > 0) ...<Widget>[
                              const SizedBox(width: 6),
                              Container(
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 7,
                                  vertical: 2,
                                ),
                                decoration: BoxDecoration(
                                  color: theme.colorScheme.primary,
                                  borderRadius: BorderRadius.circular(999),
                                ),
                                child: Text(
                                  strings.numText(c.unread),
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
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _swipeBackground({
    required Alignment alignment,
    required Color color,
    required IconData icon,
    required String label,
  }) {
    return Container(
      color: color,
      alignment: alignment,
      padding: const EdgeInsets.symmetric(horizontal: 20),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Icon(icon, color: Colors.white),
          const SizedBox(width: 8),
          Text(
            label,
            style: const TextStyle(
              color: Colors.white,
              fontWeight: FontWeight.w600,
            ),
          ),
        ],
      ),
    );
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
    // No reversed copy per build (5,000-message thread rebuilt on
    // every keystroke/typing tick): the reverse list indexes into
    // [messages] from the end instead.
    return Scaffold(
      appBar: AppBar(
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
        title: Row(
          children: <Widget>[
            _avatar(c, radius: 18),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    c.customerName,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.titleSmall,
                  ),
                  Text(
                    c.typing ? strings.inboxTyping : _channelLabel(c.channel),
                    style: theme.textTheme.bodySmall?.copyWith(
                      color: theme.colorScheme.onSurfaceVariant,
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
        actions: <Widget>[
          IconButton(
            tooltip: strings.inboxCustomer,
            icon: const Icon(Icons.person_outline),
            onPressed: () {
              if (MediaQuery.sizeOf(context).width >= 900) {
                setState(() => _customerOpen = !_customerOpen);
              } else {
                showModalBottomSheet<void>(
                  context: context,
                  isScrollControlled: true,
                  showDragHandle: true,
                  builder: (_) => SizedBox(
                    height: MediaQuery.sizeOf(context).height * 0.75,
                    child: _customerPanel(c),
                  ),
                );
              }
            },
          ),
          IconButton(
            tooltip: strings.inboxResolve,
            icon: const Icon(Icons.check_circle_outline),
            onPressed: () => _confirmResolve(c),
          ),
        ],
      ),
      body: Stack(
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
                    : ListView.builder(
                        controller: _threadScroll,
                        reverse: true,
                        scrollCacheExtent: const ScrollCacheExtent.pixels(1000),
                        padding: const EdgeInsets.fromLTRB(12, 12, 12, 8),
                        itemCount:
                            messages.length +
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
                          if (hasOlder && index == messages.length + 1) {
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
                          if (index == messages.length) {
                            return Center(
                              child: Container(
                                margin: const EdgeInsets.only(bottom: 12),
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 12,
                                  vertical: 4,
                                ),
                                decoration: BoxDecoration(
                                  color:
                                      theme.colorScheme.surfaceContainerHighest,
                                  borderRadius: BorderRadius.circular(999),
                                ),
                                child: Text(
                                  strings.inboxToday,
                                  style: theme.textTheme.bodySmall,
                                ),
                              ),
                            );
                          }
                          final originalIndex = messages.length - 1 - index;
                          final message = messages[originalIndex];
                          final grouped =
                              originalIndex > 0 &&
                              messages[originalIndex - 1].fromCustomer ==
                                  message.fromCustomer;
                          return _bubble(message, grouped: grouped);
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
              ValueListenableBuilder<int>(
                valueListenable: _composerRevision,
                builder: (context, _, _) => _composerBar(c, strings),
              ),
            ],
          ),
          if (_showJump)
            Positioned(
              right: 16,
              bottom: 92,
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
        ],
      ),
    );
  }

  Widget _bubble(InboxMessage m, {required bool grouped}) {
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
          onTap: m.status == InboxMessageStatus.failed && _real
              ? () => _retrySend(m)
              : null,
          onLongPress: _real && !m.deleted
              ? () => unawaited(_reactTo(m))
              : null,
          child: Align(
            alignment: mine ? Alignment.centerRight : Alignment.centerLeft,
            child: Container(
              constraints: BoxConstraints(
                maxWidth: MediaQuery.sizeOf(context).width * 0.78,
              ),
              margin: EdgeInsets.only(top: grouped ? 2 : 10, bottom: 2),
              padding: const EdgeInsets.fromLTRB(12, 8, 12, 6),
              decoration: BoxDecoration(
                color: bubbleColor,
                borderRadius: BorderRadius.only(
                  topLeft: const Radius.circular(16),
                  topRight: const Radius.circular(16),
                  bottomLeft: Radius.circular(mine ? 16 : 4),
                  bottomRight: Radius.circular(mine ? 4 : 16),
                ),
              ),
              child: Column(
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
                        m.quote!,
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
                  else if (m.isImage && m.attachmentUrl != null)
                    GestureDetector(
                      onTap: () => _openMediaViewer(m),
                      child: ClipRRect(
                        borderRadius: BorderRadius.circular(12),
                        child: Image.network(
                          m.attachmentUrl!,
                          width: 220,
                          height: 150,
                          fit: BoxFit.cover,
                          // Decode at display size, never full resolution.
                          cacheWidth: 440,
                          errorBuilder: (context, error, stackTrace) =>
                              Container(
                                width: 220,
                                height: 150,
                                color: textColor.withValues(alpha: 0.12),
                                child: Icon(
                                  Icons.broken_image_outlined,
                                  color: textColor,
                                ),
                              ),
                        ),
                      ),
                    )
                  else if (m.isImage)
                    Container(
                      width: 220,
                      height: 150,
                      decoration: BoxDecoration(
                        gradient: LinearGradient(
                          colors: <Color>[
                            theme.colorScheme.primary.withValues(alpha: 0.55),
                            theme.colorScheme.tertiary.withValues(alpha: 0.55),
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
                    )
                  else if (m.isVoice)
                    GestureDetector(
                      onTap: m.attachmentUrl == null
                          ? null
                          : () => unawaited(_toggleVoice(m)),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: <Widget>[
                          Icon(
                            _playingMessageId == m.id
                                ? Icons.pause
                                : Icons.play_arrow,
                            color: textColor,
                          ),
                          const SizedBox(width: 6),
                          _waveform(textColor),
                          const SizedBox(width: 8),
                          Text(
                            '${strings.numText(m.voiceSeconds)}s',
                            style: TextStyle(color: textColor),
                          ),
                        ],
                      ),
                    )
                  else if (m.catalogProducts.isNotEmpty)
                    Column(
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
                                    child: Image.network(
                                      product.imageUrl!,
                                      width: 44,
                                      height: 44,
                                      fit: BoxFit.cover,
                                      cacheWidth: 88,
                                      errorBuilder: (c, e, t) => const SizedBox(
                                        width: 44,
                                        height: 44,
                                        child: Icon(
                                          Icons.shopping_bag_outlined,
                                        ),
                                      ),
                                    ),
                                  )
                                else
                                  const Icon(Icons.shopping_bag_outlined),
                                const SizedBox(width: 8),
                                Flexible(
                                  child: Column(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.start,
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
                                          color: textColor.withValues(
                                            alpha: 0.8,
                                          ),
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                              ],
                            ),
                          ),
                        if (m.body.isNotEmpty)
                          Text(m.body, style: TextStyle(color: textColor)),
                      ],
                    )
                  else if (m.isFile || m.isVideo)
                    Row(
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        Icon(
                          m.isVideo
                              ? Icons.videocam_outlined
                              : Icons.description_outlined,
                          color: textColor,
                        ),
                        const SizedBox(width: 8),
                        Flexible(
                          child: Text(
                            m.attachmentName ??
                                (m.isVideo
                                    ? strings.inboxVideo
                                    : strings.inboxFile),
                            style: TextStyle(color: textColor),
                          ),
                        ),
                      ],
                    )
                  else
                    Text(
                      m.body,
                      style: theme.textTheme.bodyLarge?.copyWith(
                        color: textColor,
                      ),
                    ),
                  const SizedBox(height: 2),
                  Row(
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      for (final reaction in m.reactions)
                        Padding(
                          padding: const EdgeInsets.only(right: 4),
                          child: Text(reaction),
                        ),
                      Text(
                        m.timeLabel,
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: textColor.withValues(alpha: 0.75),
                          fontSize: 11,
                        ),
                      ),
                      if (mine && !m.isNote) ...<Widget>[
                        const SizedBox(width: 4),
                        Icon(
                          m.status == InboxMessageStatus.sending
                              ? Icons.schedule
                              : m.status == InboxMessageStatus.failed
                              ? Icons.error_outline
                              : Icons.done_all,
                          size: 14,
                          color: m.status == InboxMessageStatus.seen
                              ? Colors.lightBlueAccent
                              : m.status == InboxMessageStatus.failed
                              ? theme.colorScheme.error
                              : textColor.withValues(alpha: 0.75),
                        ),
                      ],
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

  Future<void> _reactTo(InboxMessage m) async {
    const emojis = <String>['❤️', '👍', '😂', '😮', '😢', '🙏'];
    final picked = await showModalBottomSheet<String>(
      context: context,
      builder: (sheetContext) => SafeArea(
        child: Row(
          mainAxisAlignment: MainAxisAlignment.spaceEvenly,
          children: <Widget>[
            for (final emoji in emojis)
              IconButton(
                icon: Text(emoji, style: const TextStyle(fontSize: 24)),
                onPressed: () => Navigator.of(sheetContext).pop(emoji),
              ),
          ],
        ),
      ),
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

  Widget _waveform(Color color) {
    const heights = <double>[8, 14, 20, 12, 18, 10, 16, 9, 15, 11];
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        for (final h in heights)
          Container(
            width: 3,
            height: h,
            margin: const EdgeInsets.only(right: 2),
            decoration: BoxDecoration(
              color: color.withValues(alpha: 0.8),
              borderRadius: BorderRadius.circular(2),
            ),
          ),
      ],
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
            Container(
              margin: const EdgeInsets.fromLTRB(12, 6, 12, 0),
              padding: const EdgeInsets.fromLTRB(12, 6, 4, 6),
              decoration: BoxDecoration(
                color: theme.colorScheme.surfaceContainerHighest,
                borderRadius: BorderRadius.circular(10),
              ),
              child: Row(
                children: <Widget>[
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
                    icon: const Icon(Icons.close, size: 18),
                    onPressed: () => setState(() => _replyTo = null),
                  ),
                ],
              ),
            ),
          if (_recording)
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 6, 12, 0),
              child: Row(
                children: <Widget>[
                  Icon(
                    Icons.fiber_manual_record,
                    color: theme.colorScheme.error,
                    size: 14,
                  ),
                  const SizedBox(width: 8),
                  Text(
                    '${strings.inboxRecording} '
                    '${strings.numText(_recordSeconds)}s',
                  ),
                  const Spacer(),
                  TextButton(
                    onPressed: () => unawaited(_cancelRecording()),
                    child: Text(strings.cancel),
                  ),
                  FilledButton(
                    onPressed: () => unawaited(_stopAndSendVoice(c)),
                    child: Text(strings.inboxSendVoice),
                  ),
                ],
              ),
            ),
          Padding(
            padding: const EdgeInsets.fromLTRB(8, 6, 8, 8),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.end,
              children: <Widget>[
                // Attach: image/file upload + create order are real
                // (Phase 3). Catalog send stays hidden in real mode:
                // Rust accepts catalogProductIds but does not store
                // the snapshot yet (handlers_send.rs), so sending
                // would drop the products — never a fake button.
                IconButton(
                  tooltip: strings.inboxAttach,
                  icon: _uploading
                      ? const SizedBox(
                          width: 20,
                          height: 20,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        )
                      : const Icon(Icons.add_circle_outline),
                  onPressed: _uploading ? null : () => _attachSheet(c, strings),
                ),
                Expanded(
                  child: TextField(
                    controller: _composer,
                    minLines: 1,
                    maxLines: 5,
                    onChanged: _onComposerChanged,
                    decoration: InputDecoration(
                      hintText: strings.inboxComposerHint,
                      isDense: true,
                      border: OutlineInputBorder(
                        borderRadius: BorderRadius.circular(12),
                      ),
                    ),
                  ),
                ),
                const SizedBox(width: 6),
                AnimatedSwitcher(
                  duration: const Duration(milliseconds: 160),
                  child: text.trim().isEmpty
                      ? IconButton.filled(
                          key: const ValueKey<String>('mic'),
                          tooltip: strings.inboxVoiceMessage,
                          icon: const Icon(Icons.mic_none_outlined),
                          onPressed: _real
                              ? () => unawaited(_startRecording(c))
                              : () => _snack(strings.inboxVoiceMessage),
                        )
                      : IconButton.filled(
                          key: const ValueKey<String>('send'),
                          icon: const Icon(Icons.send),
                          onPressed: _send,
                        ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  void _attachSheet(InboxConversation c, AppStrings strings) {
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (sheetContext) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            ListTile(
              leading: const Icon(Icons.image_outlined),
              title: Text(strings.inboxAttachImage),
              onTap: () {
                Navigator.of(sheetContext).pop();
                if (_real) {
                  unawaited(_pickAndSend(c, imagesOnly: true));
                } else {
                  _snack(strings.inboxAttachImage);
                }
              },
            ),
            ListTile(
              leading: const Icon(Icons.attach_file_outlined),
              title: Text(strings.inboxAttachFile),
              onTap: () {
                Navigator.of(sheetContext).pop();
                if (_real) {
                  unawaited(_pickAndSend(c, imagesOnly: false));
                } else {
                  _snack(strings.inboxAttachFile);
                }
              },
            ),
            // Catalog send hidden in real mode (Rust snapshot gap,
            // see composer comment); seed preview keeps the tile.
            if (!_real)
              ListTile(
                leading: const Icon(Icons.shopping_bag_outlined),
                title: Text(strings.inboxAttachCatalog),
                onTap: () {
                  Navigator.of(sheetContext).pop();
                  _snack(strings.inboxAttachCatalog);
                },
              ),
            ListTile(
              leading: const Icon(Icons.receipt_long_outlined),
              title: Text(strings.inboxCreateOrder),
              onTap: () {
                Navigator.of(sheetContext).pop();
                if (_real) {
                  unawaited(_createOrderFlow(c));
                } else {
                  _snack(strings.inboxCreateOrder);
                }
              },
            ),
          ],
        ),
      ),
    );
  }

  // ---- Phase 3 work tools ------------------------------------------------

  Future<void> _pickAndSend(
    InboxConversation c, {
    required bool imagesOnly,
  }) async {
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
  }) async {
    final strings = context.strings;
    setState(() => _uploading = true);
    _snack(strings.inboxUploading);
    try {
      final json = await _api.uploadMedia(
        conversationId: c.id,
        bytes: bytes,
        filename: filename,
        mimeType: mimeType,
        durationSeconds: durationSeconds,
      );
      final attachment = attachmentFromUpload(
        json,
        fallbackMimeType: mimeType,
        fallbackName: filename,
        fallbackSize: bytes.length,
        fallbackDurationSeconds: durationSeconds,
      );
      if (attachment == null) throw const FormatException('no url');
      if (!mounted) return;
      final clientMessageId =
          'app-${DateTime.now().microsecondsSinceEpoch}-${_sendSeq++}';
      _pendingAttachments[clientMessageId] = attachment;
      final optimistic = InboxMessage(
        id: 'optimistic:$clientMessageId',
        conversationId: c.id,
        body: '',
        fromCustomer: false,
        timeLabel: formatMessageTime(DateTime.now()),
        createdAt: DateTime.now().toUtc(),
        status: InboxMessageStatus.sending,
        clientMessageId: clientMessageId,
        isImage: attachment.kind == 'image',
        isVoice: attachment.kind == 'voice',
        voiceSeconds: attachment.durationSeconds ?? 0,
        attachmentUrl: attachment.url,
        attachmentKind: attachment.kind,
        attachmentName: attachment.name,
        attachmentMimeType: attachment.mimeType,
        attachmentSizeBytes: attachment.sizeBytes,
      );
      setState(() {
        _messages[c.id] = <InboxMessage>[...?_messages[c.id], optimistic];
      });
      await _deliver(optimistic);
    } catch (_) {
      if (mounted) _snack(strings.inboxUploadFailed);
    } finally {
      if (mounted) setState(() => _uploading = false);
    }
  }

  Future<void> _startRecording(InboxConversation c) async {
    final strings = context.strings;
    try {
      if (!await _recorder.hasPermission()) {
        if (mounted) _snack(strings.inboxMicDenied);
        return;
      }
      final dir = await getTemporaryDirectory();
      final path =
          '${dir.path}/inbox-voice-${DateTime.now().millisecondsSinceEpoch}.m4a';
      await _recorder.start(
        const RecordConfig(encoder: AudioEncoder.aacLc),
        path: path,
      );
      if (!mounted) return;
      setState(() {
        _recording = true;
        _recordSeconds = 0;
        _recordStartedAt = DateTime.now();
      });
      _recordTicker?.cancel();
      _recordTicker = Timer.periodic(const Duration(seconds: 1), (_) {
        if (!mounted) return;
        setState(() => _recordSeconds++);
        // Server voice cap is 120s (chat_upload.rs); stop at cap.
        if (_recordSeconds >= 120) unawaited(_stopAndSendVoice(c));
      });
    } catch (_) {
      if (mounted) _snack(strings.inboxMicDenied);
    }
  }

  Future<void> _cancelRecording() async {
    _recordTicker?.cancel();
    try {
      final path = await _recorder.stop();
      if (path != null) {
        unawaited(File(path).delete().catchError((_) => File(path)));
      }
    } catch (_) {}
    if (mounted) setState(() => _recording = false);
  }

  Future<void> _stopAndSendVoice(InboxConversation c) async {
    _recordTicker?.cancel();
    final seconds = _recordStartedAt == null
        ? _recordSeconds
        : DateTime.now().difference(_recordStartedAt!).inSeconds;
    String? path;
    try {
      path = await _recorder.stop();
    } catch (_) {}
    if (mounted) setState(() => _recording = false);
    if (path == null || seconds < 1) return;
    final bytes = await File(path).readAsBytes();
    unawaited(File(path).delete().catchError((_) => File(path!)));
    if (!mounted) return;
    await _uploadAndSend(
      c,
      bytes: bytes,
      filename: 'voice.m4a',
      mimeType: 'audio/x-m4a',
      durationSeconds: seconds,
    );
  }

  Future<void> _toggleVoice(InboxMessage m) async {
    if (_playingMessageId == m.id) {
      await _player.pause();
      if (mounted) setState(() => _playingMessageId = null);
      return;
    }
    await _player.stop();
    if (!mounted) return;
    setState(() => _playingMessageId = m.id);
    _player.onPlayerComplete.first.then((_) {
      if (mounted && _playingMessageId == m.id) {
        setState(() => _playingMessageId = null);
      }
    }).ignore();
    await _player.play(UrlSource(m.attachmentUrl!));
  }

  /// Full-screen pinch-zoom media viewer; image decodes lazily at
  /// display size first (cacheWidth), never a blocking load.
  void _openMediaViewer(InboxMessage m) {
    final url = m.attachmentUrl;
    if (url == null) return;
    showDialog<void>(
      context: context,
      builder: (dialogContext) => Dialog.fullscreen(
        backgroundColor: Colors.black,
        child: Stack(
          children: <Widget>[
            Center(
              child: InteractiveViewer(
                minScale: 0.8,
                maxScale: 5,
                child: Image.network(
                  url,
                  fit: BoxFit.contain,
                  // Cap decode at ~2x screen width (pinch headroom)
                  // instead of full camera resolution in memory.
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
            ),
            Positioned(
              top: 8,
              right: 8,
              child: IconButton(
                icon: const Icon(Icons.close, color: Colors.white),
                onPressed: () => Navigator.of(dialogContext).pop(),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _createOrderFlow(InboxConversation c) async {
    final strings = context.strings;
    final created = await showDialog<String>(
      context: context,
      builder: (dialogContext) =>
          _CreateOrderDialog(conversation: c, repository: _repo!, api: _api),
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
    return Scaffold(
      appBar: AppBar(title: Text(strings.inboxCustomer)),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: <Widget>[
          Center(child: _avatar(fresh, radius: 36)),
          const SizedBox(height: 10),
          Center(
            child: Text(fresh.customerName, style: theme.textTheme.titleMedium),
          ),
          Center(
            child: Text(
              '${_channelLabel(fresh.channel)} · ${fresh.phone}',
              style: theme.textTheme.bodySmall?.copyWith(
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
          ),
          // customerSummary is null in Rust (not yet ported):
          // order stats stay hidden in real mode, never faked.
          if (!_real) ...<Widget>[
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
          if (fresh.accountName.isNotEmpty) ...<Widget>[
            const SizedBox(height: 18),
            _stat(_channelLabel(fresh.channel), fresh.accountName),
          ],
          const SizedBox(height: 18),
          Text(strings.inboxAssignee, style: theme.textTheme.labelLarge),
          const SizedBox(height: 6),
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  fresh.assigneeName ??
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
        ],
      ),
    );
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
        color: theme.colorScheme.surfaceContainerHighest,
        borderRadius: BorderRadius.circular(16),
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

  Widget _avatar(InboxConversation c, {required double radius}) {
    final theme = Theme.of(context);
    return Stack(
      clipBehavior: Clip.none,
      children: <Widget>[
        CircleAvatar(
          radius: radius,
          backgroundColor: theme.colorScheme.primaryContainer,
          child: Text(
            c.customerName.isEmpty ? '?' : c.customerName[0],
            style: TextStyle(
              fontSize: radius * 0.8,
              fontWeight: FontWeight.w700,
              color: theme.colorScheme.onPrimaryContainer,
            ),
          ),
        ),
        Positioned(
          right: -2,
          bottom: -2,
          child: Container(
            width: 18,
            height: 18,
            decoration: BoxDecoration(
              color: _channelColor(c.channel),
              shape: BoxShape.circle,
              border: Border.all(
                color: theme.scaffoldBackgroundColor,
                width: 2,
              ),
            ),
            child: Icon(_channelIcon(c.channel), size: 10, color: Colors.white),
          ),
        ),
      ],
    );
  }

  String _waitingLabel(AppStrings strings, int minutes) {
    if (minutes <= 0) return '';
    if (minutes < 60) return strings.inboxWaitingMinutes(minutes);
    return strings.inboxWaitingHours((minutes / 60).ceil());
  }

  static IconData _channelIcon(InboxChannel channel) => switch (channel) {
    InboxChannel.messenger => Icons.chat_bubble,
    InboxChannel.instagram => Icons.camera_alt,
    InboxChannel.whatsapp => Icons.phone,
    InboxChannel.tiktok => Icons.music_note,
    InboxChannel.website => Icons.language,
  };

  static Color _channelColor(InboxChannel channel) => switch (channel) {
    InboxChannel.messenger => const Color(0xFF0084FF),
    InboxChannel.instagram => const Color(0xFFE1306C),
    InboxChannel.whatsapp => const Color(0xFF25D366),
    InboxChannel.tiktok => const Color(0xFF111111),
    InboxChannel.website => const Color(0xFF0E7490),
  };

  static String _channelLabel(InboxChannel channel) => switch (channel) {
    InboxChannel.messenger => 'Messenger',
    InboxChannel.instagram => 'Instagram',
    InboxChannel.whatsapp => 'WhatsApp',
    InboxChannel.tiktok => 'TikTok',
    InboxChannel.website => 'Website',
  };
}

/// Create order from chat (Phase 3): real `GET /products` picker +
/// `POST /orders`, admin CreateOrderDialog parity — variant pick
/// when several, never silently the first; name/phone prefilled
/// from the conversation, nothing invented.
class _CreateOrderDialog extends StatefulWidget {
  const _CreateOrderDialog({
    required this.conversation,
    required this.repository,
    required this.api,
  });

  final InboxConversation conversation;
  final InboxRepository repository;
  final InboxApi api;

  @override
  State<_CreateOrderDialog> createState() => _CreateOrderDialogState();
}

class _CreateOrderDialogState extends State<_CreateOrderDialog> {
  late final TextEditingController _name = TextEditingController(
    text: widget.conversation.customerName,
  );
  late final TextEditingController _phone = TextEditingController(
    text: widget.conversation.phone,
  );
  final TextEditingController _address = TextEditingController();
  final TextEditingController _shipping = TextEditingController(text: '0');
  final TextEditingController _search = TextEditingController();
  List<InboxProduct> _results = const <InboxProduct>[];
  List<InboxOrderLine> _lines = const <InboxOrderLine>[];
  bool _loading = true;
  bool _failed = false;
  bool _submitting = false;
  Timer? _debounce;
  int _requestSeq = 0;

  @override
  void initState() {
    super.initState();
    unawaited(_load(''));
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _name.dispose();
    _phone.dispose();
    _address.dispose();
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

  num get _total =>
      _lines.fold<num>(0, (sum, l) => sum + l.price * l.quantity) +
      (num.tryParse(_shipping.text.trim()) ?? 0);

  bool get _canSubmit =>
      !_submitting &&
      _lines.isNotEmpty &&
      _name.text.trim().isNotEmpty &&
      _phone.text.trim().isNotEmpty;

  void _addLine(InboxProduct product, [InboxProductVariant? variant]) {
    final chosen =
        variant ??
        (product.variants.length == 1 ? product.variants.first : null);
    final price = chosen?.price ?? product.price;
    final index = _lines.indexWhere(
      (l) => l.productId == product.id && l.variantId == chosen?.id,
    );
    setState(() {
      if (index >= 0) {
        _lines = <InboxOrderLine>[
          for (var i = 0; i < _lines.length; i++)
            i == index
                ? _lines[i].copyWith(quantity: _lines[i].quantity + 1)
                : _lines[i],
        ];
      } else {
        _lines = <InboxOrderLine>[
          ..._lines,
          InboxOrderLine(
            productId: product.id,
            variantId: chosen?.id,
            name: chosen != null && chosen.name.isNotEmpty
                ? '${product.name} (${chosen.name})'
                : product.name,
            quantity: 1,
            price: price,
          ),
        ];
      }
    });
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

  Future<void> _submit() async {
    final strings = context.strings;
    setState(() => _submitting = true);
    try {
      final order = await widget.api.createOrder(
        createOrderBody(
          conversation: widget.conversation,
          lines: _lines,
          name: _name.text,
          phone: _phone.text,
          address: _address.text,
          shippingCharge: num.tryParse(_shipping.text.trim()) ?? 0,
        ),
      );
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

  @override
  Widget build(BuildContext context) {
    final strings = context.strings;
    return AlertDialog(
      title: Text(strings.inboxCreateOrder),
      content: SizedBox(
        width: 520,
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              TextField(
                controller: _name,
                decoration: InputDecoration(
                  labelText: strings.inboxCustomerName,
                ),
                onChanged: (_) => setState(() {}),
              ),
              TextField(
                controller: _phone,
                keyboardType: TextInputType.phone,
                decoration: InputDecoration(labelText: strings.inboxPhone),
                onChanged: (_) => setState(() {}),
              ),
              TextField(
                controller: _address,
                decoration: InputDecoration(labelText: strings.inboxAddress),
              ),
              const SizedBox(height: 12),
              TextField(
                controller: _search,
                decoration: InputDecoration(
                  hintText: strings.inboxSearchProducts,
                  prefixIcon: const Icon(Icons.search),
                  isDense: true,
                  border: OutlineInputBorder(
                    borderRadius: BorderRadius.circular(12),
                  ),
                ),
                onChanged: (value) {
                  _debounce?.cancel();
                  _debounce = Timer(
                    const Duration(milliseconds: 300),
                    () => unawaited(_load(value)),
                  );
                },
              ),
              const SizedBox(height: 8),
              if (_loading)
                const Padding(
                  padding: EdgeInsets.all(16),
                  child: Center(child: CircularProgressIndicator()),
                )
              else if (_failed)
                Text(strings.inboxProductsFailed)
              else if (_results.isEmpty)
                Text(strings.inboxNoProducts)
              else
                ConstrainedBox(
                  constraints: const BoxConstraints(maxHeight: 220),
                  child: ListView.builder(
                    shrinkWrap: true,
                    itemCount: _results.length,
                    itemBuilder: (context, index) {
                      final product = _results[index];
                      return ListTile(
                        dense: true,
                        title: Text(
                          product.name,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                        trailing: Text('৳${product.price.toInt()}'),
                        onTap: () => unawaited(_pickProduct(product)),
                      );
                    },
                  ),
                ),
              if (_lines.isNotEmpty) ...<Widget>[
                const Divider(),
                for (var i = 0; i < _lines.length; i++)
                  Row(
                    children: <Widget>[
                      Expanded(
                        child: Text(
                          _lines[i].name,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      IconButton(
                        icon: const Icon(Icons.remove_circle_outline),
                        onPressed: () => setState(() {
                          final line = _lines[i];
                          _lines = line.quantity <= 1
                              ? <InboxOrderLine>[
                                  for (var j = 0; j < _lines.length; j++)
                                    if (j != i) _lines[j],
                                ]
                              : <InboxOrderLine>[
                                  for (var j = 0; j < _lines.length; j++)
                                    j == i
                                        ? line.copyWith(
                                            quantity: line.quantity - 1,
                                          )
                                        : _lines[j],
                                ];
                        }),
                      ),
                      Text(strings.numText(_lines[i].quantity)),
                      IconButton(
                        icon: const Icon(Icons.add_circle_outline),
                        onPressed: () => setState(() {
                          _lines = <InboxOrderLine>[
                            for (var j = 0; j < _lines.length; j++)
                              j == i
                                  ? _lines[j].copyWith(
                                      quantity: _lines[j].quantity + 1,
                                    )
                                  : _lines[j],
                          ];
                        }),
                      ),
                      Text(
                        '৳${(_lines[i].price * _lines[i].quantity).toInt()}',
                      ),
                    ],
                  ),
              ],
              const SizedBox(height: 8),
              TextField(
                controller: _shipping,
                keyboardType: TextInputType.number,
                decoration: InputDecoration(
                  labelText: strings.inboxShippingCharge,
                ),
                onChanged: (_) => setState(() {}),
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
          ),
        ),
      ),
      actions: <Widget>[
        TextButton(
          onPressed: _submitting ? null : () => Navigator.of(context).pop(),
          child: Text(strings.cancel),
        ),
        FilledButton(
          onPressed: _canSubmit ? () => unawaited(_submit()) : null,
          child: Text(strings.inboxCreateOrder),
        ),
      ],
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
      itemExtent: 72,
      itemCount: 8,
      itemBuilder: (context, index) => Padding(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
        child: Row(
          children: <Widget>[
            CircleAvatar(radius: 24, backgroundColor: base),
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
