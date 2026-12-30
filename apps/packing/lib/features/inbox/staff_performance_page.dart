/// Staff performance (Boss 2026-12-30) — EcoChat owner view, same
/// clean 3 blocks as web: range chips, team strip 2x2, staff rows
/// tap -> that staff's conversations. Medians credited to whoever
/// actually replied/resolved. Entry gated by
/// [inboxCanViewStaffPerformance] (hidden, never locked).
library;

import 'package:material_ui/material_ui.dart';

import '../../core/api/inbox_api.dart';
import '../../core/l10n/app_strings.dart';
import 'platform_icon.dart';

enum StaffPerfPreset { today, days7, days30, month }

/// Dhaka-calendar inclusive range for [preset] (UTC+6, no DST).
({String from, String to}) staffPerfRange(
  StaffPerfPreset preset, {
  DateTime? now,
}) {
  final dhaka = (now ?? DateTime.now()).toUtc().add(const Duration(hours: 6));
  String fmt(DateTime d) =>
      '${d.year.toString().padLeft(4, '0')}-'
      '${d.month.toString().padLeft(2, '0')}-'
      '${d.day.toString().padLeft(2, '0')}';
  final today = DateTime.utc(dhaka.year, dhaka.month, dhaka.day);
  return switch (preset) {
    StaffPerfPreset.today => (from: fmt(today), to: fmt(today)),
    StaffPerfPreset.days30 => (
      from: fmt(today.subtract(const Duration(days: 29))),
      to: fmt(today),
    ),
    StaffPerfPreset.month => (
      from: fmt(DateTime.utc(today.year, today.month, 1)),
      to: fmt(today),
    ),
    StaffPerfPreset.days7 => (
      from: fmt(today.subtract(const Duration(days: 6))),
      to: fmt(today),
    ),
  };
}

/// 45s / 12m / 2h 10m / 1d 3h — never raw minutes. Digits localised
/// by the caller via [AppStrings.digits].
String staffPerfDuration(num? seconds) {
  if (seconds == null) return '—';
  final s = seconds.floor();
  if (s < 60) return '${s}s';
  final m = s ~/ 60;
  if (m < 60) return '${m}m';
  final h = m ~/ 60;
  if (h < 24) return m % 60 == 0 ? '${h}h' : '${h}h ${m % 60}m';
  final d = h ~/ 24;
  return h % 24 == 0 ? '${d}d' : '${d}d ${h % 24}h';
}

class StaffPerformancePage extends StatefulWidget {
  const StaffPerformancePage({super.key, required this.api});

  final InboxApi api;

  @override
  State<StaffPerformancePage> createState() => _StaffPerformancePageState();
}

class _StaffPerformancePageState extends State<StaffPerformancePage> {
  StaffPerfPreset _preset = StaffPerfPreset.days7;
  Map<String, dynamic>? _report;
  Object? _error;
  bool _loading = true;
  String? _expandedUserId;
  final Map<String, List<dynamic>> _conversations = <String, List<dynamic>>{};
  final Map<String, String?> _nextCursor = <String, String?>{};
  final Set<String> _loadingRows = <String>{};

  ({String from, String to}) get _range => staffPerfRange(_preset);

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final range = _range;
      final report = await widget.api.staffPerformance(
        from: range.from,
        to: range.to,
      );
      if (!mounted) return;
      setState(() {
        _report = report;
        _loading = false;
        _expandedUserId = null;
        _conversations.clear();
        _nextCursor.clear();
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  Future<void> _toggleRow(String userId) async {
    if (_expandedUserId == userId) {
      setState(() => _expandedUserId = null);
      return;
    }
    setState(() => _expandedUserId = userId);
    if (_conversations.containsKey(userId)) return;
    await _loadRows(userId);
  }

  Future<void> _loadRows(String userId) async {
    if (_loadingRows.contains(userId)) return;
    setState(() => _loadingRows.add(userId));
    try {
      final range = _range;
      final page = await widget.api.staffPerformanceConversations(
        userId: userId,
        from: range.from,
        to: range.to,
        cursor: _nextCursor[userId],
      );
      if (!mounted) return;
      final rows = page['rows'];
      setState(() {
        _conversations[userId] = <dynamic>[
          ...?_conversations[userId],
          if (rows is List) ...rows,
        ];
        _nextCursor[userId] = page['nextCursor'] as String?;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() => _conversations[userId] ??= <dynamic>[]);
    } finally {
      if (mounted) setState(() => _loadingRows.remove(userId));
    }
  }

  @override
  Widget build(BuildContext context) {
    final strings = context.strings;
    final theme = Theme.of(context);
    final team = _report?['team'];
    final staff = _report?['staff'];
    return Scaffold(
      appBar: AppBar(
        toolbarHeight: 52,
        centerTitle: false,
        title: Text(
          strings.staffPerfTitle,
          style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w700),
        ),
      ),
      body: RefreshIndicator(
        onRefresh: _load,
        child: ListView(
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
          children: <Widget>[
            // 1. Range chips
            SegmentedButton<StaffPerfPreset>(
              showSelectedIcon: false,
              segments: <ButtonSegment<StaffPerfPreset>>[
                ButtonSegment<StaffPerfPreset>(
                  value: StaffPerfPreset.today,
                  label: Text(strings.inboxToday),
                ),
                ButtonSegment<StaffPerfPreset>(
                  value: StaffPerfPreset.days7,
                  label: Text(strings.staffPerf7Days),
                ),
                ButtonSegment<StaffPerfPreset>(
                  value: StaffPerfPreset.days30,
                  label: Text(strings.staffPerf30Days),
                ),
                ButtonSegment<StaffPerfPreset>(
                  value: StaffPerfPreset.month,
                  label: Text(strings.staffPerfThisMonth),
                ),
              ],
              selected: <StaffPerfPreset>{_preset},
              onSelectionChanged: (selection) {
                setState(() => _preset = selection.first);
                _load();
              },
            ),
            const SizedBox(height: 16),
            if (_loading)
              const Padding(
                padding: EdgeInsets.only(top: 48),
                child: Center(child: CircularProgressIndicator()),
              )
            else if (_error != null)
              Padding(
                padding: const EdgeInsets.only(top: 48),
                child: Column(
                  children: <Widget>[
                    Text(
                      strings.inboxLoadFailed,
                      style: TextStyle(color: theme.colorScheme.error),
                    ),
                    const SizedBox(height: 12),
                    FilledButton(onPressed: _load, child: Text(strings.retry)),
                  ],
                ),
              )
            else ...<Widget>[
              // 2. Team strip 2x2 — 4 numbers only
              if (team is Map<String, dynamic>) _teamStrip(strings, team),
              const SizedBox(height: 16),
              // 3. Staff rows
              if (staff is! List || staff.isEmpty)
                Padding(
                  padding: const EdgeInsets.only(top: 32),
                  child: Text(
                    strings.staffPerfNoActivity,
                    textAlign: TextAlign.center,
                    style: TextStyle(color: theme.colorScheme.onSurfaceVariant),
                  ),
                )
              else
                for (final row in staff)
                  if (row is Map<String, dynamic>)
                    _staffRow(strings, theme, row),
            ],
          ],
        ),
      ),
    );
  }

  Widget _teamStrip(AppStrings strings, Map<String, dynamic> team) {
    final longest = team['longestWaitingSeconds'] as num?;
    final waiting = (team['waitingNow'] as num?)?.toInt() ?? 0;
    final unassigned = (team['waitingUnassigned'] as num?)?.toInt() ?? 0;
    final danger = longest != null && longest > 3600;
    Widget card(String label, String value, {String? sub, bool red = false}) {
      final theme = Theme.of(context);
      return Container(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
        decoration: BoxDecoration(
          color: theme.colorScheme.surfaceContainerLow,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: theme.colorScheme.outlineVariant),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text(
              label,
              style: TextStyle(
                fontSize: 12,
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
            Text(
              strings.digits(value),
              style: TextStyle(
                fontSize: 24,
                fontWeight: FontWeight.w700,
                color: red ? theme.colorScheme.error : null,
              ),
            ),
            if (sub != null)
              Text(
                strings.digits(sub),
                style: TextStyle(
                  fontSize: 12,
                  color: red
                      ? theme.colorScheme.error
                      : theme.colorScheme.onSurfaceVariant,
                ),
              ),
          ],
        ),
      );
    }

    final cards = <Widget>[
      card(
        strings.staffPerfConversationsHandled,
        '${(team['handled'] as num?)?.toInt() ?? 0}',
      ),
      card(
        strings.staffPerfFirstReply,
        staffPerfDuration(team['medianFirstReplySeconds'] as num?),
      ),
      card(
        strings.staffPerfHandlingTime,
        staffPerfDuration(team['medianHandlingSeconds'] as num?),
      ),
      card(
        strings.staffPerfWaitingNow,
        '$waiting',
        sub: waiting > 0
            ? '${strings.staffPerfLongestWaiting} '
                  '${staffPerfDuration(longest)}'
                  '${unassigned > 0 ? ' · $unassigned ${strings.inboxUnassignedLabel}' : ''}'
            : null,
        red: danger,
      ),
    ];
    return Column(
      children: <Widget>[
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Expanded(child: cards[0]),
            const SizedBox(width: 8),
            Expanded(child: cards[1]),
          ],
        ),
        const SizedBox(height: 8),
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Expanded(child: cards[2]),
            const SizedBox(width: 8),
            Expanded(child: cards[3]),
          ],
        ),
      ],
    );
  }

  Widget _staffRow(
    AppStrings strings,
    ThemeData theme,
    Map<String, dynamic> row,
  ) {
    final userId = row['userId'] as String? ?? '';
    final expanded = _expandedUserId == userId;
    String n(String key) => strings.numText((row[key] as num?)?.toInt() ?? 0);
    String d(String key) => strings.digits(staffPerfDuration(row[key] as num?));
    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      decoration: BoxDecoration(
        color: theme.colorScheme.surfaceContainerLow,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: theme.colorScheme.outlineVariant),
      ),
      child: Column(
        children: <Widget>[
          // Material so the ListTile ink/background is not hidden
          // by the card's DecoratedBox (framework assertion).
          Material(
            color: Colors.transparent,
            child: ListTile(
              title: Text(
                (row['name'] as String?)?.trim().isNotEmpty == true
                    ? row['name'] as String
                    : '—',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontWeight: FontWeight.w600),
              ),
              subtitle: Text(
                '${strings.staffPerfHandled} ${n('handled')} · '
                '${strings.staffPerfReplies} ${n('replies')} · '
                '${strings.inboxResolved} ${n('resolved')}\n'
                '${strings.staffPerfFirstReply} '
                '${d('medianFirstReplySeconds')} · '
                '${strings.staffPerfHandlingTime} '
                '${d('medianHandlingSeconds')} · '
                '${strings.staffPerfWaitingNow} ${n('waitingNow')}',
                style: const TextStyle(fontSize: 12.5, height: 1.45),
              ),
              trailing: Icon(
                expanded ? Icons.expand_less : Icons.expand_more,
                color: theme.colorScheme.onSurfaceVariant,
              ),
              onTap: () => _toggleRow(userId),
            ),
          ),
          if (expanded) ...<Widget>[
            const Divider(height: 1),
            if (_loadingRows.contains(userId) &&
                (_conversations[userId]?.isEmpty ?? true))
              const Padding(
                padding: EdgeInsets.all(16),
                child: CircularProgressIndicator(strokeWidth: 2),
              )
            else if ((_conversations[userId] ?? const <dynamic>[]).isEmpty)
              Padding(
                padding: const EdgeInsets.all(16),
                child: Text(
                  strings.staffPerfNoActivity,
                  style: TextStyle(color: theme.colorScheme.onSurfaceVariant),
                ),
              )
            else ...<Widget>[
              for (final conv in _conversations[userId]!)
                if (conv is Map<String, dynamic>)
                  _conversationRow(strings, theme, conv),
              if (_nextCursor[userId] != null)
                TextButton(
                  onPressed: _loadingRows.contains(userId)
                      ? null
                      : () => _loadRows(userId),
                  child: Text(strings.staffPerfShowMore),
                ),
            ],
          ],
        ],
      ),
    );
  }

  Widget _conversationRow(
    AppStrings strings,
    ThemeData theme,
    Map<String, dynamic> conv,
  ) {
    final channel = PlatformBrand.fromWire(conv['channel'] as String?);
    final resolved = conv['status'] == 'RESOLVED';
    final waiting = conv['waitingSeconds'] as num?;
    final danger = !resolved && waiting != null && waiting > 3600;
    String d(num? seconds) => strings.digits(staffPerfDuration(seconds));
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
      child: Row(
        children: <Widget>[
          if (channel != null) ...<Widget>[
            PlatformIcon(channel, size: 16),
            const SizedBox(width: 8),
          ],
          Expanded(
            child: Text(
              (conv['customerName'] as String?)?.trim().isNotEmpty == true
                  ? conv['customerName'] as String
                  : strings.inboxUnknownCustomer,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          ),
          const SizedBox(width: 8),
          Text(
            '${strings.staffPerfFirstReply} '
            '${d(conv['firstReplySeconds'] as num?)} · '
            '${resolved ? strings.staffPerfHandlingTime : strings.staffPerfWaitingNow} '
            '${d(resolved ? conv['handlingSeconds'] as num? : (waiting ?? conv['openSeconds'] as num?))}',
            style: TextStyle(
              fontSize: 12.5,
              color: danger
                  ? theme.colorScheme.error
                  : theme.colorScheme.onSurfaceVariant,
            ),
          ),
        ],
      ),
    );
  }
}
