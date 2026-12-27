import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../../core/l10n/app_strings.dart';
import 'inbox_models.dart';
import 'inbox_seed.dart';

/// EcoMate Inbox — Phase 1 UI shell (Boss approved 2026-12-27).
///
/// Telegram principles, EcoMate skin: chat list first, folder chips,
/// swipe right = assign to me, swipe left = resolve (confirm-gated),
/// long-press multi-select, grouped bubbles, one-row composer with
/// `/` saved replies and per-conversation drafts, optimistic send.
/// Seed data only; Phase 2 wires staging `/api/inbox/*` + Socket.IO
/// `/inbox` behind the same widgets. Performance shape from day one:
/// fixed-height virtualised rows, leaf state, RepaintBoundary rows.
class InboxPage extends StatefulWidget {
  const InboxPage({
    super.key,
    this.seedConversations,
    this.loadingDuration = const Duration(milliseconds: 600),
  });

  /// Injected in tests; defaults to [InboxSeedData].
  final List<InboxConversation>? seedConversations;

  /// Skeleton duration (zero in tests).
  final Duration loadingDuration;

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
  final ScrollController _threadScroll = ScrollController();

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

  @override
  void initState() {
    super.initState();
    _conversations = List<InboxConversation>.of(
      widget.seedConversations ?? InboxSeedData.conversations(),
    );
    for (final c in _conversations) {
      _messages[c.id] = List<InboxMessage>.of(InboxSeedData.threadFor(c));
    }
    _threadScroll.addListener(() {
      final show = _threadScroll.hasClients && _threadScroll.offset > 300;
      if (show != _showJump && mounted) setState(() => _showJump = show);
    });
    if (widget.loadingDuration == Duration.zero) {
      _loading = false;
    } else {
      Timer(widget.loadingDuration, () {
        if (mounted) setState(() => _loading = false);
      });
    }
  }

  @override
  void dispose() {
    _composer.dispose();
    _threadScroll.dispose();
    super.dispose();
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
  }

  void _assignToMe(InboxConversation c) {
    _update(c.copyWith(assigneeName: InboxMe.name));
    _snack(context.strings.inboxAssigned);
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
      _update(c.copyWith(resolved: true, unread: 0));
      if (_openId == c.id) {
        setState(() {
          _openId = null;
          _mobileThread = false;
        });
      }
      _snack(strings.inboxResolved);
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
    final message = InboxMessage(
      id: 'local-${_sendSeq++}',
      conversationId: open.id,
      body: text,
      fromCustomer: false,
      timeLabel: 'now',
      status: InboxMessageStatus.sending,
      quote: _replyTo?.body,
    );
    setState(() {
      _messages[open.id] = <InboxMessage>[...?_messages[open.id], message];
      _composer.clear();
      _drafts.remove(open.id);
      _replyTo = null;
    });
    _update(open.copyWith(preview: text, waitingMinutes: 0));
    // Phase 1 optimistic ack; Phase 2 = socket ack / HTTP fallback
    // with the same idempotency key.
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
    final rows = InboxFilter.apply(
      _conversations,
      folder: _folder,
      channel: _channel,
      query: _query,
    );
    return Scaffold(
      appBar: AppBar(
        title: Text(strings.inboxTitle),
        actions: <Widget>[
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
              onChanged: (value) => setState(() => _query = value),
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
          if (_selected.isNotEmpty) _bulkBar(strings),
          Expanded(
            child: _loading
                ? const _InboxSkeleton()
                : rows.isEmpty
                ? Center(
                    child: Text(
                      strings.inboxEmptyFolder,
                      style: theme.textTheme.bodyMedium,
                    ),
                  )
                : ListView.builder(
                    // Fixed row height = virtualisation without
                    // measuring; the Telegram-smooth shape.
                    itemExtent: 72,
                    itemCount: rows.length,
                    itemBuilder: (context, index) =>
                        _row(rows[index], mobile: mobile),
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
                  '${strings.numText(InboxFilter.count(_conversations, folder: folder, channel: _channel))}',
                ),
                selected: _folder == folder,
                onSelected: (_) => setState(() => _folder = folder),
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
              onSelected: (_) => setState(() => _channel = null),
            ),
          ),
          for (final channel in InboxChannel.values)
            Padding(
              padding: const EdgeInsets.only(right: 8),
              child: ChoiceChip(
                avatar: Icon(_channelIcon(channel), size: 16),
                label: Text(_channelLabel(channel)),
                selected: _channel == channel,
                onSelected: (selected) =>
                    setState(() => _channel = selected ? channel : null),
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
            onPressed: () {
              setState(() {
                _conversations = <InboxConversation>[
                  for (final c in _conversations)
                    _selected.contains(c.id)
                        ? c.copyWith(assigneeName: InboxMe.name)
                        : c,
                ];
                _selected.clear();
              });
              _snack(strings.inboxAssigned);
            },
          ),
          TextButton.icon(
            icon: const Icon(Icons.label_outline),
            label: Text(strings.inboxBulkTag),
            onPressed: () {
              setState(() {
                _conversations = <InboxConversation>[
                  for (final c in _conversations)
                    _selected.contains(c.id) && !c.tags.contains('Follow-up')
                        ? c.copyWith(tags: <String>[...c.tags, 'Follow-up'])
                        : c,
                ];
                _selected.clear();
              });
            },
          ),
        ],
      ),
    );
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
                            if (c.assigneeName != null)
                              Tooltip(
                                message: c.assigneeName!,
                                child: CircleAvatar(
                                  radius: 10,
                                  child: Text(
                                    c.assigneeName![0],
                                    style: const TextStyle(fontSize: 10),
                                  ),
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
    final reversed = messages.reversed.toList(growable: false);
    return Scaffold(
      appBar: AppBar(
        leading: mobile
            ? IconButton(
                icon: const Icon(Icons.arrow_back),
                onPressed: () => setState(() => _mobileThread = false),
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
              Expanded(
                child: ListView.builder(
                  controller: _threadScroll,
                  reverse: true,
                  padding: const EdgeInsets.fromLTRB(12, 12, 12, 8),
                  itemCount: reversed.length + 1,
                  itemBuilder: (context, index) {
                    if (index == reversed.length) {
                      return Center(
                        child: Container(
                          margin: const EdgeInsets.only(bottom: 12),
                          padding: const EdgeInsets.symmetric(
                            horizontal: 12,
                            vertical: 4,
                          ),
                          decoration: BoxDecoration(
                            color: theme.colorScheme.surfaceContainerHighest,
                            borderRadius: BorderRadius.circular(999),
                          ),
                          child: Text(
                            strings.inboxToday,
                            style: theme.textTheme.bodySmall,
                          ),
                        ),
                      );
                    }
                    final message = reversed[index];
                    final originalIndex = messages.length - 1 - index;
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
              _composerBar(c, strings),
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
    return Dismissible(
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
              if (m.isImage)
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
                Row(
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    Icon(Icons.play_arrow, color: textColor),
                    const SizedBox(width: 6),
                    _waveform(textColor),
                    const SizedBox(width: 8),
                    Text(
                      '${strings.numText(m.voiceSeconds)}s',
                      style: TextStyle(color: textColor),
                    ),
                  ],
                )
              else
                Text(
                  m.body,
                  style: theme.textTheme.bodyLarge?.copyWith(color: textColor),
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
                  if (mine) ...<Widget>[
                    const SizedBox(width: 4),
                    Icon(
                      m.status == InboxMessageStatus.sending
                          ? Icons.schedule
                          : Icons.done_all,
                      size: 14,
                      color: m.status == InboxMessageStatus.seen
                          ? Colors.lightBlueAccent
                          : textColor.withValues(alpha: 0.75),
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
    final saved = text.startsWith('/')
        ? InboxSeedData.savedReplies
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
              child: ListView(
                shrinkWrap: true,
                children: <Widget>[
                  ListTile(
                    dense: true,
                    title: Text(
                      strings.inboxSavedReplies,
                      style: theme.textTheme.labelLarge,
                    ),
                  ),
                  for (final reply in saved)
                    ListTile(
                      dense: true,
                      leading: const Icon(Icons.bolt_outlined),
                      title: Text(reply, maxLines: 2),
                      onTap: () => setState(() {
                        _composer.text = reply;
                        _composer.selection = TextSelection.collapsed(
                          offset: reply.length,
                        );
                      }),
                    ),
                ],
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
          Padding(
            padding: const EdgeInsets.fromLTRB(8, 6, 8, 8),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.end,
              children: <Widget>[
                IconButton(
                  tooltip: strings.inboxAttach,
                  icon: const Icon(Icons.add_circle_outline),
                  onPressed: () => _attachSheet(c, strings),
                ),
                Expanded(
                  child: TextField(
                    controller: _composer,
                    minLines: 1,
                    maxLines: 5,
                    onChanged: (value) {
                      _drafts[c.id] = value;
                      setState(() {});
                    },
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
                          onPressed: () => _snack(strings.inboxVoiceMessage),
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
                _snack(strings.inboxAttachImage);
              },
            ),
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
                _snack(strings.inboxCreateOrder);
              },
            ),
          ],
        ),
      ),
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
          const SizedBox(height: 18),
          Row(
            children: <Widget>[
              Expanded(
                child: _stat(
                  strings.inboxOrders,
                  strings.numText(fresh.orderCount),
                ),
              ),
              Expanded(child: _stat(strings.inboxTotalSpent, fresh.totalSpent)),
            ],
          ),
          const SizedBox(height: 12),
          _stat(strings.inboxLastOrder, fresh.lastOrderLabel),
          const SizedBox(height: 18),
          Text(strings.inboxAssignee, style: theme.textTheme.labelLarge),
          const SizedBox(height: 6),
          Row(
            children: <Widget>[
              Expanded(
                child: Text(fresh.assigneeName ?? strings.inboxUnassignedLabel),
              ),
              if (!fresh.isMine)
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
                label: Text(strings.inboxBulkTag),
                onPressed: () {
                  if (!fresh.tags.contains('Follow-up')) {
                    _update(
                      fresh.copyWith(
                        tags: <String>[...fresh.tags, 'Follow-up'],
                      ),
                    );
                  }
                },
              ),
            ],
          ),
          const SizedBox(height: 18),
          Text(strings.inboxNote, style: theme.textTheme.labelLarge),
          const SizedBox(height: 6),
          TextFormField(
            key: ValueKey<String>('note-${fresh.id}'),
            initialValue: fresh.note,
            minLines: 2,
            maxLines: 4,
            decoration: InputDecoration(
              hintText: strings.inboxAddNoteHint,
              border: OutlineInputBorder(
                borderRadius: BorderRadius.circular(12),
              ),
            ),
            onFieldSubmitted: (value) => _update(fresh.copyWith(note: value)),
          ),
          const SizedBox(height: 20),
          FilledButton.icon(
            icon: const Icon(Icons.receipt_long_outlined),
            label: Text(strings.inboxCreateOrder),
            onPressed: () => _snack(strings.inboxCreateOrder),
          ),
        ],
      ),
    );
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
