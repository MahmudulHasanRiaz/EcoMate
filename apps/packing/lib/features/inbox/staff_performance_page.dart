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
import 'dart:math' as math;

import 'inbox_models.dart';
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


/// Design language for response analytics (Boss 2027-01-01):
/// design/style speaks, text is only the required number.
/// One speed colour scale everywhere — list badge, profile,
/// analytics: green fast, teal ok, amber slow, red very slow.
Color responseSpeedColor(num seconds) {
  if (seconds <= 300) return const Color(0xFF16A34A);
  if (seconds <= 900) return const Color(0xFF0D9488);
  if (seconds <= 3600) return const Color(0xFFD97706);
  return const Color(0xFFDC2626);
}

/// Minimal avg-response badge for the conversation list:
/// colour dot + number only, no sentence.
class ResponseAvgBadge extends StatelessWidget {
  const ResponseAvgBadge({super.key, required this.stats});

  final InboxResponseStats stats;

  @override
  Widget build(BuildContext context) {
    if (!stats.hasReplies) return const SizedBox.shrink();
    final strings = context.strings;
    final avgSeconds = stats.averageMs / 1000;
    final color = responseSpeedColor(avgSeconds);
    return Tooltip(
      message:
          '${strings.staffPerfAvgReply} '
          '${strings.digits(staffPerfDuration(avgSeconds))}',
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
        decoration: BoxDecoration(
          color: color.withValues(alpha: 0.12),
          borderRadius: BorderRadius.circular(999),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Container(
              width: 6,
              height: 6,
              decoration: BoxDecoration(color: color, shape: BoxShape.circle),
            ),
            const SizedBox(width: 4),
            Icon(Icons.timer_outlined, size: 10, color: color),
            const SizedBox(width: 2),
            Text(
              strings.digits(staffPerfDuration(avgSeconds)),
              style: TextStyle(
                fontSize: 10.5,
                fontWeight: FontWeight.w700,
                color: color,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Horizontal speed scale: gradient track, log-positioned dots.
/// The shape tells the story; labels stay tiny/optional.
class ResponseScale extends StatelessWidget {
  const ResponseScale({super.key, required this.points, this.height = 8});

  /// (seconds, dot colour, dot size)
  final List<(num, Color, double)> points;
  final double height;

  @override
  Widget build(BuildContext context) {
    final values = points.map((e) => e.$1.toDouble()).where((v) => v > 0);
    if (values.isEmpty) return const SizedBox.shrink();
    final lo = math.log(values.reduce(math.min) + 1);
    var hi = math.log(values.reduce(math.max) + 1);
    if (hi - lo < 0.5) hi = lo + 0.5;
    return LayoutBuilder(
      builder: (context, constraints) {
        final width = constraints.maxWidth;
        return SizedBox(
          height: height + 8,
          child: Stack(
            clipBehavior: Clip.none,
            children: <Widget>[
              Positioned(
                left: 0,
                right: 0,
                top: 4,
                child: Container(
                  height: height,
                  decoration: BoxDecoration(
                    borderRadius: BorderRadius.circular(999),
                    gradient: const LinearGradient(
                      colors: <Color>[
                        Color(0xFF16A34A),
                        Color(0xFF0D9488),
                        Color(0xFFD97706),
                        Color(0xFFDC2626),
                      ],
                    ),
                  ),
                ),
              ),
              for (final (seconds, color, size) in points)
                if (seconds > 0)
                  Positioned(
                    left:
                        ((math.log(seconds.toDouble() + 1) - lo) / (hi - lo)) *
                            (width - size),
                    top: 4 + (height - size) / 2,
                    child: Container(
                      width: size,
                      height: size,
                      decoration: BoxDecoration(
                        color: color,
                        shape: BoxShape.circle,
                        border: Border.all(color: Colors.white, width: 2),
                      ),
                    ),
                  ),
            ],
          ),
        );
      },
    );
  }
}

/// Customer-profile response section — deliberately low
/// priority (bottom of profile, muted): how long THIS customer
/// waits for us. Big avg, first/slowest as icon numbers, scale.
class ResponseExperienceSection extends StatelessWidget {
  const ResponseExperienceSection({super.key, required this.stats});

  final InboxResponseStats stats;

  @override
  Widget build(BuildContext context) {
    if (!stats.hasReplies) return const SizedBox.shrink();
    final strings = context.strings;
    final theme = Theme.of(context);
    String d(int ms) => strings.digits(staffPerfDuration(ms / 1000));
    final avgColor = responseSpeedColor(stats.averageMs / 1000);
    Widget mini(IconData icon, String label, String value, Color color) {
      return Expanded(
        child: Column(
          children: <Widget>[
            Icon(icon, size: 16, color: color),
            const SizedBox(height: 3),
            Text(
              value,
              style: TextStyle(
                fontSize: 15,
                fontWeight: FontWeight.w800,
                color: color,
              ),
            ),
            Text(
              label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: 10.5,
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
          ],
        ),
      );
    }

    return Container(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 14),
      decoration: BoxDecoration(
        color: theme.colorScheme.surfaceContainerLow,
        borderRadius: BorderRadius.circular(20),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(
                Icons.timer_outlined,
                size: 15,
                color: theme.colorScheme.onSurfaceVariant,
              ),
              const SizedBox(width: 6),
              Text(
                strings.inboxResponseExperience,
                style: TextStyle(
                  fontSize: 12.5,
                  fontWeight: FontWeight.w600,
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              ),
              const Spacer(),
              Text(
                strings.numText(stats.count),
                style: TextStyle(
                  fontSize: 11,
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              ),
            ],
          ),
          const SizedBox(height: 12),
          Row(
            children: <Widget>[
              mini(
                Icons.flag_outlined,
                strings.staffPerfFirstReply,
                d(stats.firstMs),
                responseSpeedColor(stats.firstMs / 1000),
              ),
              mini(
                Icons.speed_outlined,
                strings.staffPerfAvgReply,
                d(stats.averageMs),
                avgColor,
              ),
              mini(
                Icons.hourglass_bottom_outlined,
                strings.staffPerfSlowestReply,
                d(stats.slowestMs),
                responseSpeedColor(stats.slowestMs / 1000),
              ),
            ],
          ),
          const SizedBox(height: 10),
          ResponseScale(
            points: <(num, Color, double)>[
              (
                stats.fastestMs / 1000,
                responseSpeedColor(stats.fastestMs / 1000),
                10,
              ),
              (stats.firstMs / 1000, theme.colorScheme.primary, 12),
              (stats.averageMs / 1000, avgColor, 16),
              (
                stats.slowestMs / 1000,
                responseSpeedColor(stats.slowestMs / 1000),
                10,
              ),
            ],
          ),
        ],
      ),
    );
  }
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
                    _staffRow(strings, theme, row, (team is Map ? team['avgReplySeconds'] : null) as num?),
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
    final theme = Theme.of(context);
    final longest = team['longestWaitingSeconds'] as num?;
    final waiting = (team['waitingNow'] as num?)?.toInt() ?? 0;
    final unassigned = (team['waitingUnassigned'] as num?)?.toInt() ?? 0;
    final avg = team['avgReplySeconds'] as num?;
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
    String d(num? s) => strings.digits(staffPerfDuration(s));

    Widget tile(
      IconData icon,
      String label,
      String value, {
      String? sub,
      Color? color,
    }) {
      return Container(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 11),
        decoration: BoxDecoration(
          color: theme.colorScheme.surfaceContainerLow,
          borderRadius: BorderRadius.circular(16),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                Icon(
                  icon,
                  size: 14,
                  color: color ?? theme.colorScheme.onSurfaceVariant,
                ),
                const SizedBox(width: 5),
                Expanded(
                  child: Text(
                    label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 11,
                      color: theme.colorScheme.onSurfaceVariant,
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 4),
            Text(
              strings.digits(value),
              style: TextStyle(
                fontSize: 21,
                fontWeight: FontWeight.w800,
                letterSpacing: -0.4,
                color: color,
              ),
            ),
            if (sub != null)
              Text(
                strings.digits(sub),
                style: TextStyle(
                  fontSize: 11,
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              ),
          ],
        ),
      );
    }

    Widget row3(Widget a, Widget b, Widget c) => IntrinsicHeight(
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          Expanded(child: a),
          const SizedBox(width: 8),
          Expanded(child: b),
          const SizedBox(width: 8),
          Expanded(child: c),
        ],
      ),
    );

    return Column(
      children: <Widget>[
        // Hero: handled + average reply as the two big numbers,
        // speed scale underneath — shape first, text minimal.
        Container(
          padding: const EdgeInsets.fromLTRB(18, 16, 18, 14),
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
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Text(
                          strings.numText(
                            (team['handled'] as num?)?.toInt() ?? 0,
                          ),
                          style: const TextStyle(
                            fontSize: 34,
                            fontWeight: FontWeight.w800,
                            letterSpacing: -0.8,
                            height: 1,
                          ),
                        ),
                        const SizedBox(height: 3),
                        Text(
                          strings.staffPerfConversationsHandled,
                          style: TextStyle(
                            fontSize: 11.5,
                            color: theme.colorScheme.onSurfaceVariant,
                          ),
                        ),
                      ],
                    ),
                  ),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.end,
                      children: <Widget>[
                        Text(
                          d(avg),
                          style: TextStyle(
                            fontSize: 34,
                            fontWeight: FontWeight.w800,
                            letterSpacing: -0.8,
                            height: 1,
                            color: avg == null
                                ? null
                                : responseSpeedColor(avg),
                          ),
                        ),
                        const SizedBox(height: 3),
                        Text(
                          strings.staffPerfAvgReply,
                          style: TextStyle(
                            fontSize: 11.5,
                            color: theme.colorScheme.onSurfaceVariant,
                          ),
                        ),
                        Text(
                          strings.digits(
                            '${strings.staffPerfMedian} '
                            '${d(team['medianReplySeconds'] as num?)}'
                            ' · P90 ${d(team['p90ReplySeconds'] as num?)}'
                            ' · n=${(team['replySamples'] as num?)?.toInt() ?? 0}',
                          ),
                          style: TextStyle(
                            fontSize: 11,
                            color: theme.colorScheme.onSurfaceVariant,
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 12),
              ResponseScale(
                points: <(num, Color, double)>[
                  if (team['fastestReplySeconds'] is num)
                    (
                      team['fastestReplySeconds'] as num,
                      const Color(0xFF16A34A),
                      11,
                    ),
                  if (team['medianReplySeconds'] is num)
                    (
                      team['medianReplySeconds'] as num,
                      theme.colorScheme.primary,
                      13,
                    ),
                  if (avg != null) (avg, responseSpeedColor(avg), 17),
                  if (team['p90ReplySeconds'] is num)
                    (
                      team['p90ReplySeconds'] as num,
                      const Color(0xFFD97706),
                      13,
                    ),
                  if (team['slowestReplySeconds'] is num)
                    (
                      team['slowestReplySeconds'] as num,
                      const Color(0xFFDC2626),
                      11,
                    ),
                ],
              ),
            ],
          ),
        ),
        const SizedBox(height: 8),
        row3(
          tile(
            Icons.flag_outlined,
            strings.staffPerfFirstReply,
            d(team['medianFirstReplySeconds'] as num?),
            sub:
                '${strings.staffPerfMedian} · P90 '
                '${d(team['p90FirstReplySeconds'] as num?)}'
                ' · n=${(team['firstReplySamples'] as num?)?.toInt() ?? 0}',
            color: team['medianFirstReplySeconds'] is num
                ? responseSpeedColor(team['medianFirstReplySeconds'] as num)
                : null,
          ),
          tile(
            Icons.hourglass_top_outlined,
            strings.staffPerfHandlingTime,
            d(team['medianHandlingSeconds'] as num?),
          ),
          tile(
            Icons.schedule_outlined,
            strings.staffPerfWaitingNow,
            '$waiting',
            sub: waiting > 0
                ? '${d(longest)}${unassigned > 0 ? ' · $unassigned' : ''}'
                : null,
            color: waiting > 0 && longest != null && longest > 3600
                ? theme.colorScheme.error
                : null,
          ),
        ),
        const SizedBox(height: 8),
        row3(
          tile(
            Icons.bolt_outlined,
            strings.staffPerfFastestReply,
            d(team['fastestReplySeconds'] as num?),
            color: const Color(0xFF16A34A),
          ),
          tile(
            Icons.hourglass_bottom_outlined,
            strings.staffPerfSlowestReply,
            d(team['slowestReplySeconds'] as num?),
            color: const Color(0xFFDC2626),
          ),
          // SLA as a ring: the filled arc IS the breach share.
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 11),
            decoration: BoxDecoration(
              color: theme.colorScheme.surfaceContainerLow,
              borderRadius: BorderRadius.circular(16),
            ),
            child: Row(
              children: <Widget>[
                SizedBox(
                  width: 40,
                  height: 40,
                  child: Stack(
                    alignment: Alignment.center,
                    children: <Widget>[
                      CircularProgressIndicator(
                        value: ((sla ?? 0) / 100).clamp(0.0, 1.0),
                        strokeWidth: 5,
                        color: (sla ?? 0) > 0
                            ? theme.colorScheme.error
                            : const Color(0xFF16A34A),
                        backgroundColor: theme.colorScheme.surfaceContainerHighest,
                      ),
                      Text(
                        strings.digits(
                          sla == null ? '—' : '${sla.toStringAsFixed(1)}%',
                        ),
                        style: const TextStyle(
                          fontSize: 9.5,
                          fontWeight: FontWeight.w800,
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisAlignment: MainAxisAlignment.center,
                    children: <Widget>[
                      Text(
                        strings.staffPerfSlaBreach,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 11,
                          color: theme.colorScheme.onSurfaceVariant,
                        ),
                      ),
                      if (window != null)
                        Text(
                          strings.digits(window),
                          style: TextStyle(
                            fontSize: 11,
                            fontWeight: FontWeight.w600,
                            color: theme.colorScheme.onSurfaceVariant,
                          ),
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
  }

  Widget _staffRow(
    AppStrings strings,
    ThemeData theme,
    Map<String, dynamic> row,
    num? teamAvg,
  ) {
    final userId = row['userId'] as String? ?? '';
    final expanded = _expandedUserId == userId;
    final avg = row['avgReplySeconds'] as num?;
    final sla = row['slaBreachPct'] as num?;
    String n(String key) => strings.numText((row[key] as num?)?.toInt() ?? 0);
    String d(String key) => strings.digits(staffPerfDuration(row[key] as num?));
    Widget count(IconData icon, String value, {Color? color}) {
      return Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Icon(
            icon,
            size: 14,
            color: color ?? theme.colorScheme.onSurfaceVariant,
          ),
          const SizedBox(width: 3),
          Text(
            value,
            style: TextStyle(
              fontSize: 12.5,
              fontWeight: FontWeight.w700,
              color: color,
            ),
          ),
        ],
      );
    }

    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      decoration: BoxDecoration(
        color: theme.colorScheme.surfaceContainerLow,
        borderRadius: BorderRadius.circular(20),
      ),
      child: Column(
        children: <Widget>[
          Material(
            color: Colors.transparent,
            child: InkWell(
              borderRadius: BorderRadius.circular(20),
              onTap: () => _toggleRow(userId),
              child: Padding(
                padding: const EdgeInsets.fromLTRB(14, 12, 12, 12),
                child: Column(
                  children: <Widget>[
                    Row(
                      children: <Widget>[
                        StaffAvatar(
                          name: row['name'] is String
                              ? row['name'] as String
                              : null,
                          email: row['email'] is String
                              ? row['email'] as String
                              : null,
                          imageUrl: switch (row['imageUrl'] ??
                              row['avatarUrl'] ??
                              row['profileImageUrl']) {
                            final String url => url,
                            _ => null,
                          },
                          radius: 19,
                        ),
                        const SizedBox(width: 10),
                        Expanded(
                          child: Text(
                            (row['name'] as String?)?.trim().isNotEmpty == true
                                ? row['name'] as String
                                : '—',
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              fontSize: 15,
                              fontWeight: FontWeight.w700,
                            ),
                          ),
                        ),
                        if (avg != null)
                          Container(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 8,
                              vertical: 3,
                            ),
                            decoration: BoxDecoration(
                              color: responseSpeedColor(
                                avg,
                              ).withValues(alpha: 0.12),
                              borderRadius: BorderRadius.circular(999),
                            ),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: <Widget>[
                                Icon(
                                  Icons.timer_outlined,
                                  size: 12,
                                  color: responseSpeedColor(avg),
                                ),
                                const SizedBox(width: 3),
                                Text(
                                  d('avgReplySeconds'),
                                  style: TextStyle(
                                    fontSize: 13,
                                    fontWeight: FontWeight.w800,
                                    color: responseSpeedColor(avg),
                                  ),
                                ),
                              ],
                            ),
                          ),
                        const SizedBox(width: 4),
                        Icon(
                          expanded ? Icons.expand_less : Icons.expand_more,
                          color: theme.colorScheme.onSurfaceVariant,
                        ),
                      ],
                    ),
                    const SizedBox(height: 10),
                    // Avg bar against the team average marker: longer
                    // than the marker = slower than team, at a glance.
                    if (avg != null && teamAvg != null && teamAvg > 0)
                      LayoutBuilder(
                        builder: (context, constraints) {
                          final scale = math.max(avg, teamAvg) * 1.15;
                          return Stack(
                            clipBehavior: Clip.none,
                            children: <Widget>[
                              Container(
                                height: 7,
                                decoration: BoxDecoration(
                                  color:
                                      theme.colorScheme.surfaceContainerHighest,
                                  borderRadius: BorderRadius.circular(999),
                                ),
                              ),
                              Container(
                                height: 7,
                                width: constraints.maxWidth * (avg / scale),
                                decoration: BoxDecoration(
                                  color: responseSpeedColor(avg),
                                  borderRadius: BorderRadius.circular(999),
                                ),
                              ),
                              Positioned(
                                left: constraints.maxWidth * (teamAvg / scale),
                                top: -3,
                                child: Container(
                                  width: 2.5,
                                  height: 13,
                                  decoration: BoxDecoration(
                                    color: theme.colorScheme.onSurface,
                                    borderRadius: BorderRadius.circular(999),
                                  ),
                                ),
                              ),
                            ],
                          );
                        },
                      ),
                    const SizedBox(height: 10),
                    Wrap(
                      spacing: 14,
                      runSpacing: 6,
                      children: <Widget>[
                        count(Icons.forum_outlined, n('handled')),
                        count(Icons.reply_outlined, n('replies')),
                        count(
                          Icons.check_circle_outline,
                          n('resolved'),
                          color: const Color(0xFF16A34A),
                        ),
                        count(Icons.flag_outlined, d('medianFirstReplySeconds')),
                        count(
                          Icons.hourglass_top_outlined,
                          d('medianHandlingSeconds'),
                        ),
                        count(
                          Icons.schedule_outlined,
                          n('waitingNow'),
                          color: ((row['waitingNow'] as num?) ?? 0) > 0
                              ? theme.colorScheme.error
                              : null,
                        ),
                        if (sla != null)
                          count(
                            Icons.shield_outlined,
                            strings.digits('${sla.toStringAsFixed(1)}%'),
                            color: sla > 0 ? theme.colorScheme.error : null,
                          ),
                      ],
                    ),
                  ],
                ),
              ),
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
    final avg = conv['avgReplySeconds'] as num?;
    String d(num? seconds) => strings.digits(staffPerfDuration(seconds));
    Widget mini(IconData icon, String value, {Color? color}) {
      return Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Icon(
            icon,
            size: 13,
            color: color ?? theme.colorScheme.onSurfaceVariant,
          ),
          const SizedBox(width: 3),
          Text(
            value,
            style: TextStyle(
              fontSize: 12,
              fontWeight: FontWeight.w700,
              color: color,
            ),
          ),
        ],
      );
    }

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
          mini(Icons.flag_outlined, d(conv['firstReplySeconds'] as num?)),
          const SizedBox(width: 10),
          mini(
            resolved ? Icons.hourglass_top_outlined : Icons.schedule_outlined,
            d(
              resolved
                  ? conv['handlingSeconds'] as num?
                  : (waiting ?? conv['openSeconds'] as num?),
            ),
            color: danger ? theme.colorScheme.error : null,
          ),
          if (avg != null) ...<Widget>[
            const SizedBox(width: 10),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
              decoration: BoxDecoration(
                color: responseSpeedColor(avg).withValues(alpha: 0.12),
                borderRadius: BorderRadius.circular(999),
              ),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Icon(
                    Icons.timer_outlined,
                    size: 11,
                    color: responseSpeedColor(avg),
                  ),
                  const SizedBox(width: 3),
                  Text(
                    d(avg),
                    style: TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w800,
                      color: responseSpeedColor(avg),
                    ),
                  ),
                ],
              ),
            ),
          ],
        ],
      ),
    );
  }
}
