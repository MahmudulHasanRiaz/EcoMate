/// Staff performance (Boss 2026-12-30; own view 2027-01-01) —
/// owner/admin see the whole team, every other staff member sees
/// ONLY their own response analytics in their own inbox
/// (backend `scope: self`, enforced server-side). Same clean
/// blocks as web: range chips, strip, rows tap -> conversations.
/// Entry gated by [inboxCanViewStaffPerformance].
library;

import 'package:material_ui/material_ui.dart';

import '../../core/api/inbox_api.dart';
import '../../core/l10n/app_strings.dart';
import 'platform_icon.dart';
import 'staff_avatar.dart';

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
  final Set<String> _rowErrors = <String>{};
  int _loadSeq = 0;

  ({String from, String to}) get _range => staffPerfRange(_preset);

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    // Range race guard: rapid chip taps — only the latest range's
    // response may paint; a slow earlier response must not
    // overwrite the range the user is now looking at.
    final seq = ++_loadSeq;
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
      if (!mounted || seq != _loadSeq) return;
      setState(() {
        _report = report;
        _loading = false;
        _expandedUserId = null;
        _conversations.clear();
        _nextCursor.clear();
        _rowErrors.clear();
      });
    } catch (e) {
      if (!mounted || seq != _loadSeq) return;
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
    if (_conversations.containsKey(userId) && !_rowErrors.contains(userId)) {
      return;
    }
    await _loadRows(userId);
  }

  Future<void> _loadRows(String userId) async {
    if (_loadingRows.contains(userId)) return;
    final seq = _loadSeq;
    final preset = _preset;
    setState(() {
      _loadingRows.add(userId);
      _rowErrors.remove(userId);
    });
    try {
      final range = staffPerfRange(preset);
      final page = await widget.api.staffPerformanceConversations(
        userId: userId,
        from: range.from,
        to: range.to,
        cursor: _nextCursor[userId],
      );
      // Range changed while loading: these rows belong to the old
      // range — never paint them under the new one.
      if (!mounted || seq != _loadSeq || preset != _preset) return;
      final rows = page['rows'];
      setState(() {
        final existing = _conversations[userId] ?? const <dynamic>[];
        final knownIds = <String>{
          for (final r in existing)
            if (r is Map && r['id'] is String) r['id'] as String,
        };
        _conversations[userId] = <dynamic>[
          ...existing,
          if (rows is List)
            for (final r in rows)
              if (!(r is Map &&
                  r['id'] is String &&
                  !knownIds.add(r['id'] as String)))
                r,
        ];
        _nextCursor[userId] = page['nextCursor'] as String?;
      });
    } catch (_) {
      if (!mounted || seq != _loadSeq) return;
      // Truthful drilldown error with retry — an empty list here
      // falsely claimed "no activity" on a network failure.
      setState(() => _rowErrors.add(userId));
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
    final selfScope = _report?['scope'] == 'self';
    return Scaffold(
      appBar: AppBar(
        toolbarHeight: 52,
        centerTitle: false,
        title: Text(
          selfScope ? strings.staffPerfMyTitle : strings.staffPerfTitle,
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
              if (team is Map<String, dynamic>)
                _teamStrip(strings, team, _report?['config']),
              const SizedBox(height: 16),
              // 3. Staff rows
              if (staff is! List || staff.isEmpty)
                Padding(
                  padding: const EdgeInsets.only(top: 32),
                  child: Text(
                    selfScope
                        ? strings.staffPerfMyNoActivity
                        : strings.staffPerfNoActivity,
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

  Widget _teamStrip(
    AppStrings strings,
    Map<String, dynamic> team,
    Object? config,
  ) {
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
        sub:
            '${strings.staffPerfMedian} · P90 '
            '${staffPerfDuration(team['p90FirstReplySeconds'] as num?)}'
            ' · n=${(team['firstReplySamples'] as num?)?.toInt() ?? 0}',
      ),
      card(
        strings.staffPerfHandlingTime,
        staffPerfDuration(team['medianHandlingSeconds'] as num?),
      ),
      card(
        strings.staffPerfWaitingNow,
        '$waiting',
        sub: waiting > 0
            ? '${strings.staffPerfMedian} '
                  '${staffPerfDuration(team['medianWaitingSeconds'] as num?)}'
                  ' · P90 '
                  '${staffPerfDuration(team['p90WaitingSeconds'] as num?)}\n'
                  '${strings.staffPerfLongestWaiting} '
                  '${staffPerfDuration(longest)}'
                  '${unassigned > 0 ? ' · $unassigned ${strings.inboxUnassignedLabel}' : ''}'
            : null,
        red: danger,
      ),
    ];
    // Equal-height pairs (Boss design rule): IntrinsicHeight +
    // stretch so a card with a sub-line never towers over its
    // neighbour.
    Widget pair(Widget a, Widget b) => IntrinsicHeight(
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          Expanded(child: a),
          const SizedBox(width: 8),
          Expanded(child: b),
        ],
      ),
    );
    return Column(
      children: <Widget>[
        pair(cards[0], cards[1]),
        const SizedBox(height: 8),
        pair(cards[2], cards[3]),
        const SizedBox(height: 8),
        // Reply time (each customer burst -> first human reply):
        // average / fastest / slowest, clean 3 numbers.
        IntrinsicHeight(
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: <Widget>[
              Expanded(
                child: card(
                  strings.staffPerfAvgReply,
                  staffPerfDuration(team['avgReplySeconds'] as num?),
                  sub:
                      '${strings.staffPerfMedian} '
                      '${staffPerfDuration(team['medianReplySeconds'] as num?)}'
                      ' · P90 '
                      '${staffPerfDuration(team['p90ReplySeconds'] as num?)}'
                      ' · n=${(team['replySamples'] as num?)?.toInt() ?? 0}',
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: card(
                  strings.staffPerfFastestReply,
                  staffPerfDuration(team['fastestReplySeconds'] as num?),
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: card(
                  strings.staffPerfSlowestReply,
                  staffPerfDuration(team['slowestReplySeconds'] as num?),
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: 8),
        // SLA + business-hours summary — one slim strip, web parity.
        Builder(
          builder: (context) {
            final theme = Theme.of(context);
            final sla = team['slaBreachPct'] as num?;
            final cfg = config is Map ? config : null;
            final hours = cfg?['weeklyHours'];
            String? window;
            if (hours is Map) {
              for (final v in hours.values) {
                if (v is List && v.length >= 2) {
                  window = '${v[0]}–${v[1]}';
                  break;
                }
              }
            }
            final tz = cfg?['timezone'] as String?;
            return Container(
              width: double.infinity,
              padding: const EdgeInsets.symmetric(
                horizontal: 14,
                vertical: 10,
              ),
              decoration: BoxDecoration(
                color: theme.colorScheme.surfaceContainerLow,
                borderRadius: BorderRadius.circular(12),
                border: Border.all(color: theme.colorScheme.outlineVariant),
              ),
              child: Text(
                strings.digits(
                  '${strings.staffPerfSlaBreach} '
                  '${sla == null ? '—' : '${sla.toStringAsFixed(1)}%'}'
                  '${window == null ? '' : ' · ${strings.staffPerfBusinessHours} $window${tz == null ? '' : ' · $tz'}'}',
                ),
                style: TextStyle(
                  fontSize: 13,
                  fontWeight: FontWeight.w600,
                  color: (sla ?? 0) > 0
                      ? theme.colorScheme.error
                      : theme.colorScheme.onSurfaceVariant,
                ),
              ),
            );
          },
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
              leading: StaffAvatar(
                name: row['name'] is String ? row['name'] as String : null,
                email: row['email'] is String ? row['email'] as String : null,
                imageUrl: switch (row['imageUrl'] ??
                    row['avatarUrl'] ??
                    row['profileImageUrl']) {
                  final String url => url,
                  _ => null,
                },
                radius: 18,
              ),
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
                '${strings.staffPerfWaitingNow} ${n('waitingNow')}\n'
                '${strings.staffPerfAvgReply} ${d('avgReplySeconds')} · '
                '${strings.staffPerfFastestReply} '
                '${d('fastestReplySeconds')} · '
                '${strings.staffPerfSlowestReply} '
                '${d('slowestReplySeconds')}\n'
                'P90 ${d('p90FirstReplySeconds')} · '
                '${strings.staffPerfMedian} ${d('medianReplySeconds')} · '
                '${strings.staffPerfSlaBreach} '
                '${row['slaBreachPct'] == null ? '—' : strings.digits('${(row['slaBreachPct'] as num).toStringAsFixed(1)}%')}',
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
            else if (_rowErrors.contains(userId) &&
                (_conversations[userId]?.isEmpty ?? true))
              Padding(
                padding: const EdgeInsets.all(16),
                child: Column(
                  children: <Widget>[
                    Text(
                      strings.inboxLoadFailed,
                      style: TextStyle(color: theme.colorScheme.error),
                    ),
                    const SizedBox(height: 8),
                    FilledButton(
                      onPressed: () => _loadRows(userId),
                      child: Text(strings.retry),
                    ),
                  ],
                ),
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
              if (_rowErrors.contains(userId))
                TextButton.icon(
                  onPressed: _loadingRows.contains(userId)
                      ? null
                      : () => _loadRows(userId),
                  icon: const Icon(Icons.refresh, size: 16),
                  label: Text(strings.retry),
                )
              else if (_nextCursor[userId] != null)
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
          Flexible(
            child: Text(
              '${strings.staffPerfFirstReply} '
              '${d(conv['firstReplySeconds'] as num?)} · '
              '${resolved ? strings.staffPerfHandlingTime : strings.staffPerfWaitingNow} '
              '${d(resolved ? conv['handlingSeconds'] as num? : (waiting ?? conv['openSeconds'] as num?))}\n'
              '${strings.staffPerfAvgReply} '
              '${d(conv['avgReplySeconds'] as num?)} · '
              '${strings.staffPerfFastestReply} '
              '${d(conv['fastestReplySeconds'] as num?)} · '
              '${strings.staffPerfSlowestReply} '
              '${d(conv['slowestReplySeconds'] as num?)}',
              textAlign: TextAlign.end,
              style: TextStyle(
                fontSize: 12.5,
                height: 1.4,
                color: danger
                    ? theme.colorScheme.error
                    : theme.colorScheme.onSurfaceVariant,
              ),
            ),
          ),
        ],
      ),
    );
  }
}
